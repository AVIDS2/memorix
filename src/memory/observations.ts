/**
 * Observations Manager
 *
 * Manages rich observation records with auto-classification and token counting.
 * Source: claude-mem's observation data model with structured fields.
 *
 * Each observation is stored both in the knowledge graph (as entity observation)
 * and in the Orama search index (for full-text + vector search).
 */

import type {
  Observation,
  ObservationAttachment,
  ObservationAdmissionState,
  ObservationReader,
  ObservationVisibility,
  ObservationType,
  ObservationStatus,
  MemorixDocument,
  ProgressInfo,
} from '../types.js';
import { TOPIC_KEY_FAMILIES } from '../types.js';
import {
  insertObservation,
  removeObservation,
  resetDb,
  generateEmbedding,
  batchGenerateEmbeddings,
  getDb,
  getDeferredCachedVectorHydration,
  getPersistentSemanticVectorIds,
  getVectorDimensions,
  queueSemanticVector,
  hydrateIndexForStartup,
  hasObservationVector,
  isEmbeddingEnabled,
  makeOramaObservationId,
  getLastSearchMode,
  searchObservationsDetailed,
  updateObservationMetadata,
} from '../store/orama-store.js';
import { getObservationStore, initObservationStore, type ObservationStore, type StoreTransaction, type VectorRevision } from '../store/obs-store.js';
import { countTextTokens } from '../compact/token-budget.js';
import { extractEntities, enrichConcepts } from './entity-extractor.js';
import { getEmbeddingProvider, isEmbeddingExplicitlyDisabled, validateEmbeddingInput } from '../embedding/provider.js';
import { isSemanticIndexAvailable, semanticIndexEnabled, semanticVectorKey } from '../search/semantic-index.js';
import { sanitizeCredentials } from './secret-filter.js';
import { enqueueClaimDerivation, enqueueObservationQualification } from '../runtime/lifecycle.js';
import { canManageObservation, resolveObservationVisibility } from './visibility.js';
import { EvidenceCardStore } from '../store/evidence-store.js';

/** In-memory observation list (loaded from persistence on init) */
let observations: Observation[] = [];
let nextId = 1;
let projectDir: string | null = null;
let searchIndexPrepared: boolean | 'interactive' = false;
let deferredMissingVectorDetection: Promise<void> | null = null;
let missingVectorDetectionGeneration = 0;
export type ObservationEmbeddingWriteMode = 'background' | 'deferred';

export interface ObservationRuntimeOptions {
  /** Defer remote/local embedding to a detached worker for short-lived CLI writes. */
  embeddingWriteMode?: ObservationEmbeddingWriteMode;
  /** Git root used by the detached vector worker. */
  projectRoot?: string;
  /**
   * Open SQLite and the ID counter without materializing the full corpus.
   * Hook writes use disk atomic() + findByTopicKey; they must not loadAll()
   * tens of thousands of rows on every PostToolUse.
   */
  skipCorpusLoad?: boolean;
  /** Force a maintenance worker to load the corpus for vector backfill. */
  forceCorpusLoad?: boolean;
  /** Restrict a fresh detached worker's in-memory corpus to its triggering project. */
  backfillProjectId?: string;
}

let embeddingWriteMode: ObservationEmbeddingWriteMode = 'background';
let embeddingWorkerProjectRoot: string | undefined;
let corpusLoaded = false;
let largeCorpusLazyMode = false;
let loadedObservationStore: ObservationStore | null = null;

/** The hydration decision belongs to the whole store, not an individual project. */
export function usesLazyObservationIndex(store: ObservationStore): boolean {
  return largeCorpusLazyMode && loadedObservationStore === store;
}

const DEFAULT_ORAMA_HYDRATION_THRESHOLD = 10_000;

function resolveOramaHydrationThreshold(): number {
  const configured = Number.parseInt(process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD ?? '', 10);
  return Number.isSafeInteger(configured) && configured > 0
    ? configured
    : DEFAULT_ORAMA_HYDRATION_THRESHOLD;
}

async function shouldUseLargeCorpusLazyMode(
  store: Pick<ObservationStore, 'countAll' | 'hasLexicalIndex'>,
): Promise<boolean> {
  if (!store.hasLexicalIndex?.()) return false;
  const durableCount = await store.countAll?.();
  return durableCount !== undefined && durableCount >= resolveOramaHydrationThreshold();
}

async function releaseCorpusToLazyMode(): Promise<void> {
  observations = [];
  corpusLoaded = false;
  largeCorpusLazyMode = true;
  searchIndexPrepared = false;
  deferredMissingVectorDetection = null;
  missingVectorDetectionGeneration += 1;
  await resetDb();
}

// Only discard a snapshot that can be reconstructed locally and exactly.
// In particular, a remote embedding provider might not be available on wake.
let parked: { dir: string; rows: number } | undefined;
export function parkedRowCount(): number | undefined { return parked?.rows; }

export async function parkObservationIndex(): Promise<boolean> {
  if (parked || !projectDir || !loadedObservationStore?.hasLexicalIndex?.() ||
      vectorBackfillRunning || vectorSchemaUpgradePromise || deferredMissingVectorDetection) return false;
  if (!corpusLoaded || !isEmbeddingExplicitlyDisabled() || isEmbeddingEnabled()) return false;
  parked = { dir: projectDir, rows: observations.length };
  observations = [];
  corpusLoaded = false;
  searchIndexPrepared = false;
  await resetDb({ preserveStats: true });
  return true;
}

export async function wakeObservationIndex(): Promise<void> {
  if (!parked) return;
  if (parked.dir === projectDir) {
    await initObservations(parked.dir, { embeddingWriteMode, projectRoot: embeddingWorkerProjectRoot });
    await prepareSearchIndex();
    const { isMiniSkillStoreInitialized } = await import('../store/mini-skill-store.js');
    if (isMiniSkillStoreInitialized()) await (await import('./freshness.js')).reindexMiniSkills();
  }
  parked = undefined;
}

/** @internal Reset in-process observation state between tests. */
export function resetObservationRuntime(): void {
  parked = undefined;
  observations = [];
  nextId = 1;
  projectDir = null;
  searchIndexPrepared = false;
  deferredMissingVectorDetection = null;
  missingVectorDetectionGeneration += 1;
  corpusLoaded = false;
  largeCorpusLazyMode = false;
  loadedObservationStore = null;
  embeddingWriteMode = 'background';
  embeddingWorkerProjectRoot = undefined;
  clearVectorMissingIds();
  vectorSchemaUpgradePromise = null;
  embeddingFailureLogTimestamps.clear();
}

// ── Vector-missing tracking ──────────────────────────────────────
// Tracks observation IDs whose async embedding write failed or was skipped.
// Enables observability ("how many memories lack vectors?") and backfill.
const vectorMissingIds = new Set<number>();
const vectorMissingProjectIds = new Map<number, string>();

function markVectorMissing(observationId: number, projectId: string): void {
  vectorMissingIds.add(observationId);
  vectorMissingProjectIds.set(observationId, projectId);
}

function clearVectorMissing(observationId: number): void {
  vectorMissingIds.delete(observationId);
  vectorMissingProjectIds.delete(observationId);
}

function clearVectorMissingIds(): void {
  vectorMissingIds.clear();
  vectorMissingProjectIds.clear();
}
let vectorBackfillRunning = false;
let vectorSchemaUpgradePromise: Promise<boolean> | null = null;
let lastVectorBackfill: {
  attempted: number;
  succeeded: number;
  failed: number;
  lastError?: string;
  finishedAt: string;
} | null = null;
const embeddingFailureLogTimestamps = new Map<string, number>();
const EMBEDDING_FAILURE_LOG_COOLDOWN_MS = 30_000;
const MAX_EMBEDDING_FAILURE_KEYS = 1_024;

function logEmbeddingFailureOnce(key: string, message: string): void {
  const now = Date.now();
  const last = embeddingFailureLogTimestamps.get(key) ?? 0;
  if (now - last < EMBEDDING_FAILURE_LOG_COOLDOWN_MS) return;
  if (!embeddingFailureLogTimestamps.has(key) && embeddingFailureLogTimestamps.size >= MAX_EMBEDDING_FAILURE_KEYS) {
    const oldest = embeddingFailureLogTimestamps.keys().next().value;
    if (oldest !== undefined) embeddingFailureLogTimestamps.delete(oldest);
  }
  embeddingFailureLogTimestamps.delete(key);
  embeddingFailureLogTimestamps.set(key, now);
  console.error(message);
}

function normalizeEmbeddingFailure(error: unknown): { key: string; message: string } {
  const raw = error instanceof Error ? error.message : String(error);

  if (
    /embedding api error \(401\)/i.test(raw) ||
    /invalid_api_key/i.test(raw) ||
    /incorrect api key/i.test(raw) ||
    /unauthorized/i.test(raw)
  ) {
    return {
      key: 'embedding-auth',
      message: 'Embedding API returned an invalid API key response; using BM25 until embedding recovers',
    };
  }

  if (/embedding api timeout/i.test(raw)) {
    return {
      key: 'embedding-timeout',
      message: 'Embedding API timed out; using BM25 until embedding recovers',
    };
  }

  return {
    key: raw,
    message: raw,
  };
}

function vectorBackfillError(error: unknown): string {
  return sanitizeCredentials(normalizeEmbeddingFailure(error).message).slice(0, 1_000);
}

function queueVectorBackfill(
  projectId: string,
  options: { detachedWorker?: boolean; projectRoot?: string } = {},
): void {
  const dataDir = projectDir;
  if (!dataDir) return;
  void import('../runtime/maintenance-jobs.js')
    .then(({ MaintenanceJobStore }) => {
      const job = new MaintenanceJobStore(dataDir).enqueue({
        projectId,
        kind: 'vector-backfill',
        dedupeKey: 'vector-backfill',
        payload: { limit: 12 },
      });
      // A retrying job is intentionally in cooldown. Starting a new detached
      // process for every hook event would turn one provider outage into a
      // process storm even though the durable queue already deduplicated it.
      // Keep compatibility with lightweight test/embedding adapters that only
      // implement enqueue and return no job receipt.
      const due = !job || (job.status === 'pending' && job.runAfter <= Date.now());
      if (due && options.detachedWorker && options.projectRoot) {
        void import('../runtime/vector-backfill-runner.js')
          .then(({ launchDetachedVectorBackfill }) => {
            launchDetachedVectorBackfill({
              projectId,
              projectRoot: options.projectRoot!,
              dataDir,
            });
          })
          .catch(() => {
            // The durable queue remains available to a later MCP session.
          });
      }
    })
    .catch(() => {
      // Memory writes remain durable even when the optional maintenance queue is unavailable.
    });
}

async function bindObservationCodeRefsBestEffort(observation: Observation): Promise<boolean> {
  if (!projectDir) return true;
  try {
    const { CodeGraphStore } = await import('../codegraph/store.js');
    const { bindObservationToCode } = await import('../codegraph/binder.js');
    const codeStore = new CodeGraphStore();
    await codeStore.init(projectDir);
    await bindObservationToCode(codeStore, observation);
    return true;
  } catch {
    // Code refs enrich memory retrieval, but memory writes must remain durable without them.
    return false;
  }
}

async function persistEvidenceCard(observation: Observation): Promise<boolean> {
  if (!projectDir) return true;
  try {
    const evidence = new EvidenceCardStore();
    await evidence.init(projectDir);
    evidence.upsertObservation(observation);
    return true;
  } catch (error) {
    // Evidence is a derived control-plane projection. A failed projection must
    // never roll back the canonical observation, but it must be visible for a
    // later repair/sync pass.
    console.error(`[memorix] Evidence card projection failed for obs-${observation.id}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

async function acknowledgeObservationProjection(observation: Observation): Promise<void> {
  if (!projectDir) return;
  try {
    const { MaintenanceJobStore } = await import('../runtime/maintenance-jobs.js');
    new MaintenanceJobStore(projectDir).acknowledgePending(
      observation.projectId,
      'observation-project',
      'observation-project:' + observation.id,
    );
  } catch {
    // The pending outbox row remains recoverable by the maintenance worker.
  }
}

function queueClaimDerivation(observation: Observation): void {
  const dataDir = projectDir;
  const isExplicit = observation.sourceDetail === 'explicit';
  const isGit = observation.source === 'git' || observation.sourceDetail === 'git-ingest';
  if (!dataDir || (!isExplicit && !isGit)) return;
  try {
    enqueueClaimDerivation({
      dataDir,
      projectId: observation.projectId,
      observationId: observation.id,
    });
  } catch {
    // The observation remains durable; a later scan can recover its claim.
  }
}

function queueObservationQualification(observation: Observation): void {
  const dataDir = projectDir;
  if (!dataDir || observation.admissionState !== 'candidate') return;
  try {
    enqueueObservationQualification({
      dataDir,
      projectId: observation.projectId,
      source: 'automatic-capture:' + observation.id,
    });
  } catch {
    // Candidate evidence remains available for a later qualification scan.
  }
}

async function enqueueObservationDerivedWork(tx: StoreTransaction, observation: Observation): Promise<boolean> {
  if (!tx.enqueueMaintenanceJob) return false;
  if (!isEmbeddingExplicitlyDisabled()) {
    await tx.enqueueMaintenanceJob({
      projectId: observation.projectId,
      kind: 'vector-backfill',
      dedupeKey: 'vector-backfill',
      payload: { limit: 12 },
    });
  }
  if (observation.admissionState === 'candidate') {
    await tx.enqueueMaintenanceJob({
      projectId: observation.projectId,
      kind: 'observation-qualify',
      dedupeKey: 'observation-qualify',
      payload: { source: 'automatic-capture:' + observation.id, limit: 100 },
    });
  }
  const claimSource = observation.sourceDetail === 'explicit'
    || observation.source === 'git'
    || observation.sourceDetail === 'git-ingest';
  if (claimSource && resolveObservationVisibility(observation) === 'project') {
    await tx.enqueueMaintenanceJob({
      projectId: observation.projectId,
      kind: 'claim-derive',
      dedupeKey: 'claim-derive:' + observation.id,
      payload: { observationId: observation.id },
    });
  }
  await enqueueObservationProjectionWork(tx, observation);
  return true;
}

/** Register a recoverable projection for any canonical observation mutation. */
async function enqueueObservationProjectionWork(
  tx: StoreTransaction,
  observation: Observation,
): Promise<void> {
  if (!tx.enqueueMaintenanceJob) return;
  await tx.enqueueMaintenanceJob({
    projectId: observation.projectId,
    kind: 'observation-project',
    dedupeKey: 'observation-project:' + observation.id,
    payload: { observationId: observation.id },
  });
}

function isVectorCompatibleWithCurrentIndex(embedding: number[] | null): boolean {
  if (!embedding) return false;
  const vectorDimensions = getVectorDimensions();
  return vectorDimensions !== null &&
    embedding.length === vectorDimensions &&
    embedding.every(Number.isFinite);
}

/**
 * A cache-less API startup deliberately creates a lexical index so MCP can
 * answer immediately. Once the background lane obtains its first vector, the
 * in-memory index must be rebuilt with a vector field in this same process.
 */
async function upgradeVectorSchemaAfterFirstEmbedding(embedding: number[]): Promise<boolean> {
  if (isVectorCompatibleWithCurrentIndex(embedding)) return true;
  if (!embedding.every(Number.isFinite)) return false;

  const targetProjectDir = projectDir;
  if (!vectorSchemaUpgradePromise) {
    vectorSchemaUpgradePromise = getDb()
      .then(async () => {
        // Lazy corpus mode intentionally has no in-memory observations. The
        // provider dimensions are enough to create the Orama schema; a full
        // corpus rebuild would be both unnecessary and impossible here.
        if (getVectorDimensions() === null && observations.length > 0) await reindexObservations();
        return projectDir === targetProjectDir && isVectorCompatibleWithCurrentIndex(embedding);
      })
      .catch(() => false)
      .finally(() => {
        vectorSchemaUpgradePromise = null;
      });
  }
  return vectorSchemaUpgradePromise;
}

/**
 * Initialize the observations manager with a project directory.
 * Auto-initializes the ObservationStore if not already set.
 */
export async function initObservations(
  dir: string,
  options: ObservationRuntimeOptions = {},
): Promise<void> {
  embeddingWriteMode = options.embeddingWriteMode ?? 'background';
  embeddingWorkerProjectRoot = options.projectRoot;
  await initObservationStore(dir);
  const store = getObservationStore();

  if (!options.backfillProjectId && projectDir === dir && loadedObservationStore === store) {
    if (options.skipCorpusLoad || corpusLoaded) return;
  }

  nextId = await store.loadIdCounter();
  projectDir = dir;
  searchIndexPrepared = false;
  deferredMissingVectorDetection = null;
  missingVectorDetectionGeneration += 1;
  vectorSchemaUpgradePromise = null;
  if (options.skipCorpusLoad) {
    largeCorpusLazyMode = false;
    observations = [];
    corpusLoaded = false;
    loadedObservationStore = store;
    return;
  }

  const durableCount = await store.countAll?.();
  largeCorpusLazyMode = Boolean(
    !options.forceCorpusLoad &&
    durableCount !== undefined &&
    durableCount >= resolveOramaHydrationThreshold() &&
    store.hasLexicalIndex?.(),
  );
  if (options.backfillProjectId && !largeCorpusLazyMode) {
    // First-vector schema upgrades reuse this snapshot. Keep all statuses,
    // but never hydrate or schedule another project's observations.
    observations = await store.loadByProject(options.backfillProjectId);
    largeCorpusLazyMode = false;
    corpusLoaded = false; // A later ordinary initialization still needs the full corpus.
    loadedObservationStore = store;
    return;
  }

  if (largeCorpusLazyMode) {
    // SQLite/FTS5 and the optional persistent semantic index serve the search
    // path. Management/detail paths explicitly call ensureCorpusLoaded().
    observations = [];
    corpusLoaded = false;
    loadedObservationStore = store;
    return;
  }
  observations = await store.loadAll();
  corpusLoaded = true;
  loadedObservationStore = store;
}

function scheduleObservationEmbedding(input: {
  observation: Observation;
  searchableText: string;
  doc: MemorixDocument;
}): void {
  const { observation, searchableText, doc } = input;
  const { id: observationId, projectId } = observation;
  markVectorMissing(observationId, projectId);

  // Ordinary store must not pay embedding-provider or cache I/O when vectors
  // are disabled. Check before generateEmbedding() so MEMORIX_EMBEDDING=off
  // stays on the lexical write path.
  if (isEmbeddingExplicitlyDisabled()) {
    clearVectorMissing(observationId);
    return;
  }

  // A network fetch keeps Node's event loop alive even when its Promise is not
  // awaited. One-shot CLI commands therefore persist first and let a detached
  // worker consume the same durable queue.
  if (embeddingWriteMode === 'deferred') {
    queueVectorBackfill(projectId, {
      detachedWorker: true,
      projectRoot: embeddingWorkerProjectRoot,
    });
    return;
  }

  const store = loadedObservationStore;
  const revision = store?.vectorRevision?.(observation);
  void generateEmbedding(searchableText).then(async (embedding) => {
    if (embedding) {
      if (!isVectorCompatibleWithCurrentIndex(embedding)) {
        await upgradeVectorSchemaAfterFirstEmbedding(embedding);
      }
      if (!isVectorCompatibleWithCurrentIndex(embedding)) {
        const vectorDimensions = getVectorDimensions();
        console.error(
          `[memorix] Embedding dimension mismatch for obs-${observationId}: provider returned ${embedding.length}d, index expects ${vectorDimensions ?? 'unknown'}d (kept in backfill queue)`,
        );
        queueVectorBackfill(projectId);
        return;
      }
      try {
        if (store !== loadedObservationStore || (revision && !revision.isCurrent())) return;
        await removeObservation(makeOramaObservationId(projectId, observationId));
        await insertObservation(Object.assign({}, doc, { embedding }));
        if (projectDir) {
          await queueSemanticVector(projectDir, {
            observationId,
            projectId,
            status: doc.status,
            visibility: doc.visibility,
            vector: embedding,
            revision,
          }, { requirePersistence: true });
        }
        if (store === loadedObservationStore && (!revision || revision.isCurrent())) clearVectorMissing(observationId);
      } catch {
        console.error(`[memorix] Embedding index update failed for obs-${observationId} (kept in backfill queue)`);
        queueVectorBackfill(projectId);
      }
    } else if (isEmbeddingExplicitlyDisabled()) {
        clearVectorMissing(observationId);
    } else {
      queueVectorBackfill(projectId);
      logEmbeddingFailureOnce(
        'provider-unavailable',
        `[memorix] Embedding provider unavailable (using BM25 until embedding recovers; queued obs-${observationId} for retry)`,
      );
    }
  }).catch((err) => {
    queueVectorBackfill(projectId);
    const failure = normalizeEmbeddingFailure(err);
    logEmbeddingFailureOnce(
      failure.key,
      `[memorix] Async embedding failed (using BM25 until embedding recovers; queued obs-${observationId} for retry): ${failure.message}`,
    );
  });
}

/**
 * Check cross-process freshness and reload if another process has written.
 *
 * Call this at every read boundary (MCP tool handler, dashboard API, etc.)
 * BEFORE reading observations[] via getObservation / getAllObservations /
 * getProjectObservations / getObservationCount.
 *
 * When the SQLite storage_generation has advanced beyond our local snapshot:
 *   1. Reloads observations[] from the store
 *   2. Updates nextId from the store
 *   3. Rebuilds the Orama search index (so vector + BM25 search stay in sync)
 *
 * For DegradedBackend this is a no-op (always returns false).
 */
export async function ensureFreshObservations(options: { loadCorpus?: boolean } = {}): Promise<boolean> {
  if (!projectDir) return false;
  const loadCorpus = options.loadCorpus !== false;
  try {
    const store = getObservationStore();
    const wasStale = await store.ensureFresh();
    if (!corpusLoaded && loadCorpus) {
      observations = await store.loadAll();
      nextId = await store.loadIdCounter();
      corpusLoaded = true;
      largeCorpusLazyMode = await shouldUseLargeCorpusLazyMode(store);
      searchIndexPrepared = false;
      deferredMissingVectorDetection = null;
      missingVectorDetectionGeneration += 1;
      return true;
    }
    if (wasStale) {
      nextId = await store.loadIdCounter();
      if (corpusLoaded) {
        if (await shouldUseLargeCorpusLazyMode(store)) {
          await releaseCorpusToLazyMode();
          if (loadCorpus) {
            observations = await store.loadAll();
            corpusLoaded = true;
          }
        } else {
          largeCorpusLazyMode = false;
          observations = await store.loadAll();
          await reindexObservations();
          searchIndexPrepared = true;
        }
      }
      return true;
    }
  } catch {
    // Best-effort — don't crash the read path on freshness failure
  }
  return false;
}

/** Load the full durable corpus for management/detail operations only. */
export async function ensureCorpusLoaded(): Promise<void> {
  await ensureFreshObservations({ loadCorpus: true });
}

/**
 * Reload the in-memory observation cache (and rebuild Orama if already prepared)
 * after an in-process store write that bypassed storeObservation(), such as
 * importFromJson().
 */
export async function refreshObservationsFromStore(): Promise<void> {
  if (!projectDir) return;
  const store = getObservationStore();
  if (loadedObservationStore !== store) return;
  nextId = await store.loadIdCounter();
  if (corpusLoaded) {
    if (await shouldUseLargeCorpusLazyMode(store)) {
      await releaseCorpusToLazyMode();
      return;
    }
    largeCorpusLazyMode = false;
    observations = await store.loadAll();
    if (searchIndexPrepared) {
      await reindexObservations();
    }
  }
}

/**
 * @internal Observation-only freshness gate.
 *
 * Public callers should use `withFreshIndex()` from freshness.ts instead,
 * which also covers mini-skills. This function remains for internal use
 * by the freshness module and legacy test code only.
 */
export async function withFreshObservations<T>(fn: () => T | Promise<T>): Promise<T> {
  await ensureFreshObservations();
  return fn();
}

/**
 * Store a new observation.
 *
 * This is the primary write API — called by the `memorix_store` MCP tool.
 * Automatically:
 *   1. Assigns an incremental ID
 *   2. Counts tokens for the observation content
 *   3. Inserts into Orama for full-text search
 *   4. Persists to disk
 */
function formatAttachmentProvenance(attachments?: ObservationAttachment[]): string {
  return (attachments ?? []).map((attachment) => [
    attachment.name,
    attachment.modality,
    attachment.mimeType,
    attachment.url,
  ].filter(Boolean).join(' ')).join('\n');
}

export async function storeObservation(input: {
  entityName: string;
  type: ObservationType;
  title: string;
  narrative: string;
  facts?: string[];
  filesModified?: string[];
  concepts?: string[];
  projectId: string;
  topicKey?: string;
  sessionId?: string;
  progress?: ProgressInfo;
  source?: 'agent' | 'git' | 'manual';
  commitHash?: string;
  relatedCommits?: string[];
  relatedEntities?: string[];
  /** Safe HTTPS media references only; inline media is rejected. */
  attachments?: ObservationAttachment[];
  sourceDetail?: 'explicit' | 'hook' | 'git-ingest';
  valueCategory?: 'core' | 'contextual' | 'ephemeral';
  admissionState?: ObservationAdmissionState;
  admissionReason?: string;
  visibility?: ObservationVisibility;
  sharedWithAgentIds?: string[];
  createdByAgentId?: string;
  validFrom?: string;
  validUntil?: string;
  supersededBy?: number;
  spatialContext?: import('../types.js').SpatialContext;
  executionOutcome?: import('../types.js').ExecutionOutcome;
  /** Internal optimistic precondition. null means create only. */
  expectedTopic?: Observation | null;
  /** Optional caller-bound write scope for topic-key upserts. */
  visibilityReader?: ObservationReader;
  /**
   * Internal transaction callback for a second SQLite record that must either
   * commit with this observation or not exist at all. It is intentionally not
   * exposed through the SDK input surface.
   */
  onPersisted?: (observation: Observation) => void | Promise<void>;
}): Promise<{ observation: Observation; upserted: boolean; restoredFrom?: Observation['status'] }> {
  const now = new Date().toISOString();

  // ── Central secret sanitization — strip credential values before any persistence ──
  // Covers all write paths: hooks, git-ingest, CLI, reasoning, compact-on-write, etc.
  input = { ...input, title: sanitizeCredentials(input.title), narrative: sanitizeCredentials(input.narrative), facts: input.facts?.map(sanitizeCredentials) };

  const safeAttachments = input.attachments?.map((attachment) => {
    validateEmbeddingInput({ modality: attachment.modality, url: attachment.url });
    return {
      modality: attachment.modality,
      url: attachment.url,
      ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
      ...(attachment.name ? { name: attachment.name } : {}),
    } satisfies ObservationAttachment;
  });
  if (safeAttachments) input = { ...input, attachments: safeAttachments };


  // Sync the local cache before using it as the topicKey fast path. This costs a
  // generation read in the normal case and only reloads when another process wrote.
  // Write-only / hook processes skip the corpus cache; disk findByTopicKey is authoritative.
  await ensureFreshObservations({ loadCorpus: false });

  // Topic key upsert: fast-path check in-memory (optimistic, may be stale).
  // A second authoritative check happens inside the file lock to prevent TOCTOU races
  // where two concurrent calls with the same topicKey both miss this check.
  if (input.topicKey && corpusLoaded) {
    const existing = observations.find(
      o => o.topicKey === input.topicKey && o.projectId === input.projectId,
    );
    if (existing) {
      if (input.visibilityReader && !canManageObservation(existing, input.visibilityReader)) {
        throw new Error('Cannot update a memory outside this session\'s write scope.');
      }
      return upsertObservation(existing, input, now);
    }
  }

  // ── Pre-compute enrichments (pure, no side-effects) ──
  const contentForExtraction = [input.title, input.narrative, ...(input.facts ?? [])].join(' ');
  const extracted = extractEntities(contentForExtraction);
  const enrichedConcepts = enrichConcepts(input.concepts ?? [], extracted);
  const userFiles = new Set((input.filesModified ?? []).map((f) => f.toLowerCase()));
  const enrichedFiles = [...(input.filesModified ?? [])];
  for (const f of extracted.files) {
    if (!userFiles.has(f.toLowerCase())) {
      enrichedFiles.push(f);
    }
  }
  const fullText = [
    input.title, input.narrative,
    ...(input.facts ?? []), ...enrichedFiles, ...enrichedConcepts,
  ].join(' ');
  const tokens = countTextTokens(fullText);

  // ── Atomic write: ID allocation + persist + in-memory push inside lock ──
  // This prevents concurrent calls from getting duplicate IDs or silently
  // losing observations due to stale in-memory state.
  let observation!: Observation;
  let doc!: MemorixDocument;

  let upsertedInsideLock = false;
  let reloadCacheAfterCommit = false;
  let persistedCallbackInvoked = false;
  let derivedJobsCommitted = false;
  const assignAndPersist = async () => {
    if (projectDir) {
      const store = getObservationStore();
      const cachedGeneration = store.getGeneration();
      await store.atomic(async (tx) => {
        const transactionGeneration = await tx.getGeneration();
        const diskNextId = await tx.loadIdCounter();

        // A different writer committed after the cache freshness check but before
        // this transaction acquired its lock. Keep the cache coherent after commit.
        reloadCacheAfterCommit = transactionGeneration !== cachedGeneration;

        // ── Atomic topicKey re-check inside lock (prevents TOCTOU race) ──
        // Two concurrent calls with the same topicKey may both pass the fast-path
        // check above, but here we re-check against the authoritative disk state.
        if (input.topicKey) {
          const diskExisting = await tx.findByTopicKey(input.projectId, input.topicKey);
          if (!diskExisting && input.expectedTopic) throw new Error('Topic changed during capture');
          if (diskExisting) {
            if (input.visibilityReader && !canManageObservation(diskExisting, input.visibilityReader)) {
              throw new Error('Cannot update a memory outside this session\'s write scope.');
            }
            // Switch to upsert path — update the existing observation after this
            // short transaction has released its lock.
            upsertedInsideLock = true;
            observation = diskExisting;
            return; // Exit atomic — upsert will be handled after assignAndPersist
          }
        }

        // Use the higher of in-memory vs disk counter (handles multi-process)
        const id = Math.max(nextId, diskNextId);

        observation = {
          id,
          entityName: input.entityName,
          type: input.type,
          title: input.title,
          narrative: input.narrative,
          facts: input.facts ?? [],
          filesModified: enrichedFiles,
          concepts: enrichedConcepts,
          tokens,
          createdAt: now,
          projectId: input.projectId,
          hasCausalLanguage: extracted.hasCausalLanguage,
          topicKey: input.topicKey,
          revisionCount: 1,
          sessionId: input.sessionId,
          status: 'active',
          validFrom: input.validFrom ?? now,
          ...(input.validUntil ? { validUntil: input.validUntil } : {}),
          ...(input.supersededBy !== undefined ? { supersededBy: input.supersededBy } : {}),
          progress: input.progress,
          source: input.source,
          commitHash: input.commitHash,
          relatedCommits: input.relatedCommits,
          relatedEntities: input.relatedEntities,
          attachments: input.attachments,
          sourceDetail: input.sourceDetail,
          valueCategory: input.valueCategory,
          admissionState: input.admissionState,
          admissionReason: input.admissionReason ? sanitizeCredentials(input.admissionReason) : undefined,
          visibility: input.visibility ?? 'project',
          sharedWithAgentIds: input.sharedWithAgentIds,
          createdByAgentId: input.createdByAgentId,
          ...(input.spatialContext ? { spatialContext: input.spatialContext } : {}),
          ...(input.executionOutcome ? { executionOutcome: input.executionOutcome } : {}),
          // Predict the generation that atomic() will commit after this callback.
          // bumpGeneration() runs after fn(tx) returns, incrementing by 1.
          writeGeneration: transactionGeneration + 1,
        };

        await tx.insert(observation);
        derivedJobsCommitted = await enqueueObservationDerivedWork(tx, observation);
        await input.onPersisted?.(observation);
        persistedCallbackInvoked = true;
        await tx.saveIdCounter(id + 1);
      });

      // Phase 4a: confirm writeGeneration matches actual post-bump value
      observation.writeGeneration = store.getGeneration();

      // A long-lived writer can cross the hydration threshold after startup.
      // Release the hot Orama corpus at that point and let FTS5/semantic shadow
      // indexes serve subsequent searches. Durable SQLite rows are untouched.
      if (
        corpusLoaded &&
        observations.length >= resolveOramaHydrationThreshold() &&
        store.hasLexicalIndex?.()
      ) {
        await releaseCorpusToLazyMode();
      }

      if (upsertedInsideLock || reloadCacheAfterCommit) {
        if (corpusLoaded) {
          observations = await store.loadAll();
          nextId = await store.loadIdCounter();
          if (upsertedInsideLock) {
            observation = observations.find((candidate) => candidate.id === observation.id)
              ?? observation;
          }
        } else {
          nextId = await store.loadIdCounter();
        }
      } else {
        if (corpusLoaded) observations.push(observation);
        nextId = observation.id + 1;
      }

      // If the atomic block detected a topicKey duplicate, skip Orama insert — upsert handles it
      if (upsertedInsideLock) return;
    } else {
      // No projectDir (e.g., tests) — just use in-memory counter
      const id = nextId++;
      observation = {
        id,
        entityName: input.entityName,
        type: input.type,
        title: input.title,
        narrative: input.narrative,
        facts: input.facts ?? [],
        filesModified: enrichedFiles,
        concepts: enrichedConcepts,
        tokens,
        createdAt: now,
        projectId: input.projectId,
        hasCausalLanguage: extracted.hasCausalLanguage,
        topicKey: input.topicKey,
        revisionCount: 1,
        sessionId: input.sessionId,
        status: 'active',
        validFrom: input.validFrom ?? now,
        ...(input.validUntil ? { validUntil: input.validUntil } : {}),
        ...(input.supersededBy !== undefined ? { supersededBy: input.supersededBy } : {}),
        progress: input.progress,
        source: input.source,
        commitHash: input.commitHash,
        relatedCommits: input.relatedCommits,
        relatedEntities: input.relatedEntities,
      attachments: input.attachments,
        sourceDetail: input.sourceDetail,
        valueCategory: input.valueCategory,
        admissionState: input.admissionState,
        admissionReason: input.admissionReason ? sanitizeCredentials(input.admissionReason) : undefined,
        visibility: input.visibility ?? 'project',
        sharedWithAgentIds: input.sharedWithAgentIds,
        createdByAgentId: input.createdByAgentId,
        ...(input.spatialContext ? { spatialContext: input.spatialContext } : {}),
        ...(input.executionOutcome ? { executionOutcome: input.executionOutcome } : {}),
        writeGeneration: 0,
      };
      observations.push(observation);
      await input.onPersisted?.(observation);
      persistedCallbackInvoked = true;
    }

    // Build Orama doc AFTER id is assigned
    doc = {
      id: makeOramaObservationId(input.projectId, observation.id),
      observationId: observation.id,
      entityName: input.entityName,
      type: input.type,
      title: input.title,
      narrative: input.narrative,
      facts: (input.facts ?? []).join('\n'),
      filesModified: enrichedFiles.join('\n'),
      concepts: enrichedConcepts.map(c => c.replace(/-/g, ' ')).join(', '),
      attachments: formatAttachmentProvenance(input.attachments),
      tokens,
      createdAt: now,
      projectId: input.projectId,
      accessCount: 0,
      lastAccessedAt: '',
      status: 'active',
      source: input.source ?? 'agent',
      sourceDetail: input.sourceDetail ?? '',
      valueCategory: input.valueCategory ?? '',
      admissionState: input.admissionState ?? '',
      admissionReason: input.admissionReason ? sanitizeCredentials(input.admissionReason) : '',
      visibility: input.visibility ?? 'project',
      createdByAgentId: input.createdByAgentId ?? '',
      sharedWithAgentIds: JSON.stringify(input.sharedWithAgentIds ?? []),
      validFrom: observation.validFrom ?? now,
      validUntil: observation.validUntil ?? '',
      supersededBy: observation.supersededBy ?? 0,
    };

    // Hook / write-only processes persist SQLite only. The control plane
    // picks the row up via ensureFresh. Creating Orama here would load the
    // embedding provider and the on-disk vector cache in a 10s hook budget.
    if (corpusLoaded && !largeCorpusLazyMode) {
      await insertObservation(doc);
    }
  };

  await assignAndPersist();

  // If the lock discovered a topicKey duplicate on disk, delegate to upsert
  if (upsertedInsideLock) {
    return upsertObservation(observation, input, now);
  }

  // The normal persistent path invokes the callback inside the SQLite
  // transaction. Keep the in-memory fallback defensively covered too.
  if (!persistedCallbackInvoked) await input.onPersisted?.(observation);

  const codeRefsProjected = await bindObservationCodeRefsBestEffort(observation);
  const evidenceProjected = await persistEvidenceCard(observation);
  if (codeRefsProjected && evidenceProjected) await acknowledgeObservationProjection(observation);
  if (!derivedJobsCommitted) {
    queueObservationQualification(observation);
    if (resolveObservationVisibility(observation) === 'project') {
      queueClaimDerivation(observation);
    }
  }

  scheduleObservationEmbedding({
    observation,
    searchableText: [input.title, input.narrative, ...(input.facts ?? [])].join(' '),
    doc,
  });

  return { observation, upserted: false };
}

/**
 * Update an existing observation via topic key upsert.
 * Replaces content but preserves the original ID and createdAt.
 */
async function upsertObservation(
  existing: Observation,
  input: {
    entityName: string;
    type: ObservationType;
    title: string;
    narrative: string;
    facts?: string[];
    filesModified?: string[];
    concepts?: string[];
    projectId: string;
    topicKey?: string;
    sessionId?: string;
    progress?: ProgressInfo;
    attachments?: ObservationAttachment[];
    sourceDetail?: 'explicit' | 'hook' | 'git-ingest';
    valueCategory?: 'core' | 'contextual' | 'ephemeral';
    admissionState?: ObservationAdmissionState;
    admissionReason?: string;
    visibility?: ObservationVisibility;
    sharedWithAgentIds?: string[];
    validFrom?: string;
    validUntil?: string;
    spatialContext?: import('../types.js').SpatialContext;
    executionOutcome?: import('../types.js').ExecutionOutcome;
    visibilityReader?: ObservationReader;
    expectedTopic?: Observation | null;
    onPersisted?: (observation: Observation) => void | Promise<void>;
  },
  now: string,
): Promise<{ observation: Observation; upserted: true; restoredFrom?: Observation['status'] }> {
  // ── Central secret sanitization ──
  input = { ...input, title: sanitizeCredentials(input.title), narrative: sanitizeCredentials(input.narrative), facts: input.facts?.map(sanitizeCredentials) };

  // Auto-extract and enrich (same as storeObservation)
  const contentForExtraction = [input.title, input.narrative, ...(input.facts ?? [])].join(' ');
  const extracted = extractEntities(contentForExtraction);
  const enrichedConcepts = enrichConcepts(input.concepts ?? [], extracted);
  const userFiles = new Set((input.filesModified ?? []).map((f) => f.toLowerCase()));
  const enrichedFiles = [...(input.filesModified ?? [])];
  for (const f of extracted.files) {
    if (!userFiles.has(f.toLowerCase())) enrichedFiles.push(f);
  }
  const fullText = [input.title, input.narrative, ...(input.facts ?? []), ...enrichedFiles, ...enrichedConcepts].join(' ');
  const tokens = countTextTokens(fullText);

  const applyUpdate = (current: Observation): Observation => ({
    ...current,
    entityName: input.entityName,
    type: input.type,
    title: input.title,
    narrative: input.narrative,
    facts: input.facts ?? [],
    attachments: input.attachments,
    filesModified: enrichedFiles,
    concepts: enrichedConcepts,
    tokens,
    updatedAt: now,
    hasCausalLanguage: extracted.hasCausalLanguage,
    revisionCount: (current.revisionCount ?? 1) + 1,
    status: 'active',
    validFrom: input.validFrom ?? current.validFrom ?? current.createdAt,
    validUntil: input.validUntil,
    supersededBy: undefined,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.progress ? { progress: input.progress } : {}),
    ...(input.sourceDetail !== undefined ? { sourceDetail: input.sourceDetail } : {}),
    ...(input.valueCategory !== undefined ? { valueCategory: input.valueCategory } : {}),
    ...(input.admissionState !== undefined ? { admissionState: input.admissionState } : {}),
    ...(input.admissionReason !== undefined ? { admissionReason: sanitizeCredentials(input.admissionReason) } : {}),
    ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
    ...(input.sharedWithAgentIds !== undefined ? { sharedWithAgentIds: input.sharedWithAgentIds } : {}),
    ...(input.spatialContext !== undefined ? { spatialContext: input.spatialContext } : {}),
    ...(input.executionOutcome !== undefined ? { executionOutcome: input.executionOutcome } : {}),
  });

  let previousStatus = existing.status;
  let updated = applyUpdate(existing);
  let derivedJobsCommitted = false;
  if (projectDir) {
    const store = getObservationStore();
    await store.atomic(async (tx) => {
      const current = await tx.getById(existing.id);
      if (!current || current.projectId !== existing.projectId) {
        throw new Error('Topic observation changed before update');
      }
      if (current.topicKey !== existing.topicKey || !canManageObservation(current, input.visibilityReader)) {
        throw new Error('Cannot update a memory outside the current write scope.');
      }
      const expected = input.expectedTopic;
      if (expected !== undefined && (!expected || expected.id !== current.id || expected.createdAt !== current.createdAt
          || expected.revisionCount !== current.revisionCount || expected.status !== current.status
          || expected.updatedAt !== current.updatedAt || expected.validUntil !== current.validUntil
          || expected.admissionState !== current.admissionState || expected.supersededBy !== current.supersededBy)) {
        throw new Error('Topic changed during capture');
      }
      previousStatus = current.status;
      updated = applyUpdate(current);
      updated.writeGeneration = (await tx.getGeneration()) + 1;
      await tx.update(updated);
      derivedJobsCommitted = await enqueueObservationDerivedWork(tx, updated);
      await input.onPersisted?.(updated);
    });
    updated.writeGeneration = store.getGeneration();
  } else {
    await input.onPersisted?.(updated);
  }
  if (corpusLoaded) {
    const cacheIndex = observations.findIndex((observation) => observation.id === updated.id);
    if (cacheIndex >= 0) observations[cacheIndex] = updated;
  }

  // The durable update has committed; the index can now be repaired independently.
  const doc: MemorixDocument = {
    id: makeOramaObservationId(updated.projectId, updated.id),
    observationId: updated.id,
    entityName: updated.entityName,
    type: updated.type,
    title: updated.title,
    narrative: updated.narrative,
    facts: updated.facts.join('\n'),
    filesModified: enrichedFiles.join('\n'),
    concepts: enrichedConcepts.map(c => c.replace(/-/g, ' ')).join(', '),
    attachments: formatAttachmentProvenance(updated.attachments),
    tokens,
    createdAt: updated.createdAt,
    projectId: updated.projectId,
    accessCount: 0,
    lastAccessedAt: '',
    status: 'active',
    source: updated.source ?? 'agent',
    sourceDetail: updated.sourceDetail ?? '',
    valueCategory: updated.valueCategory ?? '',
    admissionState: updated.admissionState ?? '',
    admissionReason: updated.admissionReason ?? '',
    visibility: updated.visibility ?? 'project',
    createdByAgentId: updated.createdByAgentId ?? '',
    sharedWithAgentIds: JSON.stringify(updated.sharedWithAgentIds ?? []),
    validFrom: updated.validFrom ?? updated.createdAt,
    validUntil: updated.validUntil ?? '',
    supersededBy: updated.supersededBy ?? 0,
  };

  if (corpusLoaded && !largeCorpusLazyMode) {
    const oramaId = makeOramaObservationId(updated.projectId, updated.id);
    try {
      try { await removeObservation(oramaId); } catch { /* index row may be absent */ }
      await insertObservation(doc);
    } catch {
      try {
        try { await removeObservation(oramaId); } catch { /* index row may be absent */ }
        await insertObservation(doc);
      } catch (error) {
        console.error(`[memorix] Observation index projection failed for obs-${updated.id}: ${sanitizeCredentials(error instanceof Error ? error.message : String(error))}`);
      }
    }
  }

  const codeRefsProjected = await bindObservationCodeRefsBestEffort(updated);
  const evidenceProjected = await persistEvidenceCard(updated);
  if (codeRefsProjected && evidenceProjected) await acknowledgeObservationProjection(updated);
  if (!derivedJobsCommitted) {
    queueObservationQualification(updated);
    if (resolveObservationVisibility(updated) === 'project') {
      queueClaimDerivation(updated);
    }
  }

  scheduleObservationEmbedding({
    observation: updated,
    searchableText: [input.title, input.narrative, ...(input.facts ?? [])].join(' '),
    doc,
  });

  return {
    observation: updated, upserted: true,
    ...(previousStatus && previousStatus !== 'active' ? { restoredFrom: previousStatus } : {}),
  };
}

/**
 * Get an observation by ID.
 */
export function getObservation(id: number, projectId?: string): Observation | undefined {
  return observations.find((o) => o.id === id && (projectId ? o.projectId === projectId : true));
}

/**
 * Promote or demote an automatic observation without changing its content.
 * The expected-state guard keeps concurrent maintenance workers from
 * resurrecting an observation that another writer has already changed.
 */
export async function updateObservationAdmission(input: {
  observationId: number;
  projectId?: string;
  expectedState?: ObservationAdmissionState;
  /** Exact SQLite row checked before asynchronous source binding. */
  expectedObservation?: Observation;
  admissionState: ObservationAdmissionState;
  admissionReason: string;
  visibility?: ObservationVisibility;
}): Promise<Observation | undefined> {
  await ensureFreshObservations({ loadCorpus: false });
  let cached = observations.find((observation) =>
    observation.id === input.observationId &&
    (!input.projectId || observation.projectId === input.projectId),
  );
  if (!cached && projectDir) {
    const stored = await getObservationStore().getById(input.observationId);
    if (stored && (!input.projectId || stored.projectId === input.projectId)) {
      cached = stored;
    }
  }
  if (!cached) return undefined;

  const now = new Date().toISOString();
  const admissionReason = sanitizeCredentials(input.admissionReason).slice(0, 240);
  const apply = (current: Observation): Observation | undefined => {
    if (input.projectId && current.projectId !== input.projectId) return undefined;
    if (input.expectedState && current.admissionState !== input.expectedState) return undefined;
    if (input.expectedObservation && JSON.stringify(input.expectedObservation) !== JSON.stringify(current)) return undefined;
    return {
      ...current,
      admissionState: input.admissionState,
      admissionReason,
      ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
      updatedAt: now,
    };
  };

  let updated: Observation | undefined;
  if (projectDir) {
    const store = getObservationStore();
    await store.atomic(async (tx) => {
      const current = await tx.getById(input.observationId);
      if (!current) return;
      const next = apply(current);
      if (!next) return;
      await tx.update(next);
      await enqueueObservationProjectionWork(tx, next);
      updated = next;
    });
  } else {
    updated = apply(cached);
  }

  if (!updated) return undefined;
  observations = observations.map((observation) =>
    observation.id === updated!.id && observation.projectId === updated!.projectId
      ? updated!
      : observation,
  );

  try {
    await updateObservationMetadata(updated.projectId, updated.id, {
      admissionState: updated.admissionState,
      admissionReason: updated.admissionReason,
      ...(updated.visibility !== undefined ? { visibility: updated.visibility } : {}),
    });
  } catch {
    // SQLite is canonical. The next index hydration repairs a missed update.
  }

  if (await persistEvidenceCard(updated)) {
    await acknowledgeObservationProjection(updated);
  }

  if (updated.admissionState === 'qualified' && resolveObservationVisibility(updated) === 'project') {
    queueClaimDerivation(updated);
  }

  return updated;
}

/**
 * Resolve observations — mark them as resolved (completed/no longer active).
 * This prevents resolved memories from appearing in default search results.
 */
export async function resolveObservations(
  ids: number[],
  status: ObservationStatus = 'resolved',
  options?: {
    supersededBy?: number;
    validUntil?: string;
    purgeTargets?: ReadonlyMap<number, { projectId: string; createdAt: string }>;
    /** Internal conditional lifecycle transition, evaluated on the locked canonical row. */
    matches?: (current: Readonly<Observation>) => boolean;
    releaseExpiredTopic?: boolean;
  },
): Promise<{ resolved: number[]; notFound: number[] }> {
  const resolved: number[] = [];
  const notFound: number[] = [];
  const changed: Observation[] = [];
  const now = new Date().toISOString();

  const applyStatus = (obs: Observation): Observation => ({
    ...obs,
    status,
    updatedAt: now,
    ...(options?.releaseExpiredTopic && status === 'resolved' && obs.validUntil
      && Date.parse(obs.validUntil) <= Date.now() ? { topicKey: undefined } : {}),
    validFrom: obs.validFrom ?? obs.createdAt,
    validUntil: status === 'active'
      ? undefined
      : (options?.validUntil ?? obs.validUntil ?? now),
    supersededBy: status === 'active'
      ? undefined
      : (options?.supersededBy ?? obs.supersededBy),
    ...(obs.progress
      ? {
          progress: {
            ...obs.progress,
            status: status === 'resolved' ? 'completed' : obs.progress.status,
          },
        }
      : {}),
  });

  // Canonical-first write: commit SQLite + derived projection outbox before
  // mutating in-memory arrays or Orama documents, and fall back to canonical
  // SQLite lookups when largeCorpusLazyMode has not hydrated observations[].
  if (projectDir) {
    const store = getObservationStore();
    await store.atomic(async (tx) => {
      for (const id of ids) {
        const targets = options?.purgeTargets;
        const expected = targets?.get(id);
        const current = await tx.getById(id) ?? (targets || options?.matches ? undefined : observations.find(o => o.id === id));
        if (!current || (options?.matches && !options.matches(current)) || (targets && (!expected || current.status === 'archived'
          || current.projectId !== expected.projectId || current.createdAt !== expected.createdAt))) {
          notFound.push(id);
          continue;
        }
        const next = applyStatus(current);
        await tx.update(next);
        await enqueueObservationProjectionWork(tx, next);
        resolved.push(id);
        changed.push(next);
      }
    });
  } else {
    for (const id of ids) {
      const current = observations.find(o => o.id === id);
      if (!current || (options?.matches && !options.matches(current))) {
        notFound.push(id);
        continue;
      }
      const next = applyStatus(current);
      resolved.push(id);
      changed.push(next);
    }
  }

  // Reflect committed updates in memory and Orama derived view.
  for (const obs of changed) {
    const existingIndex = observations.findIndex(o => o.id === obs.id && o.projectId === obs.projectId);
    if (existingIndex >= 0) {
      observations[existingIndex] = obs;
    }

    if (largeCorpusLazyMode || (options?.purgeTargets && !corpusLoaded)) {
      continue;
    }

    // Update Orama index (without blocking on embedding)
    try {
      const { removeObservation: removeObs } = await import('../store/orama-store.js');
      const oramaId = makeOramaObservationId(obs.projectId, obs.id);
      await removeObs(oramaId);
      const doc: MemorixDocument = {
        id: oramaId,
        observationId: obs.id,
        entityName: obs.entityName,
        type: obs.type,
        title: obs.title,
        narrative: obs.narrative,
        facts: obs.facts.join('\n'),
        filesModified: obs.filesModified.join('\n'),
        concepts: obs.concepts.map(c => c.replace(/-/g, ' ')).join(', '),
        attachments: formatAttachmentProvenance(obs.attachments),
        tokens: obs.tokens,
        createdAt: obs.createdAt,
        projectId: obs.projectId,
        accessCount: 0,
        lastAccessedAt: '',
        status,
        source: obs.source ?? 'agent',
        sourceDetail: obs.sourceDetail ?? '',
        valueCategory: obs.valueCategory ?? '',
        admissionState: obs.admissionState ?? '',
        admissionReason: obs.admissionReason ?? '',
        visibility: obs.visibility ?? 'project',
        createdByAgentId: obs.createdByAgentId ?? '',
        sharedWithAgentIds: JSON.stringify(obs.sharedWithAgentIds ?? []),
        validFrom: obs.validFrom ?? obs.createdAt ?? '',
        validUntil: obs.validUntil ?? '',
        supersededBy: obs.supersededBy ?? 0,
      };
      await insertObservation(doc);
      // Async embedding update (fire-and-forget)
      generateEmbedding([obs.title, obs.narrative, ...obs.facts].join(' ')).then(async (embedding) => {
        if (embedding) {
          try {
            await removeObs(oramaId);
            await insertObservation(Object.assign({}, doc, { embedding }));
          } catch { /* best effort */ }
        }
      }).catch(() => {});
    } catch { /* best effort */ }
  }

  for (const observation of changed) {
    if (await persistEvidenceCard(observation)) {
      await acknowledgeObservationProjection(observation);
    }
  }

  return { resolved, notFound };
}

/**
 * Get all observations for a project.
 * Supports alias expansion: if projectIds is an array, matches any of them.
 */
export function getProjectObservations(projectId: string | string[]): Observation[] {
  if (Array.isArray(projectId)) {
    const idSet = new Set(projectId);
    return observations.filter((o) => idSet.has(o.projectId));
  }
  return observations.filter((o) => o.projectId === projectId);
}

/**
 * Migrate observations from non-canonical project IDs to the canonical ID.
 *
 * Called once during server startup after alias registration.
 * Rewrites in-memory observations and persists changes to disk.
 *
 * @param aliasIds - All known alias IDs for this project (including canonical)
 * @param canonicalId - The canonical project ID to normalize to
 * @returns Number of observations migrated
 */
export async function migrateProjectIds(
  aliasIds: string[],
  canonicalId: string,
): Promise<number> {
  const nonCanonical = new Set(aliasIds.filter(id => id !== canonicalId));
  if (nonCanonical.size === 0) return 0;

  const store = projectDir ? getObservationStore() : null;
  if (store?.migrateProjectIds) {
    const migrated = await store.migrateProjectIds(aliasIds, canonicalId);
    if (migrated > 0 && corpusLoaded) {
      for (const observation of observations) {
        if (nonCanonical.has(observation.projectId)) observation.projectId = canonicalId;
      }
    }
    return migrated;
  }

  let migrated = 0;
  const changed: Observation[] = [];
  for (const obs of observations) {
    if (nonCanonical.has(obs.projectId)) {
      obs.projectId = canonicalId;
      migrated++;
      changed.push(obs);
    }
  }

  if (migrated > 0 && projectDir) {
    const store = getObservationStore();
    await store.atomic(async (tx) => {
      await Promise.all(changed.map((observation) => tx.update(observation)));
    });
  }

  return migrated;
}

/**
 * Get all observations (in-memory copy).
 * Used by timeline and retention to avoid unreliable Orama empty-term queries.
 */
export function getAllObservations(): Observation[] {
  return [...observations];
}

/**
 * Get the total number of stored observations.
 */
export function getObservationCount(): number {
  return observations.length;
}

/** The current durable data directory used by the observation runtime. */
export function getObservationDataDir(): string | null {
  return projectDir;
}

/**
 * Suggest a stable topic key from type + title.
 * Uses family heuristics (architecture/*, bug/*, decision/*, etc.)
 * Inspired by Engram's mem_suggest_topic_key.
 */
export function suggestTopicKey(type: string, title: string): string {
  if (sanitizeCredentials(title) !== title || title.includes('[REDACTED]')) return '';
  // Determine family from type
  let family = 'general';
  const typeLower = type.toLowerCase();
  for (const [fam, keywords] of Object.entries(TOPIC_KEY_FAMILIES)) {
    if (keywords.some(k => typeLower.includes(k))) {
      family = fam;
      break;
    }
  }

  // Normalize title to slug. Combining marks stay because they tell words apart
  // in scripts such as Hindi and Thai; emoji variation selectors and keycaps go.
  const normalized = title
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{Mn}\p{Mc}\p{N}\s-]|\p{Variation_Selector}/gu, '')
    .trim()
    .replace(/\s+/g, '-');
  const slug = Array.from(normalized).slice(0, 60).join(''); // never split a surrogate pair

  if (!slug) return '';
  return `${family}/${slug}`;
}

/**
 * Reload observations into the Orama index with full corpus embeddings.
 * Intended for explicit heavy rebuilds, not normal MCP startup.
 *
 * Optimization: uses batch embedding (ONNX processes 64 texts at a time)
 * instead of individual embed calls. This reduces startup CPU from minutes
 * to seconds for large observation sets (500+).
 */
export async function reindexObservations(): Promise<number> {
  if (observations.length === 0) return 0;

  // Reset the Orama index to ensure clean reindex (idempotent)
  await resetDb();
  searchIndexPrepared = false;
  deferredMissingVectorDetection = null;
  missingVectorDetectionGeneration += 1;
  clearVectorMissingIds();

  // Prefer already-persisted vectors for remote providers. This restores semantic
  // recall after a restart without waiting on the network; cache misses remain
  // in the existing bounded background recovery lane.
  let embeddings: (number[] | null)[] = observations.map(() => null);
  const provider = await getEmbeddingProvider();
  const canBatchEmbedAtStartup = provider !== null && !provider.name.startsWith('api-');

  // This is an explicit rebuild path. Establish the current Orama schema before
  // accepting cached vectors so a stale cache entry cannot make an observation
  // disappear from the lexical index on insert.
  await getDb();

  const texts = observations.map(obs =>
    [obs.title, obs.narrative, ...obs.facts].join(' '),
  );

  if (provider?.getCachedEmbeddings) {
    try {
      embeddings = await provider.getCachedEmbeddings(texts);
    } catch {
      // Cache lookup is optional; remote cache misses continue to background recovery.
    }
  }

  if (provider && !canBatchEmbedAtStartup) {
    console.error('[memorix] Startup reindex: restored cached API embeddings; uncached vectors stay in background recovery');
  }

  if (canBatchEmbedAtStartup) {
    try {
      embeddings = await batchGenerateEmbeddings(texts);
      // Batch embedding failed — fall back to no embeddings
    } catch {
      // Batch embedding failed; fall back to no embeddings.
    }
  }

  let count = 0;
  for (let i = 0; i < observations.length; i++) {
    const obs = observations[i];
    try {
      const embedding = embeddings[i] ?? null;
      const compatibleEmbedding = isVectorCompatibleWithCurrentIndex(embedding) ? embedding : null;
      if (embedding && !compatibleEmbedding) {
        const vectorDimensions = getVectorDimensions();
        console.error(
          `[memorix] Startup reindex embedding mismatch for obs-${obs.id}: provider returned ${embedding.length}d, index expects ${vectorDimensions ?? 'unknown'}d (queued for backfill)`,
        );
      }
      const docId = makeOramaObservationId(obs.projectId, obs.id);
      const doc: MemorixDocument = {
        id: docId,
        observationId: obs.id,
        entityName: obs.entityName,
        type: obs.type,
        title: obs.title,
        narrative: obs.narrative,
        facts: obs.facts.join('\n'),
        filesModified: obs.filesModified.join('\n'),
        concepts: obs.concepts.map((c: string) => c.replace(/-/g, ' ')).join(', '),
        attachments: formatAttachmentProvenance(obs.attachments),
        tokens: obs.tokens,
        createdAt: obs.createdAt,
        projectId: obs.projectId,
        accessCount: 0,
        lastAccessedAt: '',
        status: obs.status ?? 'active',
        source: obs.source ?? 'agent',
        sourceDetail: obs.sourceDetail ?? '',
        valueCategory: obs.valueCategory ?? '',
        admissionState: obs.admissionState ?? '',
        admissionReason: obs.admissionReason ?? '',
        visibility: obs.visibility ?? 'project',
        createdByAgentId: obs.createdByAgentId ?? '',
        sharedWithAgentIds: JSON.stringify(obs.sharedWithAgentIds ?? []),
        validFrom: obs.validFrom ?? obs.createdAt,
        validUntil: obs.validUntil ?? '',
        supersededBy: obs.supersededBy ?? 0,
        ...(compatibleEmbedding ? { embedding: compatibleEmbedding } : {}),
      };
      await insertObservation(doc);
      if (!compatibleEmbedding && !isEmbeddingExplicitlyDisabled()) {
        markVectorMissing(obs.id, obs.projectId);
      }
      count++;
    } catch (err) {
      console.error(`[memorix] Failed to reindex observation #${obs.id}: ${err}`);
    }
  }
  searchIndexPrepared = true;
  return count;
}

/**
 * Prepare the search index for startup and hot-reload without blocking on
 * corpus-wide embedding generation.
 *
 * This hydrates the lexical/BM25 index immediately so MCP availability is not
 * coupled to embedding provider throughput. Missing vectors are queued for the
 * existing background backfill cycle.
 */
/**
 * Return the in-flight promise for deferred missing-vector detection scheduled
 * by `prepareSearchIndex()`, or `null` when detection is already complete.
 */
export function getDeferredMissingVectorDetection(): Promise<void> | null {
  return deferredMissingVectorDetection;
}

/**
 * Wait for any deferred missing-vector detection scheduled by
 * `prepareSearchIndex()` to finish populating `vectorMissingIds`.
 */
export async function waitForMissingVectorDetection(): Promise<void> {
  while (deferredMissingVectorDetection) {
    const pending = deferredMissingVectorDetection;
    await pending.catch(() => undefined);
    if (deferredMissingVectorDetection === pending) break;
  }
}

export async function prepareSearchIndex(
  options: {
    skipCachedVectors?: boolean;
    awaitMissingVectors?: boolean;
    requirePersistentVectors?: boolean;
    skipVectorMaintenance?: boolean;
    enqueueMissingVectors?: boolean;
    backfillProjectId?: string;
  } = {},
): Promise<number> {
  const interactive = options.skipVectorMaintenance && !options.awaitMissingVectors && !options.requirePersistentVectors;
  if (searchIndexPrepared === true || (interactive && searchIndexPrepared === 'interactive')) {
    if (options.awaitMissingVectors) await waitForMissingVectorDetection();
    return 0;
  }

  if (largeCorpusLazyMode && getObservationStore().hasLexicalIndex?.()) {
    // Search is served by SQLite FTS5 plus the optional persistent semantic
    // shadow index. Do not pay the old full-corpus Orama hydration cost.
    if (interactive) {
      await getDb({ allowNetworkProbe: false });
      searchIndexPrepared = 'interactive';
      return 0;
    }
    searchIndexPrepared = true;
    if (!isEmbeddingExplicitlyDisabled()) {
      const store = getObservationStore();
      const projects = options.backfillProjectId ? [options.backfillProjectId] : await store.listProjectIds?.() ?? [];
      // Initialize the lightweight vector schema without hydrating the corpus.
      // The persistent Lance ID set is the source of truth in lazy mode.
      await getDb({ allowNetworkProbe: false }).catch(() => undefined);
      const persistedIds = projectDir
        ? await getPersistentSemanticVectorIds(projectDir).catch(() => null)
        : null;
      let canPersist: boolean | undefined;
      for (const projectId of projects) {
        const edited = store.pendingVectorEdits?.(projectId);
        if (edited?.size) canPersist ??= semanticIndexEnabled() && await isSemanticIndexAvailable();
        let pending = false;
        let cursor = -1;
        for (;;) {
          const ids = store.projectIdPage
            ? store.projectIdPage(projectId, cursor, 1024)
            : (await store.loadByProject(projectId)).map(o => o.id);
          for (const id of ids) {
            if (edited?.has(id) ? canPersist : !persistedIds?.has(semanticVectorKey(projectId, id))) {
              markVectorMissing(id, projectId);
              pending = true;
            }
          }
          if (!store.projectIdPage || ids.length < 1024) break;
          cursor = ids[ids.length - 1];
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        if (pending && options.enqueueMissingVectors !== false) queueVectorBackfill(projectId);
      }
    }
    return 0;
  }

  // Interactive commands need lexical search, not a recovery scan. A later
  // maintenance pass can still inspect the same corpus without inserting it twice.
  const count = searchIndexPrepared === 'interactive' ? observations.length :
    await hydrateIndexForStartup(observations as unknown as any[], {
      skipCachedVectors: options.skipCachedVectors,
    });
  if (interactive) {
    searchIndexPrepared = 'interactive';
    return count;
  }
  if (count === 0) {
    searchIndexPrepared = true;
    return 0;
  }

  const hydratedProjectDir = projectDir;
  const detectionGeneration = ++missingVectorDetectionGeneration;
  const queueMissingVectors = async () => {
    if (
      !hydratedProjectDir
      || projectDir !== hydratedProjectDir
      || missingVectorDetectionGeneration !== detectionGeneration
    ) {
      return;
    }
    clearVectorMissingIds();
    if (!isEmbeddingExplicitlyDisabled()) {
      const persistedSemanticIds = await getPersistentSemanticVectorIds(hydratedProjectDir).catch(() => null);
      const edited = loadedObservationStore?.pendingVectorEdits?.();
      const canPersist = edited?.size && semanticIndexEnabled() && await isSemanticIndexAvailable();
      if (
        projectDir !== hydratedProjectDir
        || missingVectorDetectionGeneration !== detectionGeneration
      ) {
        return;
      }
      const projectsWithMissingVectors = new Set<string>();
      for (const obs of observations) {
        // Queue ALL statuses for vector backfill — status filtering happens at query time,
        // not at index time. Omitting non-active observations here would permanently
        // exclude resolved/archived memories from hybrid search after restart.
        if (edited?.has(obs.id)
          ? canPersist || !hasObservationVector(obs.projectId, obs.id)
          : (options.requirePersistentVectors || !hasObservationVector(obs.projectId, obs.id))
            && !persistedSemanticIds?.has(semanticVectorKey(obs.projectId, obs.id))) {
          markVectorMissing(obs.id, obs.projectId);
          projectsWithMissingVectors.add(obs.projectId);
        }
      }
      if (options.enqueueMissingVectors !== false) {
        for (const projectId of projectsWithMissingVectors) queueVectorBackfill(projectId);
      }
    }
  };

  const cacheHydration = getDeferredCachedVectorHydration();
  const tracked: Promise<void> = (
    cacheHydration
      ? cacheHydration.then(queueMissingVectors, queueMissingVectors)
      : queueMissingVectors()
  )
    .catch(() => undefined)
    .finally(() => {
      if (deferredMissingVectorDetection === tracked) {
        deferredMissingVectorDetection = null;
      }
    });
  deferredMissingVectorDetection = tracked;
  searchIndexPrepared = true;

  if (cacheHydration) {
    // Let the disk cache finish outside the interactive startup path. Misses are
    // queued only after it has had a chance to restore compatible vectors.
    if (options.awaitMissingVectors) {
      await tracked;
    }
  } else {
    await tracked;
  }

  return count;
}

// ── Vector-missing observability & backfill ─────────────────────────

/**
 * Get the current set of observation IDs that are missing vector embeddings.
 * Useful for dashboards, health checks, and monitoring search quality degradation.
 */
export function getVectorMissingIds(projectId?: string): number[] {
  if (!projectId) return [...vectorMissingIds];
  if (!corpusLoaded) {
    return [...vectorMissingIds].filter((id) => vectorMissingProjectIds.get(id) === projectId);
  }
  const observationById = new Map(observations.map((observation) => [observation.id, observation]));
  return [...vectorMissingIds].filter((id) => observationById.get(id)?.projectId === projectId);
}

/**
 * Get a summary of vector embedding status.
 * Returns total observations, how many have vectors, and how many are missing.
 */
export function getVectorStatus(projectId?: string): {
  total: number;
  missing: number;
  missingIds: number[];
  backfillRunning: boolean;
  lastBackfill: typeof lastVectorBackfill;
} {
  const missingIds = getVectorMissingIds(projectId);
  return {
    total: projectId ? observations.filter((observation) => observation.projectId === projectId).length : observations.length,
    missing: missingIds.length,
    missingIds,
    backfillRunning: vectorBackfillRunning,
    lastBackfill: lastVectorBackfill,
  };
}

/**
 * Return search-index state from the same module graph that owns the hydrated
 * Orama instance. This avoids split singleton state when tools load Memorix
 * TypeScript sources through runtime loaders.
 */
export function getSearchIndexStatus(projectId?: string): {
  embeddingEnabled: boolean;
  vectorDimensions: number | null;
  lastSearchMode: string;
  prepared: boolean;
} {
  return {
    embeddingEnabled: isEmbeddingEnabled(),
    vectorDimensions: getVectorDimensions(),
    lastSearchMode: getLastSearchMode(projectId),
    prepared: Boolean(searchIndexPrepared),
  };
}

/**
 * Observability-only semantic probe. It intentionally disables access tracking
 * so status checks do not mutate retention/access metadata.
 */
export async function probeSearchIndex(projectId: string): Promise<string> {
  const result = await searchObservationsDetailed({
    query: 'semantic memory retrieval status',
    projectId,
    reader: { projectId },
    limit: 1,
    status: 'all',
    trackAccess: false,
  });
  return result.diagnostics.mode;
}

/**
 * Attempt to backfill missing vector embeddings.
 * Re-generates embeddings for observations in vectorMissingIds.
 * Returns the number successfully backfilled.
 *
 * Safe to call concurrently — only one backfill runs at a time.
 */
export async function backfillVectorEmbeddings(options: {
  projectId?: string;
  limit?: number;
} = {}): Promise<{
  attempted: number;
  succeeded: number;
  failed: number;
  lastError?: string;
}> {
  if (vectorBackfillRunning) {
    return { attempted: 0, succeeded: 0, failed: 0 };
  }
  vectorBackfillRunning = true;

  const ids: number[] = [];
  const limit = Number.isFinite(options.limit) ? Math.max(1, Math.floor(options.limit!)) : Infinity;
  for (const id of vectorMissingIds) {
    if (options.projectId && vectorMissingProjectIds.get(id) !== options.projectId) continue;
    ids.push(id);
    if (ids.length >= limit) break;
  }
  const observationById = corpusLoaded ? new Map(observations.map(o => [o.id, o])) : undefined;
  let succeeded = 0;
  let failed = 0;
  let lastFailure: string | undefined;
  const recordFailure = (message: string): void => {
    // A single batch may have several symptoms after one root cause. Preserve
    // the first one so an informative provider/index error is not overwritten
    // by later missing-result fallout.
    if (!lastFailure) lastFailure = message;
  };

  const store = loadedObservationStore;
  async function processPage(ids: number[]) {
    const candidates: Array<{ id: number; observation: Observation; text: string; revision?: VectorRevision }> = [];
    for (const id of ids) {
      const observation = observationById ? observationById.get(id) : await store?.getById(id);
      if (observation && options.projectId && observation.projectId !== options.projectId) continue;
      if (!observation) {
        clearVectorMissing(id);
        continue;
      }
      candidates.push({
        id,
        observation,
        revision: store?.vectorRevision?.(observation),
        text: [observation.title, observation.narrative, ...observation.facts].join(' '),
      });
    }

    if (!candidates.length) return;

    let embeddings: number[][] | null = null;
    try {
      const provider = await getEmbeddingProvider();
      if (!provider) {
        if (isEmbeddingExplicitlyDisabled()) {
          for (const candidate of candidates) clearVectorMissing(candidate.id);
        } else {
          recordFailure('embedding provider unavailable');
          failed += candidates.length;
        }
      } else {
        // API providers batch and cache this efficiently; local providers can use
        // their native batch path. Index writes stay sequential because Orama is
        // process-local mutable state.
        embeddings = await provider.embedBatch(candidates.map((candidate) => candidate.text));
      }
    } catch (error) {
      recordFailure(vectorBackfillError(error));
      failed += candidates.length;
    }

    if (embeddings) {
      // Keep Orama writes sequential, but let the persistent queue coalesce
      // records before waiting for the batch to commit.
      const writes: Promise<void>[] = [];
      for (let index = 0; index < candidates.length; index++) {
        const { id, observation: obs, revision } = candidates[index];
        const embedding = embeddings[index];
        if (!embedding || embedding.length === 0) {
          recordFailure('embedding provider returned no vector');
          failed++;
          continue;
        }
        try {
          if (!isVectorCompatibleWithCurrentIndex(embedding)) {
            await upgradeVectorSchemaAfterFirstEmbedding(embedding);
          }
          if (!isVectorCompatibleWithCurrentIndex(embedding)) {
            const vectorDimensions = getVectorDimensions();
            console.error(
              `[memorix] Backfill embedding mismatch for obs-${id}: provider returned ${embedding.length}d, index expects ${vectorDimensions ?? 'unknown'}d (kept in queue)`,
            );
            recordFailure(`dimension mismatch: provider returned ${embedding.length}d, index expects ${vectorDimensions ?? 'unknown'}d`);
            failed++;
            continue;
          }
          if (store !== loadedObservationStore || (revision && !revision.isCurrent())) {
            failed++;
            continue;
          }
          const oramaId = makeOramaObservationId(obs.projectId, obs.id);
          try {
            const { removeObservation: removeObs } = await import('../store/orama-store.js');
            await removeObs(oramaId);
          } catch { /* may not exist */ }
          const doc: MemorixDocument = {
            id: oramaId,
            observationId: obs.id,
            entityName: obs.entityName,
            type: obs.type,
            title: obs.title,
            narrative: obs.narrative,
            facts: obs.facts.join('\n'),
            filesModified: obs.filesModified.join('\n'),
            concepts: obs.concepts.map(c => c.replace(/-/g, ' ')).join(', '),
            attachments: formatAttachmentProvenance(obs.attachments),
            tokens: obs.tokens,
            createdAt: obs.createdAt,
            projectId: obs.projectId,
            accessCount: 0,
            lastAccessedAt: '',
            status: obs.status ?? 'active',
            source: obs.source ?? 'agent',
            sourceDetail: obs.sourceDetail ?? '',
            valueCategory: obs.valueCategory ?? '',
            admissionState: obs.admissionState ?? '',
            admissionReason: obs.admissionReason ?? '',
            visibility: obs.visibility ?? 'project',
            createdByAgentId: obs.createdByAgentId ?? '',
            sharedWithAgentIds: JSON.stringify(obs.sharedWithAgentIds ?? []),
            validFrom: obs.validFrom ?? obs.createdAt,
            validUntil: obs.validUntil ?? '',
            supersededBy: obs.supersededBy ?? 0,
            embedding,
          };
          await insertObservation(doc);
          const write = projectDir ? queueSemanticVector(projectDir, {
            observationId: id,
            projectId: obs.projectId,
            status: doc.status,
            visibility: doc.visibility,
            vector: embedding,
            revision,
          }, { requirePersistence: true }) : Promise.resolve();
          writes.push(write.then(() => {
            if (store !== loadedObservationStore || (revision && !revision.isCurrent())) {
              failed++;
              return;
            }
            clearVectorMissing(id);
            succeeded++;
          }, (error) => {
            recordFailure(vectorBackfillError(error));
            failed++;
          }));
        } catch (error) {
          recordFailure(vectorBackfillError(error));
          failed++;
        }
      }
      await Promise.all(writes);
    }
  }
  try {
    for (let start = 0; start < ids.length; start += 128) {
      if (store !== loadedObservationStore) break;
      await processPage(ids.slice(start, start + 128));
    }
  } finally {
    vectorBackfillRunning = false;
    lastVectorBackfill = {
      attempted: ids.length,
      succeeded,
      failed,
      ...(lastFailure ? { lastError: lastFailure } : {}),
      finishedAt: new Date().toISOString(),
    };
  }

  return {
    attempted: ids.length,
    succeeded,
    failed,
    ...(lastFailure ? { lastError: lastFailure } : {}),
  };
}
