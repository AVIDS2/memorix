/**
 * Orama Store
 *
 * Full-text + vector + hybrid search engine backed by Orama.
 * Source: @orama/orama (10.1K stars, <2KB, pure JS, zero deps)
 *
 * Schema designed to index Observations with all searchable fields.
 * SQLite remains the durable source of truth; this index is rebuilt as needed.
 */

import { components, create, insert, insertMultiple, search, remove, update, count, getByID, type AnyOrama } from '@orama/orama';
import type { MemorixDocument, SearchOptions, IndexEntry, KnowledgeLayer, Observation, ObservationReader } from '../types.js';
import { OBSERVATION_ICONS, type ObservationType } from '../types.js';
import { resolveKnowledgeLayer } from '../skills/mini-skills.js';
import { canReadObservation } from '../memory/visibility.js';
import {
  getEmbeddingProvider,
  UnsupportedEmbeddingModalityError,
  type EmbeddingInput,
  type EmbeddingOptions,
  type EmbeddingProvider,
  type EmbeddingRuntimeHealth,
} from '../embedding/provider.js';
import * as embeddingRuntime from '../embedding/provider.js';
import { calculateProjectAffinity, extractProjectKeywords, type AffinityContext, type MemoryContent } from './project-affinity.js';
import { detectQueryIntent, applyIntentBoost } from '../search/intent-detector.js';
import { maybeExpandSearchQuery } from '../search/query-expansion.js';
import {
  DEFAULT_RERANK_CANDIDATE_LIMIT,
  MIN_RERANK_CANDIDATES,
  parseRerankTimeoutMs,
  shouldAttemptHttpRerank,
  shouldAttemptLlmRerank,
} from '../rerank/policy.js';
import { withTimeout, withTimeoutSignal } from '../timeout.js';
import { getObservationStore } from './obs-store.js';
import { getResolvedConfig } from '../config/resolved-config.js';
import { isCjkHeavyQuery } from '../config/retrieval-strategy.js';
import { containsIdentifier, singleIdentifier } from '../search/technical-identifier.js';
import { comparisonOperands, labelMatchReasons, promoteComplementaryNeighbors, promoteOverlappingNeighbors, queryOverlapTokens } from '../search/match-reasons.js';
import { createSemanticDerivedView } from '../search/semantic-view.js';
import {
  EXPLICIT_CANDIDATE_RECOVERY_LIMIT,
  recoverMissingCandidateVectors,
} from '../search/candidate-vector-recovery.js';
import { createRetrievalPlan, type RetrievalReceipt } from '../core/retrieval-contracts.js';
import {
  applyAdmissionPreference,
  applySurfacedDemotion,
  applyTemporalRangeFilter,
  applyTokenBudget,
  computeRecencyBoost,
  isValidAtTimestamp,
} from '../core/retrieval-policy.js';
import {
  createSemanticIndexProfile,
  searchSemanticVectors,
  listSemanticVectorKeys,
  isSemanticIndexAvailable,
  semanticIndexEnabled,
  semanticVectorKey,
  type SemanticIndexProfile,
  type SemanticVectorRecord,
} from '../search/semantic-index.js';
import {
  embeddingHealthReceipt,
  sanitizeDerivedViewFailureReason,
  type RetrievalDerivedViews,
  type RetrievalDerivedViewReceipt,
} from '../search/derived-view-receipt.js';
import { DerivedViewRegistry } from '../core/derived-view-registry.js';

let db: AnyOrama | null = null;
let dbInitPromise: Promise<AnyOrama> | null = null;
let dbGeneration = 0;
let embeddingEnabled = false;
let embeddingDimensions: number | null = null;
let indexEmbeddingProvider: EmbeddingProvider | null = null;
let deferredCachedVectorHydration: Promise<void> | null = null;
const observationAccessStats = new Map<number, { accessCount: number; lastAccessedAt: string }>();
const NON_CJK_HYBRID_SIMILARITY = 0.45;
const CJK_CHARACTER = /[\p{Unified_Ideograph}\u3040-\u30ff\uac00-\ud7af]/u;
const CJK_RUN = new RegExp(`${CJK_CHARACTER.source}+`, 'gu');

function hasCjkTokens(query: string): boolean {
  return CJK_CHARACTER.test(query.normalize('NFKC'));
}

/** CJK tokenization already emits character and bigram tokens. Fuzzy matching
 * those expanded tokens grows superlinearly on large Orama indexes. */
export function resolveSearchFuzzyTolerance(query: string, quality: 'fast' | 'balanced' | 'thorough'): number | undefined {
  if (quality === 'fast') return undefined;
  // Numeric identifiers are exact lookup terms: fuzzy traversal can turn
  // round27 into round20 (or one issue/version number into another).
  if (/[\p{L}_-]*\d[\p{L}\p{N}_-]*/u.test(query)) return undefined;
  // Orama applies one tolerance to every token. Even a single CJK character
  // can match unrelated short tokens in a mostly Latin query.
  if (hasCjkTokens(query)) return undefined;
  return query.length > 6 ? 2 : 1;
}

function numericIdentifierTerms(query: string): string[] {
  // Delimit both sides of an identifier, including 比较site22缓存与site23配置.
  const segmented = query.normalize('NFKC').toLowerCase().replace(CJK_RUN, ' ');
  const tokens = segmented.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const identifiers = tokens.filter((token) => /\p{L}/u.test(token) && /\d/u.test(token));
  for (let index = 0; index + 1 < tokens.length; index += 1) {
    // Only known labels make a split identifier. "in 3 steps" and
    // "worker 1.2.3" must not require literal tokens in3 and worker1.
    if (/^(?:round|issue|pr|ticket|ts|http|v|rfc)$/u.test(tokens[index]) && /^\d+$/u.test(tokens[index + 1])) {
      identifiers.push(`${tokens[index]}${tokens[index + 1]}`);
    }
  }
  return [...new Set(identifiers)];
}

function documentMatchesNumericIdentifiers(doc: MemorixDocument, identifiers: string[]): boolean {
  if (identifiers.length === 0) return true;
  const text = [doc.topicKey, doc.title, doc.entityName, doc.narrative, doc.facts, doc.concepts, doc.filesModified, doc.attachments]
    .filter(Boolean)
    .join(' ')
    .normalize('NFKC')
    .toLowerCase()
    .replace(CJK_RUN, ' ');
  const tokens = text.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const available = new Set(tokens);
  for (let index = 0; index + 1 < tokens.length; index += 1) {
    if (/^[\p{Script=Latin}_]+$/u.test(tokens[index]) && /^\d+$/u.test(tokens[index + 1])) {
      available.add(`${tokens[index]}${tokens[index + 1]}`);
    }
  }
  return identifiers.every((identifier) => available.has(identifier));
}
const lastSearchModeByProject = new Map<string, string>();
export interface SearchDiagnostics extends RetrievalReceipt {
  rawCandidateCount: number;
}
const lastSearchDiagnosticsByProject = new Map<string, SearchDiagnostics>();
const searchDerivedViewRegistry = new DerivedViewRegistry<RetrievalDerivedViewReceipt>();
export interface SearchExecution {
  entries: IndexEntry[];
  diagnostics: SearchDiagnostics;
  derivedViews: RetrievalDerivedViews;
  recordAccess?: (selected: IndexEntry[]) => void;
}
const SEARCH_MODE_DEFAULT_KEY = '__global__';
const MAX_SEARCH_MODE_KEYS = 4096;

function rememberSearchMode(key: string, value: string): void {
  if (!lastSearchModeByProject.has(key) && lastSearchModeByProject.size >= MAX_SEARCH_MODE_KEYS) {
    const oldest = lastSearchModeByProject.keys().next().value;
    if (oldest !== undefined) lastSearchModeByProject.delete(oldest);
  }
  lastSearchModeByProject.delete(key);
  lastSearchModeByProject.set(key, value);
}
export function getLastSearchMode(projectId?: string): string {
  return lastSearchModeByProject.get(projectId ?? SEARCH_MODE_DEFAULT_KEY) ?? 'fulltext';
}

export function getLastSearchDiagnostics(projectId?: string): SearchDiagnostics | undefined {
  const diagnostics = lastSearchDiagnosticsByProject.get(projectId ?? SEARCH_MODE_DEFAULT_KEY);
  return diagnostics ? { ...diagnostics } : undefined;
}

/**
 * Return bounded health metadata for the derived views used by retrieval.
 * This is intentionally synchronous and network-free; provider initialization
 * remains owned by the request that actually needs semantic search.
 */
export function getSearchDerivedViews(): RetrievalDerivedViews {
  return searchDerivedViewRegistry.snapshot() as RetrievalDerivedViews;
}

searchDerivedViewRegistry.register('fts', readFtsDerivedViewReceipt);
searchDerivedViewRegistry.register('orama', readOramaDerivedViewReceipt);
searchDerivedViewRegistry.register('embedding', readEmbeddingDerivedViewReceipt);

function readFtsDerivedViewReceipt(): RetrievalDerivedViewReceipt {
  const store = getOptionalObservationStore();
  if (store) {
    try {
      const generation = store.getGeneration();
      if (store.hasLexicalIndex?.()) {
        return { generation, freshness: 'current', rebuildStatus: 'idle' };
      } else {
        return {
          generation,
          freshness: 'unknown',
          rebuildStatus: 'unavailable',
          failureReason: sanitizeDerivedViewFailureReason(
            store.getBackendReason?.() ?? 'persistent lexical index unavailable',
          ),
        };
      }
    } catch (error) {
      return {
        freshness: 'unknown',
        rebuildStatus: 'failed',
        failureReason: sanitizeDerivedViewFailureReason(error instanceof Error ? error.message : String(error)),
      };
    }
  }
  return {
    freshness: 'unknown',
    rebuildStatus: 'unavailable',
    failureReason: 'observation store is not initialized',
  };
}

function readOramaDerivedViewReceipt(): RetrievalDerivedViewReceipt {
  return db
    ? { generation: dbGeneration, freshness: 'current', rebuildStatus: 'idle' }
    : {
      generation: dbGeneration,
      freshness: 'unknown',
      rebuildStatus: 'unavailable',
      failureReason: 'Orama index is not initialized',
    };
}

function readEmbeddingDerivedViewReceipt(): RetrievalDerivedViewReceipt {
  let embeddingHealth: EmbeddingRuntimeHealth | undefined;
  try {
    embeddingHealth = (embeddingRuntime as unknown as {
      getEmbeddingRuntimeHealth?: () => EmbeddingRuntimeHealth;
    }).getEmbeddingRuntimeHealth?.();
  } catch {
    // Legacy provider mocks/adapters may not expose health metadata.
  }
  return embeddingHealthReceipt(embeddingHealth, embeddingEnabled);
}

function rememberSearchDiagnostics(key: string, value: SearchDiagnostics): void {
  if (!lastSearchDiagnosticsByProject.has(key) && lastSearchDiagnosticsByProject.size >= MAX_SEARCH_MODE_KEYS) {
    const oldest = lastSearchDiagnosticsByProject.keys().next().value;
    if (oldest !== undefined) lastSearchDiagnosticsByProject.delete(oldest);
  }
  lastSearchDiagnosticsByProject.delete(key);
  lastSearchDiagnosticsByProject.set(key, value);
}

function getOptionalObservationStore(): ReturnType<typeof getObservationStore> | null {
  try {
    return getObservationStore();
  } catch {
    return null;
  }
}

/**
 * Keep Orama's default Latin tokenizer and add bounded character n-grams for
 * scripts that do not use whitespace word boundaries. The same tokenizer is
 * used for indexing and querying, so exact CJK titles and short substrings
 * share stable tokens without changing existing English ranking behavior.
 */
export function createSearchTokenizer() {
  const defaultTokenizer = components.tokenizer.createTokenizer({ language: 'english' });

  return {
    language: defaultTokenizer.language,
    normalizationCache: defaultTokenizer.normalizationCache,
    tokenize(raw: string, language?: string, prop?: string, withCache = true): string[] {
      const defaultTokens = defaultTokenizer.tokenize(raw, language, prop, withCache);
      const topicKeyWords = prop === 'topicKey'
        ? raw.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []
        : [];
      const topicKeyTokens = [...topicKeyWords];
      for (let index = 0; index + 1 < topicKeyWords.length; index += 1) {
        if (/^[\p{L}_]+$/u.test(topicKeyWords[index]) && /^\d+$/u.test(topicKeyWords[index + 1])) {
          topicKeyTokens.push(`${topicKeyWords[index]}${topicKeyWords[index + 1]}`);
        }
      }
      const cjkTokens: string[] = [];
      const normalized = raw.normalize('NFKC').toLowerCase();

      for (const match of normalized.matchAll(CJK_RUN)) {
        const characters = Array.from(match[0]);
        cjkTokens.push(...characters);
        for (let index = 0; index + 1 < characters.length; index++) {
          cjkTokens.push(`${characters[index]}${characters[index + 1]}`);
        }
      }

      return [...new Set([...defaultTokens, ...topicKeyTokens, ...cjkTokens])];
    },
  };
}

async function shouldUsePersistentSearch(
  projectIds: string[] | null,
  projectId?: string,
): Promise<boolean> {
  const store = getOptionalObservationStore();
  if (!store?.hasLexicalIndex?.()) return false;
  // A small project shares the same empty Orama index as its larger neighbours.
  const { usesLazyObservationIndex } = await import('../memory/observations.js');
  if (usesLazyObservationIndex(store)) return true;
  const rawThreshold = Number.parseInt(process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD ?? '', 10);
  const threshold = Number.isSafeInteger(rawThreshold) && rawThreshold > 0 ? rawThreshold : 10_000;
  const ids = projectIds ?? (projectId ? [projectId] : null);
  if (ids) {
    const count = (await Promise.all(ids.map((id) => store.countByProject(id)))).reduce((sum, value) => sum + value, 0);
    return count >= threshold;
  }
  return (await store.countAll?.() ?? 0) >= threshold;
}
// Hard filter: titles starting with these are command execution logs, not knowledge.
// They are excluded from results entirely (not just demoted) unless the query is command-like.
const COMMAND_LOG_TITLE = /^(Ran:|Command:|Executed:)\s/i;
// Soft demotion: titles containing shell-specific patterns get a score penalty.
const COMMAND_STYLE_TITLE = /(\bfindstr\b|\bSelect-String\b|\bGet-Content\b|\bnpx\s+vitest\b|\bnpx\s+tsc\b|\b2>&1\b)/i;
const COMMAND_LIKE_QUERY = /\b(git|npm|npx|pnpm|yarn|node|bash|powershell|curl|memorix)\b/i;
// Stricter pattern: query IS a command (tool word at start, e.g. "git status", "npm install").
// Does NOT match natural language like "why is memorix search slow".
const COMMAND_INTENT_QUERY = /^\s*(git|npm|npx|pnpm|yarn|node|bash|powershell|curl|memorix)\s/i;
// Natural language markers — if ANY of these appear in the query, it is NOT a pure command.
// Covers: question words, problem descriptors, reasoning words.
const NATURAL_LANGUAGE_MARKERS = /\b(why|how|what|where|when|does|did|is|are|was|will|can|should|would|slow|fast|fail|error|bug|broken|issue|problem|wrong|crash|fix|work|performance|cause|reason|explain|understand)\b/i;

/**
 * Build a globally unique Orama document ID for an observation.
 * observationId is only unique within a project, so projectId must be included.
 */
export function makeOramaObservationId(projectId: string, observationId: number): string {
  return `obs-${encodeURIComponent(projectId)}-${observationId}`;
}

function makeEntryKey(projectId: string | undefined, observationId: number): string {
  return `${projectId ?? ''}::${observationId}`;
}

function rememberObservationDoc(doc: MemorixDocument): MemorixDocument {
  const publicDoc = { ...doc };
  delete publicDoc.embedding;
  return publicDoc;
}

function observationToSearchDocument(observation: Observation): MemorixDocument {
  return {
    id: makeOramaObservationId(observation.projectId, observation.id),
    observationId: observation.id,
    entityName: observation.entityName,
    type: observation.type,
    title: observation.title,
    narrative: observation.narrative,
    topicKey: observation.topicKey ?? '',
    facts: observation.facts.join(' '),
    filesModified: observation.filesModified.join(' '),
    concepts: observation.concepts.join(', '),
    attachments: (observation.attachments ?? []).map((attachment) => [
      attachment.name,
      attachment.modality,
      attachment.mimeType,
      attachment.url,
    ].filter(Boolean).join(' ')).join('\n'),
    tokens: observation.tokens,
    createdAt: observation.createdAt,
    projectId: observation.projectId,
    accessCount: 0,
    lastAccessedAt: '',
    status: observation.status ?? 'active',
    source: observation.source ?? 'agent',
    sourceDetail: observation.sourceDetail ?? '',
    valueCategory: observation.valueCategory ?? '',
    admissionState: observation.admissionState ?? '',
    admissionReason: observation.admissionReason ?? '',
    visibility: observation.visibility ?? 'project',
    createdByAgentId: observation.createdByAgentId ?? '',
    sharedWithAgentIds: JSON.stringify(observation.sharedWithAgentIds ?? []),
    documentType: 'observation',
    knowledgeLayer: resolveKnowledgeLayer('observation', observation.sourceDetail, observation.source),
    validFrom: observation.validFrom ?? observation.createdAt ?? '',
    validUntil: observation.validUntil ?? '',
    supersededBy: observation.supersededBy ?? 0,
  };
}

type SearchHitLike = {
  retrievalSources?: IndexEntry['retrievalSources'];
  id: string;
  score: number;
  document: MemorixDocument;
};

type SearchResultLike = {
  count: number;
  hits: SearchHitLike[];
};

/**
 * Use the durable SQLite FTS5 index for lexical-only queries. Returning a
 * search-result-shaped value lets the existing visibility, intent, provenance,
 * token-budget, and access-tracking pipeline remain shared with Orama.
 */
async function searchPersistentLexically(
  options: SearchOptions,
  projectIds: string[] | null,
  limit: number,
): Promise<SearchResultLike | null> {
  try {
    const store = getObservationStore();
    if (!store.hasLexicalIndex?.() || !store.searchLexical) return null;
    const want = Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 20));
    const statusFilter = options.status ?? 'active';
    const explicitAsOfMs = options.asOf ? Date.parse(options.asOf) : Number.NaN;
    const hasExplicitAsOf = Number.isFinite(explicitAsOfMs);
    const enforceBiTemporal = hasExplicitAsOf || (statusFilter !== 'all' && options.includeExpired !== true);
    const effectiveAsOfMs = hasExplicitAsOf ? explicitAsOfMs : Date.now();
    const allowedProjectIds = projectIds ?? undefined;

    let window = want;
    for (;;) {
      const rows = await store.searchLexical({
        ...(options.unboundRead ? { prefix: true } : {}),
        query: options.query ?? '',
        projectId: projectIds ?? options.projectId,
        status: options.status === 'all' ? 'all' : (options.status ?? 'active'),
        type: options.type,
        source: options.source,
        limit: window,
      });
      // FTS applies LIMIT before visibility/validity/time filters, so rejected
      // rows must not crowd out deliverable matches inside the candidate window.
      // Re-apply the downstream hard filters here and widen the window on demand.
      const kept = applyTemporalRangeFilter(
        rows.map((hit) => ({ hit, rawTime: hit.observation.createdAt })),
        options.since,
        options.until,
      )
        .filter(({ hit }) => {
          const { observation } = hit;
          if (projectIds && !projectIds.includes(observation.projectId)) return false;
          if (statusFilter !== 'all' && (observation.status ?? 'active') !== statusFilter) return false;
          if (options.type ? observation.type !== options.type : observation.type === 'probe') return false;
          if (options.source && (observation.source ?? 'agent') !== options.source) return false;
          if (!canReadObservation(observation, options.reader, allowedProjectIds)) return false;
          if (enforceBiTemporal && !isValidAtTimestamp(observation, effectiveAsOfMs)) return false;
          return true;
        })
        .map(({ hit }) => hit);
      if (kept.length >= want || rows.length < window || window >= 10_000) {
        const hits = kept.slice(0, want).map((hit) => ({
          id: makeOramaObservationId(hit.observation.projectId, hit.observation.id),
          score: hit.score,
          document: observationToSearchDocument(hit.observation),
        }));
        return { count: hits.length, hits };
      }
      window = Math.min(10_000, window * 4);
    }
  } catch {
    // The derived FTS path is optional. A provider/runtime-specific failure
    // must fall back to the established Orama search path.
    return null;
  }
}

/** Recover literal titles from canonical storage before candidate truncation. */
async function searchExactTitles(
  options: SearchOptions,
  projectIds: string[] | null,
  limit: number,
): Promise<SearchHitLike[]> {
  const store = getOptionalObservationStore();
  if (!store?.findExactTitle || !options.query || options.automaticRecall) return [];
  const wanted = Math.max(1, Math.min(limit, 10_000));
  const pageSize = Math.min(10_000, Math.max(wanted, 40));
  const status = options.status ?? 'active';
  const explicitAsOf = options.asOf ? Date.parse(options.asOf) : Number.NaN;
  const enforceValidity = Number.isFinite(explicitAsOf) || (status !== 'all' && options.includeExpired !== true);
  const asOf = Number.isFinite(explicitAsOf) ? explicitAsOf : Date.now();
  const matches: SearchHitLike[] = [];
  try {
    for (let offset = 0; offset < 10_000 && matches.length < wanted; offset += pageSize) {
      const rows = await store.findExactTitle({
        query: options.query, projectId: projectIds ?? undefined, status,
        type: options.type, source: options.source, limit: pageSize, offset,
      });
      for (const observation of rows) {
        if (projectIds && !projectIds.includes(observation.projectId)) continue;
        if (!canReadObservation(observation, options.reader, projectIds ?? undefined)) continue;
        if (status !== 'all' && (observation.status ?? 'active') !== status) continue;
        if (options.type ? observation.type !== options.type : observation.type === 'probe') continue;
        if (options.source && (observation.source ?? 'agent') !== options.source) continue;
        const document = observationToSearchDocument(observation);
        if (enforceValidity && !isValidAtTimestamp(document, asOf)) continue;
        const inRange = applyTemporalRangeFilter([{ rawTime: observation.createdAt }], options.since, options.until);
        if (!inRange.length) continue;
        matches.push({ id: document.id, score: 0, document });
        if (matches.length >= wanted) break;
      }
      if (rows.length < pageSize) break;
    }
  } catch {
    // Exact lookup is optional; retain the established search path on failure.
    return [];
  }
  return matches;
}

function observationInTemporalRange(observation: Observation, sinceMs: number, untilMs: number): boolean {
  const createdAtMs = Date.parse(observation.createdAt);
  if (!Number.isFinite(createdAtMs)) return true;
  if (Number.isFinite(sinceMs) && createdAtMs < sinceMs) return false;
  if (Number.isFinite(untilMs) && createdAtMs > untilMs) return false;
  return true;
}

/**
 * Browse durable observations when a persistent-mode request carries no search
 * term. The in-memory Orama index is intentionally empty in large-corpus/lazy
 * mode, so an empty-term Orama query would otherwise return no memories.
 */
async function searchPersistentBrowse(
  options: SearchOptions,
  projectIds: string[] | null,
  requestLimit: number,
): Promise<SearchResultLike | null> {
  try {
    const store = getOptionalObservationStore();
    if (!store?.listRecent) return null;

    const want = Math.max(1, Math.floor(Number.isFinite(requestLimit) ? requestLimit : 20));
    const statusFilter = options.status ?? 'active';
    const explicitAsOfMs = options.asOf ? Date.parse(options.asOf) : Number.NaN;
    const hasExplicitAsOf = Number.isFinite(explicitAsOfMs);
    const enforceBiTemporal = hasExplicitAsOf || (statusFilter !== 'all' && options.includeExpired !== true);
    const effectiveAsOfMs = hasExplicitAsOf ? explicitAsOfMs : Date.now();
    const sinceMs = options.since ? new Date(options.since).getTime() : Number.NaN;
    const untilMs = options.until ? new Date(options.until).getTime() : Number.NaN;
    const allowedProjectIds = projectIds ?? undefined;

    let window = want;
    for (;;) {
      const rows = await store.listRecent({
        projectId: projectIds ?? options.projectId,
        status: options.status,
        type: options.type,
        source: options.source,
        excludeProbe: !options.type,
        limit: window,
      });
      // Re-apply visibility, range, and validity inside the window so rejected
      // rows cannot crowd out deliverable observations before the downstream
      // pipeline sees them.
      const kept = rows.filter((observation) => {
        if (projectIds && !projectIds.includes(observation.projectId)) return false;
        if (statusFilter !== 'all' && (observation.status ?? 'active') !== statusFilter) return false;
        if (options.type ? observation.type !== options.type : observation.type === 'probe') return false;
        if (options.source && (observation.source ?? 'agent') !== options.source) return false;
        if (!canReadObservation(observation, options.reader, allowedProjectIds)) return false;
        if (!observationInTemporalRange(observation, sinceMs, untilMs)) return false;
        if (enforceBiTemporal && !isValidAtTimestamp(observation, effectiveAsOfMs)) return false;
        return true;
      });
      if (kept.length >= want || rows.length < window || window >= 100_000) {
        const hits = kept.slice(0, want).map((observation) => ({
          id: makeOramaObservationId(observation.projectId, observation.id),
          score: 1,
          document: observationToSearchDocument(observation),
        }));
        return { count: hits.length, hits };
      }
      window = Math.min(100_000, window * 4);
    }
  } catch {
    return null;
  }
}

/**
 * Fuse the persistent lexical candidate list with the local LanceDB semantic
 * candidate list. The vector index is a derived accelerator; authoritative
 * observation rows still come from SQLite before visibility is applied.
 */
async function searchLanceInVectorOrder(
  options: SearchOptions,
  projectIds: string[] | null,
  limit: number,
  queryVector: number[],
  provider: EmbeddingProvider,
): Promise<SearchResultLike | null> {
  try {
    const { getObservationDataDir } = await import('../memory/observations.js');
    const dataDir = getObservationDataDir();
    if (!dataDir) return null;
    const vectorHits = await searchSemanticVectors({
      dataDir,
      profile: createSemanticIndexProfile(provider),
      vector: queryVector,
      projectId: projectIds ?? options.projectId,
      status: 'all',
      limit: Math.min(10_000, Math.max(limit, 1) * 4),
    });
    if (!vectorHits || vectorHits.length === 0) return null;

    const store = getObservationStore();
    const hits: SearchHitLike[] = [];
    const seen = new Set<string>();
    for (const hit of vectorHits) {
      if (projectIds ? !projectIds.includes(hit.projectId) : options.projectId && hit.projectId !== options.projectId) continue;
      const key = semanticVectorKey(hit.projectId, hit.observationId);
      if (seen.has(key)) continue;
      seen.add(key);
      const observation = await store.getById(hit.observationId);
      if (!observation || observation.projectId !== hit.projectId) continue;
      if (projectIds && !projectIds.includes(observation.projectId)) continue;
      if (options.status !== 'all' && (observation.status ?? 'active') !== (options.status ?? 'active')) continue;
      if (options.type && observation.type !== options.type) continue;
      if (options.source && observation.source !== options.source) continue;
      const document = observationToSearchDocument(observation);
      hits.push({
        id: document.id,
        score: 1 / (1 + hits.length),
        document,
      });
      if (hits.length >= limit) break;
    }
    if (hits.length === 0) return null;
    return { count: hits.length, hits };
  } catch {
    return null;
  }
}

async function searchPersistentSemantically(
  options: SearchOptions,
  projectIds: string[] | null,
  limit: number,
  queryVector: number[],
  provider: EmbeddingProvider,
): Promise<SearchResultLike | null> {
  try {
    const { getObservationDataDir } = await import('../memory/observations.js');
    const dataDir = getObservationDataDir();
    if (!dataDir) return null;

    const profile = createSemanticIndexProfile(provider);
    const vectorRows = await searchSemanticVectors({
      dataDir,
      profile,
      vector: queryVector,
      projectId: projectIds ?? options.projectId,
      status: 'all',
      limit: Math.min(10_000, limit * (options.reader ? 8 : 2)),
    });
    if (vectorRows === null) return null;

    // A newly created persistent index can be empty while Orama already
    // has vectors. Keep the SQLite lexical votes and hydrate both sources
    // from the canonical store before applying the usual visibility policy.
    if (vectorRows.length === 0 && db && count(db) > 0) {
      const local = await search(db, {
        mode: 'vector',
        vector: { value: queryVector, property: 'embedding' },
        similarity: NON_CJK_HYBRID_SIMILARITY,
        limit,
        ...(projectIds?.length === 1 ? { where: { projectId: projectIds[0] } } : {}),
      });
      for (const hit of local.hits) {
        const doc = hit.document as unknown as MemorixDocument;
        if (doc.documentType === 'mini-skill') continue;
        vectorRows.push({ projectId: doc.projectId, observationId: doc.observationId, distance: 1 - hit.score });
      }
    }

    // Each observation contributes one vote at its first neighbor position.
    // Remove duplicates before hydration so later ranks stay contiguous.
    const seen = new Set<string>();
    const vectorHits = vectorRows.filter(hit => {
      const key = makeEntryKey(hit.projectId, hit.observationId);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    const lexical = await searchPersistentLexically(options, projectIds, limit);
    const store = getObservationStore();
    const documents = new Map<string, MemorixDocument>();
    const vectorDocumentKeys = new Map<string, string>();
    const addObservation = (observation: Observation): void => {
      const document = observationToSearchDocument(observation);
      documents.set(makeEntryKey(document.projectId, document.observationId), document);
    };

    for (const hit of lexical?.hits ?? []) {
      documents.set(makeEntryKey(hit.document.projectId, hit.document.observationId), hit.document);
    }

    const vectorObservations = await Promise.all(vectorHits.map(async (hit) => {
      if (projectIds ? !projectIds.includes(hit.projectId) : options.projectId && hit.projectId !== options.projectId) return null;
      const observation = await store.getById(hit.observationId);
      if (!observation || observation.projectId !== hit.projectId) return null;
      if (projectIds && !projectIds.includes(observation.projectId)) return null;
      if (options.status !== 'all' && (observation.status ?? 'active') !== (options.status ?? 'active')) return null;
      if (options.type && observation.type !== options.type) return null;
      if (options.source && observation.source !== options.source) return null;
      addObservation(observation);
      vectorDocumentKeys.set(semanticVectorKey(hit.projectId, hit.observationId), makeEntryKey(observation.projectId, observation.id));
      return observation;
    }));

    // Reciprocal Rank Fusion keeps lexical identifier matches and semantic
    // paraphrases comparable without pretending their raw score scales match.
    const RRF_K = 60;
    const scores = new Map<string, number>();
    for (const [index, hit] of (lexical?.hits ?? []).entries()) {
      const key = makeEntryKey(hit.document.projectId, hit.document.observationId);
      scores.set(key, (scores.get(key) ?? 0) + 0.6 / (RRF_K + index + 1));
    }
    // Snapshot the lexical votes before the vector pass adds new keys.
    const lexicalKeys = new Set(scores.keys());
    for (const [index, hit] of vectorHits.entries()) {
      const key = vectorDocumentKeys.get(semanticVectorKey(hit.projectId, hit.observationId));
      if (!key) continue;
      if (!documents.has(key)) continue;
      scores.set(key, (scores.get(key) ?? 0) + 0.4 / (RRF_K + index + 1));
    }

    const hits = [...scores.entries()]
      .sort((left, right) => right[1] - left[1])
      .slice(0, limit)
      .map(([key, score]): SearchHitLike => {
        const document = documents.get(key)!;
        const retrievalSources: NonNullable<IndexEntry['retrievalSources']> = [];
        if (lexicalKeys.has(key)) retrievalSources.push('fts');
        if (vectorDocumentKeys.has(semanticVectorKey(document.projectId, document.observationId))) {
          retrievalSources.push('vector');
        }
        return { id: document.id, score, document, retrievalSources };
      });
    // Keep a vector-only result set useful when the FTS tokenizer cannot see
    // the query language (for example a paraphrase or CJK text).
    if (hits.length === 0 && vectorObservations.some(Boolean)) {
      return {
        count: vectorHits.length,
        hits: vectorHits
          .map((hit, index): SearchHitLike | null => {
            const key = vectorDocumentKeys.get(semanticVectorKey(hit.projectId, hit.observationId));
            const document = key ? documents.get(key) : undefined;
            return document ? { id: document.id, score: 0.4 / (RRF_K + index + 1), document, retrievalSources: ['vector'] } : null;
          })
          .filter((hit): hit is SearchHitLike => hit !== null)
          .slice(0, limit),
      };
    }
    if (hits.length === 0) return null;
    return { count: hits.length, hits };
  } catch {
    // LanceDB is a derived optional accelerator. If it is unavailable or its
    // table is mid-rebuild, the caller retains the Orama fallback.
    return null;
  }
}

/**
 * During an explicit local semantic search, fill only a few missing vectors
 * from the already-filtered lexical candidate page. Automatic recall never
 * gets a candidate-generation lane, and remote providers never receive record
 * text from this recovery path.
 */
async function recoverExplicitCandidateVectors(
  options: SearchOptions,
  projectIds: string[] | null,
  provider: EmbeddingProvider,
): Promise<void> {
  if (options.automaticRecall || provider.local !== true || !options.query?.trim()) return;
  const store = getOptionalObservationStore();
  if (!store?.hasLexicalIndex?.() || !store.searchLexical) return;

  const statusFilter = options.status ?? 'active';
  const explicitAsOfMs = options.asOf ? Date.parse(options.asOf) : Number.NaN;
  const hasExplicitAsOf = Number.isFinite(explicitAsOfMs);
  const enforceBiTemporal = hasExplicitAsOf || (statusFilter !== 'all' && options.includeExpired !== true);
  const effectiveAsOfMs = hasExplicitAsOf ? explicitAsOfMs : Date.now();
  const allowedProjectIds = projectIds ?? undefined;
  let rows: Awaited<ReturnType<NonNullable<typeof store.searchLexical>>>;
  try {
    rows = await store.searchLexical({
      query: options.query,
      projectId: projectIds ?? options.projectId,
      status: statusFilter,
      type: options.type,
      source: options.source,
      limit: EXPLICIT_CANDIDATE_RECOVERY_LIMIT * 2,
    });
  } catch {
    return;
  }

  const candidates: Array<{ observation: Observation; revision?: ReturnType<NonNullable<typeof store.vectorRevision>> }> = [];
  const seen = new Set<string>();
  for (const hit of rows) {
    const observation = hit.observation;
    const key = semanticVectorKey(observation.projectId, observation.id);
    if (seen.has(key)) continue;
    seen.add(key);
    if (projectIds && !projectIds.includes(observation.projectId)) continue;
    if (statusFilter !== 'all' && (observation.status ?? 'active') !== statusFilter) continue;
    if (options.type ? observation.type !== options.type : observation.type === 'probe') continue;
    if (options.source && (observation.source ?? 'agent') !== options.source) continue;
    if (!canReadObservation(observation, options.reader, allowedProjectIds)) continue;
    if (!applyTemporalRangeFilter([{ rawTime: observation.createdAt }], options.since, options.until).length) continue;
    if (enforceBiTemporal && !isValidAtTimestamp(observation, effectiveAsOfMs)) continue;

    // Re-read canonical state immediately before embedding. If its searchable
    // content or scope changed after FTS selected it, leave it for a later read.
    let current: Observation | undefined;
    try {
      current = await store.getById(observation.id);
    } catch {
      continue;
    }
    if (!current || current.projectId !== observation.projectId ||
        current.title !== observation.title || current.narrative !== observation.narrative ||
        JSON.stringify(current.facts ?? []) !== JSON.stringify(observation.facts ?? [])) continue;
    if (projectIds && !projectIds.includes(current.projectId)) continue;
    if (statusFilter !== 'all' && (current.status ?? 'active') !== statusFilter) continue;
    if (options.type ? current.type !== options.type : current.type === 'probe') continue;
    if (options.source && (current.source ?? 'agent') !== options.source) continue;
    if (!canReadObservation(current, options.reader, allowedProjectIds)) continue;
    if (!applyTemporalRangeFilter([{ rawTime: current.createdAt }], options.since, options.until).length) continue;
    if (enforceBiTemporal && !isValidAtTimestamp(current, effectiveAsOfMs)) continue;

    candidates.push({
      observation: current,
      ...(store.vectorRevision ? { revision: store.vectorRevision(current) } : {}),
    });
    if (candidates.length >= EXPLICIT_CANDIDATE_RECOVERY_LIMIT) break;
  }
  if (candidates.length === 0) return;

  try {
    const { getObservationDataDir } = await import('../memory/observations.js');
    const dataDir = getObservationDataDir();
    if (!dataDir) return;
    await recoverMissingCandidateVectors({ dataDir, provider, candidates, signal: options.signal });
  } catch {
    // Candidate recovery is best-effort. Lexical retrieval remains authoritative.
  }
}

function isCommandLikeQuery(query: string): boolean {
  return COMMAND_LIKE_QUERY.test(query);
}

/**
 * Resolve the effective source label for intent-boost purposes.
 * Phase 1 introduced sourceDetail='git-ingest' as a more precise signal than
 * source='git'. Treat them as equivalent so intent-based source boosts
 * (e.g. what_changed → git: 2.0) apply to both representations.
 * Used in the source-aware retrieval path only — not stored or exported.
 */
function effectiveSource(
  source: 'agent' | 'git' | 'manual',
  sourceDetail?: 'explicit' | 'hook' | 'git-ingest',
): 'agent' | 'git' | 'manual' {
  return sourceDetail === 'git-ingest' ? 'git' : source;
}

/** True when the query IS a command (tool word leads), not just mentioning a tool. */
function isCommandIntentQuery(query: string): boolean {
  if (!COMMAND_INTENT_QUERY.test(query)) return false;
  // If the query contains natural language markers (question words, problem
  // descriptors), it is a human question about a tool, not a CLI invocation.
  if (NATURAL_LANGUAGE_MARKERS.test(query)) return false;
  return true;
}

/** @internal Exported for testing only. */
export { classifyQueryTier as _classifyQueryTier };

/**
 * Query tier classification for performance-aware search.
 * - 'fast':     short/exact/command queries → fulltext only, no embedding, no rerank
 * - 'standard': normal queries → fulltext + embedding, no rerank
 * - 'heavy':    CJK or long ambiguous queries → expansion + embedding + rerank
 */
type QueryTier = 'fast' | 'standard' | 'heavy';

function classifyQueryTier(query: string): QueryTier {
  if (!query || query.trim().length === 0) return 'fast';
  // CJK-heavy queries must be checked FIRST — CJK text has no word-separating
  // spaces, so word-count heuristics would misclassify them as "fast".
  const cjkCount = (query.match(/[\u4e00-\u9fff\u3040-\u309f\u30a0-\u30ff\uac00-\ud7af]/g) || []).length;
  if (cjkCount / query.length > 0.3) return 'heavy';
  // Single-word or very short queries: fast path
  const words = query.trim().split(/\s+/);
  if (words.length <= 1 && query.length <= 20) return 'fast';
  // Command-intent queries: fast path ("git status", "npm install")
  // NOT triggered by natural language mentioning a tool ("why is memorix search slow")
  if (isCommandIntentQuery(query)) return 'fast';
  // Long multi-word queries: heavy path
  if (words.length >= 5) return 'heavy';
  // Everything else: standard
  return 'standard';
}

function isCommandLogEntry(title: string): boolean {
  return COMMAND_LOG_TITLE.test(title);
}

function isCommandStyleEntry(title: string): boolean {
  return COMMAND_STYLE_TITLE.test(title);
}

function isVectorDimensionMismatchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    /declared as a \d+-dimensional vector, but got a \d+-dimensional vector/i.test(error.message) ||
    /dimension mismatch/i.test(error.message)
  );
}

function stripVectorSearchParams(params: Record<string, unknown>): Record<string, unknown> {
  const { mode, vector, similarity, hybridWeights, ...rest } = params;
  return rest;
}

/**
 * Initialize or return the Orama database instance.
 * Schema conditionally includes vector field based on embedding provider.
 * Graceful degradation: no provider → fulltext only, provider → hybrid.
 */
async function initializeDb(
  options: { allowNetworkProbe?: boolean },
  generation: number,
): Promise<AnyOrama> {
  // Check if embedding provider is available.
  const provider = await getEmbeddingProvider({ allowNetworkProbe: options.allowNetworkProbe });
  const nextEmbeddingEnabled = provider !== null;
  const nextEmbeddingDimensions = provider?.dimensions ?? null;

  const baseSchema = {
    id: 'string' as const,
    observationId: 'number' as const,
    entityName: 'string' as const,
    type: 'string' as const,
    title: 'string' as const,
    narrative: 'string' as const,
    topicKey: 'string' as const,
    facts: 'string' as const,
    filesModified: 'string' as const,
    concepts: 'string' as const,
    attachments: 'string' as const,
    tokens: 'number' as const,
    createdAt: 'string' as const,
    projectId: 'string' as const,
    accessCount: 'number' as const,
    lastAccessedAt: 'string' as const,
    status: 'string' as const,
    source: 'string' as const,
    sourceDetail: 'string' as const,
    valueCategory: 'string' as const,
    admissionState: 'string' as const,
    admissionReason: 'string' as const,
    visibility: 'string' as const,
    createdByAgentId: 'string' as const,
    sharedWithAgentIds: 'string' as const,
    documentType: 'string' as const,
    knowledgeLayer: 'string' as const,
    validFrom: 'string' as const,
    validUntil: 'string' as const,
    supersededBy: 'number' as const,
  };

  // Dynamic vector dimensions based on provider (384 for local, 1024+ for API)
  const dims = nextEmbeddingDimensions ?? 384;
  const schema = nextEmbeddingEnabled
    ? { ...baseSchema, embedding: `vector[${dims}]` as const }
    : baseSchema;

  const nextDb = await create({
    schema,
    components: { tokenizer: createSearchTokenizer() },
  });

  // resetDb() may have started a new lifecycle while the provider was loading.
  // Discard this obsolete instance rather than letting it overwrite the new one.
  if (generation !== dbGeneration) {
    return getDb(options);
  }

  indexEmbeddingProvider = provider;
  embeddingEnabled = nextEmbeddingEnabled;
  embeddingDimensions = nextEmbeddingDimensions;
  db = nextDb;

  return nextDb;
}

export async function getDb(options: { allowNetworkProbe?: boolean } = {}): Promise<AnyOrama> {
  if (db) return db;
  if (dbInitPromise) return dbInitPromise;

  const initPromise = initializeDb(options, dbGeneration);
  dbInitPromise = initPromise;

  try {
    return await initPromise;
  } finally {
    if (dbInitPromise === initPromise) {
      dbInitPromise = null;
    }
  }
}

/** Return the number of documents currently held by the in-process derived index. */
export async function countIndexedDocuments(database?: AnyOrama): Promise<number> {
  return count(database ?? await getDb({ allowNetworkProbe: false }));
}

/**
 * Reset the database instance (useful for testing).
 */
export async function resetDb(options: { preserveStats?: boolean } = {}): Promise<void> {
  dbGeneration++;
  db = null;
  dbInitPromise = null;
  embeddingEnabled = false;
  embeddingDimensions = null;
  indexEmbeddingProvider = null;
  deferredCachedVectorHydration = null;
  if (options.preserveStats) return;
  observationAccessStats.clear();
  lastSearchModeByProject.clear();
  lastSearchDiagnosticsByProject.clear();
}

/**
 * Return the in-memory access counters maintained independently of the Orama
 * document store. This survives lazy/persistent search modes where the hit
 * document was not hydrated into Orama.
 */
export function getObservationAccessStats(): ReadonlyMap<number, { accessCount: number; lastAccessedAt: string }> {
  return observationAccessStats;
}

/**
 * Check if embedding/vector search is active.
 */
export function isEmbeddingEnabled(): boolean {
  return embeddingEnabled;
}

/**
 * Current vector dimensions for the active Orama index.
 * Returns null when vector search is disabled for this process.
 */
export function getVectorDimensions(): number | null {
  return embeddingEnabled ? embeddingDimensions : null;
}

/** Current derived semantic-index profile, if an embedding provider is active. */
export function getActiveSemanticIndexProfile(): SemanticIndexProfile | null {
  return indexEmbeddingProvider ? createSemanticIndexProfile(indexEmbeddingProvider) : null;
}

/** Read durable semantic-shadow keys (`projectId:observationId`) without vector payloads. */
export async function getPersistentSemanticVectorIds(dataDir: string): Promise<Set<string> | null> {
  if (!indexEmbeddingProvider) return null;
  return listSemanticVectorKeys(dataDir, createSemanticIndexProfile(indexEmbeddingProvider));
}

/** Queue one derived vector without delaying the durable observation write. */
export async function queueSemanticVector(
  dataDir: string,
  record: Omit<SemanticVectorRecord, 'vector'> & { vector: number[] },
  options: { requirePersistence?: boolean } = {},
): Promise<void> {
  // An optional or explicitly disabled persistent index must not prevent the
  // in-memory index from serving providers that cannot persist vectors.
  if (options.requirePersistence && (!semanticIndexEnabled() || !await isSemanticIndexAvailable())) return;
  // A large-corpus writer can reset the in-memory Orama state after crossing
  // the hydration threshold. Resolve the provider again so that reset does
  // not strand newly generated vectors outside the persistent shadow index.
  const provider = indexEmbeddingProvider ?? await getEmbeddingProvider();
  const profile = provider ? createSemanticIndexProfile(provider) : null;
  if (!profile) {
    if (options.requirePersistence) throw new Error('Embedding provider unavailable for semantic vector persistence');
    return;
  }
  try {
    await createSemanticDerivedView(dataDir, profile).refresh([record]);
  } catch (error) {
    if (options.requirePersistence) throw error;
    // The vector index is rebuildable; lexical memory remains authoritative.
  }
}

/**
 * Generate embedding for text content using the available provider.
 * Returns null if no provider is available.
 */
export async function generateEmbedding(text: string): Promise<number[] | null> {
  const provider = await getEmbeddingProvider();
  if (!provider) return null;
  return provider.embedInput
    ? provider.embedInput({ modality: 'text', text }, { intent: 'document' })
    : provider.embed(text);
}

/** Generate a typed embedding; unsupported media returns null so callers retain BM25. */
export async function generateEmbeddingInput(
  input: EmbeddingInput,
  options: EmbeddingOptions = {},
): Promise<number[] | null> {
  const provider = await getEmbeddingProvider();
  if (!provider) return null;
  try {
    if (provider.embedInput) return await provider.embedInput(input, options);
    if (input.modality === 'text') return provider.embed(input.text);
    return null;
  } catch (error) {
    if (error instanceof UnsupportedEmbeddingModalityError) return null;
    throw error;
  }
}

/**
 * Batch-generate embeddings for multiple texts.
 * Much faster than individual calls — ONNX processes batches of 64 in parallel.
 * Returns null entries for texts that fail.
 */
export async function batchGenerateEmbeddings(texts: string[]): Promise<(number[] | null)[]> {
  const provider = await getEmbeddingProvider();
  if (!provider || texts.length === 0) return texts.map(() => null);
  try {
    const results = await provider.embedBatch(texts);
    return results;
  } catch (error) {
    console.error(
      `[memorix] Batch embedding failed, falling back to null vectors: ${error instanceof Error ? error.message : error}`,
    );
    return texts.map(() => null);
  }
}

async function getCachedEmbeddings(texts: string[]): Promise<(number[] | null)[]> {
  if (!embeddingEnabled || texts.length === 0) return texts.map(() => null);
  const provider = indexEmbeddingProvider;
  if (!provider?.getCachedEmbeddings) return texts.map(() => null);
  try {
    return await provider.getCachedEmbeddings(texts);
  } catch {
    // Cached vectors are an optimization. Missing entries use background recovery.
    return texts.map(() => null);
  }
}

/**
 * Hydrate the Orama index from persisted observations.
 * Must be called before searching if the index was freshly created (TUI / CLI startup).
 * Skips observations already in the index (idempotent).
 */
export interface HydrateIndexOptions {
  /** Do not issue an API dimension probe while building the startup index. */
  allowNetworkProbe?: boolean;
  /** Attach cached vectors after lexical hydration instead of awaiting cache I/O. */
  deferCachedVectors?: boolean;
  /** Skip cached-vector attach entirely (one-shot CLI reads). */
  skipCachedVectors?: boolean;
}

function observationEmbeddingText(observation: any): string {
  return [
    observation.title ?? '',
    observation.narrative ?? '',
    ...(Array.isArray(observation.facts) ? observation.facts : []),
  ].join(' ');
}

function documentEmbeddingText(document: Pick<MemorixDocument, 'title' | 'narrative' | 'facts'>): string {
  return [document.title ?? '', document.narrative ?? '', document.facts ?? ''].join(' ');
}

function isCompatibleCachedVector(vector: number[] | null): vector is number[] {
  return Boolean(
    vector &&
    embeddingDimensions !== null &&
    vector.length === embeddingDimensions &&
    vector.every(Number.isFinite),
  );
}

async function attachCachedVectors(
  database: AnyOrama,
  observations: any[],
): Promise<void> {
  const semanticDataDir = (await import('../memory/observations.js')).getObservationDataDir();
  const semanticProfile = getActiveSemanticIndexProfile();
  const persistedSemanticIds = semanticDataDir && semanticProfile
    ? await listSemanticVectorKeys(semanticDataDir, semanticProfile).catch(() => null)
    : null;
  const batchSize = 200;
  for (let start = 0; start < observations.length; start += batchSize) {
    // Keep cache lookup and the temporary vector array bounded to one batch.
    const batch = observations.slice(start, start + batchSize);
    const cachedVectors = await getCachedEmbeddings(batch.map(observationEmbeddingText));

    // A reset or project switch created a new index while the cache was loading.
    // Do not attach stale vectors to that new index.
    if (db !== database) return;

    const semanticRecords: SemanticVectorRecord[] = [];
    for (let index = 0; index < batch.length; index++) {
      const vector = cachedVectors[index];
      if (!isCompatibleCachedVector(vector)) continue;
      const observation = batch[index];
      if (semanticDataDir && semanticProfile && !persistedSemanticIds?.has(semanticVectorKey(observation.projectId, observation.id))) {
        semanticRecords.push({
          observationId: observation.id,
          projectId: observation.projectId,
          status: observation.status ?? 'active',
          visibility: observation.visibility ?? 'project',
          vector,
          revision: getOptionalObservationStore()?.vectorRevision?.(observation),
        });
      }
      const id = makeOramaObservationId(batch[index].projectId, batch[index].id);
      const existing = getByID(database, id) as MemorixDocument | undefined;
      if (!existing || documentEmbeddingText(existing) !== observationEmbeddingText(batch[index])) continue;
      try {
        await update(database, id, { ...existing, embedding: vector });
      } catch {
        // Vector cache hydration is best-effort. The normal backfill lane owns misses.
      }
    }
    if (semanticDataDir && semanticProfile && semanticRecords.length > 0) {
      void createSemanticDerivedView(semanticDataDir, semanticProfile).refresh(semanticRecords).catch(() => {
        // A rebuildable semantic index must never make startup hydration fail.
      });
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export async function hydrateIndex(
  observations: any[],
  options: HydrateIndexOptions = {},
): Promise<number> {
  const database = await getDb({ allowNetworkProbe: options.allowNetworkProbe });
  const deferCachedVectors = options.deferCachedVectors === true && Boolean(indexEmbeddingProvider?.getCachedEmbeddings);
  let inserted = 0;
  const hydrationBatchSize = 200;
  for (let start = 0; start < observations.length; start += hydrationBatchSize) {
    const batchObservations = observations.slice(start, start + hydrationBatchSize)
      .filter((observation) => observation && observation.id && observation.projectId)
      .filter((observation) => !getByID(database, makeOramaObservationId(observation.projectId, observation.id)));
    if (batchObservations.length === 0) continue;

    const cachedVectors = deferCachedVectors || options.skipCachedVectors
      ? batchObservations.map(() => null)
      : await getCachedEmbeddings(batchObservations.map(observationEmbeddingText));
    const batch: MemorixDocument[] = [];
    for (let index = 0; index < batchObservations.length; index++) {
      const obs = batchObservations[index];
      try {
        const compatibleVector = isCompatibleCachedVector(cachedVectors[index]) ? cachedVectors[index] : null;
        batch.push({
          id: makeOramaObservationId(obs.projectId, obs.id),
          observationId: obs.id,
          entityName: obs.entityName || '',
          type: obs.type || 'discovery',
          title: obs.title || '',
          narrative: obs.narrative || '',
          topicKey: obs.topicKey ?? '',
          facts: Array.isArray(obs.facts) ? obs.facts.join(' ') : '',
          filesModified: Array.isArray(obs.filesModified) ? obs.filesModified.join(' ') : '',
          concepts: Array.isArray(obs.concepts) ? obs.concepts.join(' ') : '',
          tokens: obs.tokens ?? 0,
          createdAt: obs.createdAt || '',
          projectId: obs.projectId,
          accessCount: obs.accessCount ?? 0,
          lastAccessedAt: obs.lastAccessedAt || '',
          status: obs.status ?? 'active',
          source: obs.source || 'agent',
          sourceDetail: obs.sourceDetail ?? '',
          valueCategory: obs.valueCategory ?? '',
          admissionState: obs.admissionState ?? '',
          admissionReason: obs.admissionReason ?? '',
          visibility: obs.visibility ?? 'project',
          createdByAgentId: obs.createdByAgentId ?? '',
          sharedWithAgentIds: JSON.stringify(obs.sharedWithAgentIds ?? []),
          documentType: 'observation',
          knowledgeLayer: resolveKnowledgeLayer('observation', obs.sourceDetail, obs.source),
          validFrom: obs.validFrom ?? obs.createdAt ?? '',
          validUntil: obs.validUntil ?? '',
          supersededBy: obs.supersededBy ?? 0,
          ...(compatibleVector ? { embedding: compatibleVector } : {}),
        });
      } catch { /* skip malformed entries */ }
    }
    if (batch.length === 0) continue;
    try {
      // Orama can rebalance its indexes once per batch instead of once per
      // document. Keep batches bounded so HTTP health remains responsive.
      await insertMultiple(database, batch, batch.length);
      for (const doc of batch) rememberObservationDoc(doc);
      inserted += batch.length;
    } catch {
      // A concurrent write or malformed document can partially complete a
      // batch. Preserve the old best-effort behavior without double-inserting.
      for (const doc of batch) {
        if (getByID(database, doc.id)) {
          rememberObservationDoc(doc);
          inserted++;
          continue;
        }
        try {
          await insert(database, doc);
          rememberObservationDoc(doc);
          inserted++;
        } catch { /* skip malformed or concurrently inserted entries */ }
      }
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  deferredCachedVectorHydration = options.skipCachedVectors
    ? null
    : deferCachedVectors
      ? attachCachedVectors(database, observations).catch(() => {})
    : null;
  return inserted;
}

/**
 * Prepare the lexical index without probing a remote embedding API. Cached
 * vectors attach after the disk cache is ready, outside the startup path.
 */
export async function hydrateIndexForStartup(
  observations: any[],
  options: Pick<HydrateIndexOptions, 'skipCachedVectors'> = {},
): Promise<number> {
  return hydrateIndex(observations, {
    allowNetworkProbe: false,
    deferCachedVectors: true,
    skipCachedVectors: options.skipCachedVectors,
  });
}

/**
 * Returns the background cache-only hydration started by the most recent
 * startup index pass. It never makes an embedding API call.
 */
export function getDeferredCachedVectorHydration(): Promise<void> | null {
  return deferredCachedVectorHydration;
}

/** Return whether the current in-memory index already has a usable vector. */
export function hasObservationVector(projectId: string, observationId: number): boolean {
  if (!db || !embeddingEnabled || embeddingDimensions === null) return false;
  const document = getByID(db, makeOramaObservationId(projectId, observationId)) as MemorixDocument | undefined;
  return Array.isArray(document?.embedding) &&
    document.embedding.length === embeddingDimensions &&
    document.embedding.every(Number.isFinite);
}

/**
 * Insert an observation document into the store.
 */
export async function insertObservation(doc: MemorixDocument): Promise<void> {
  const database = await getDb();
  const indexedDoc = { ...doc, topicKey: doc.topicKey ?? '' };
  await insert(database, indexedDoc);
  rememberObservationDoc(indexedDoc);
}

/**
 * Update retrieval metadata without rebuilding an embedding. Admission is
 * deliberately metadata-only: promotion must not create another embedding
 * request or delay a background qualification job.
 */
export async function updateObservationMetadata(
  projectId: string,
  observationId: number,
  patch: Partial<Pick<MemorixDocument, 'admissionState' | 'admissionReason' | 'visibility' | 'createdByAgentId' | 'sharedWithAgentIds' | 'validFrom' | 'validUntil' | 'supersededBy'>>,
): Promise<boolean> {
  const database = await getDb();
  const id = makeOramaObservationId(projectId, observationId);
  const existing = getByID(database, id) as MemorixDocument | undefined;
  if (!existing) return false;
  const next = { ...existing, ...patch };
  await update(database, id, next);
  rememberObservationDoc(next);
  return true;
}

/**
 * Remove an observation document by its Orama internal ID.
 */
export async function removeObservation(oramaId: string): Promise<void> {
  const database = await getDb();
  await remove(database, oramaId);
}

/**
 * Search observations using Orama full-text search.
 * Returns L1 IndexEntry array (compact, ~50-100 tokens per result).
 *
 * Progressive Disclosure Layer 1 — adopted from claude-mem.
 */
export async function searchObservationsDetailed(options: SearchOptions): Promise<SearchExecution> {
  const retrievalPlan = createRetrievalPlan(options);
  options = { ...options, ...retrievalPlan } as SearchOptions;
  const searchStartedAt = Date.now();
  const perf = !!process.env.MEMORIX_PERF;
  const t0 = perf ? performance.now() : 0;
  const mark = (label: string) => { if (perf) { const now = performance.now(); process.stderr.write(`  [search-perf] ${label}: ${(now - t0).toFixed(0)}ms\n`); } };
  const modeKey = options.projectId ?? SEARCH_MODE_DEFAULT_KEY;
  const quality = options.quality ?? 'balanced';
  const database = await getDb();
  let requestMode = quality === 'fast' ? 'fulltext (fast profile)' : embeddingEnabled ? 'hybrid' : 'fulltext';
  const setMode = (mode: string) => {
    requestMode = mode;
    rememberSearchMode(modeKey, mode);
  };
  setMode(requestMode);

  // Resolve project aliases — safety net for observations not yet migrated to canonical ID.
  // After migration, this is typically a single-element array matching options.projectId.
  let projectIds: string[] | null = null;
  if (options.projectId && options.exactProject) {
    projectIds = [options.projectId];
  } else if (options.projectId) {
    try {
      const { resolveAliases } = await import('../project/aliases.js');
      projectIds = await resolveAliases(options.projectId);
    } catch {
      projectIds = [options.projectId];
    }
  }

  const filters: Record<string, unknown> = {};
  if (projectIds && projectIds.length === 1) {
    filters['projectId'] = projectIds[0];
  }
  // If multiple aliases exist, we skip the Orama projectId filter and post-filter instead
  if (options.type) {
    filters['type'] = options.type;
  }
  if (options.source) {
    filters['source'] = options.source;
  }

  // Determine search mode: hybrid (with vector) or fulltext (default)
  const hasQuery = options.query && options.query.trim().length > 0;
  const originalQuery = retrievalPlan.query;
  // The fast profile is a bounded local probe, not a lower-quality spelling
  // corrector. Skip query classification and the expensive recall enrichments
  // it would otherwise inherit from the balanced path.
  const tier = quality === 'fast' ? 'fast' as QueryTier : hasQuery ? classifyQueryTier(originalQuery!) : 'fast' as QueryTier;
  mark(`tier=${tier}`);

  // LLM quality work is explicit. It never runs on the default search path.
  if (quality === 'thorough' && hasQuery) {
    const { initLLM, isLLMEnabled } = await import('../llm/provider.js');
    if (!isLLMEnabled()) initLLM();
  }

  // Query expansion: only for thorough heavy-tier (CJK) searches.
  const expandedEmbeddingQuery = quality === 'thorough' && tier === 'heavy'
    ? await maybeExpandSearchQuery(options.query!)
    : options.query;
  mark('queryExpansion');

  // ── Intent-Aware Recall ──────────────────────────────────────
  // Detect query intent (why/when/how/what/problem) and adjust
  // field weights and type boosting accordingly.
  const intentResult = quality === 'fast' || !hasQuery ? null : detectQueryIntent(originalQuery!);

  // Orama's vector/hybrid search can leak cross-project hits even when `where`
  // is present, so always keep enough headroom for a deterministic post-filter.
  // Session dedup demotes already-surfaced entries after ranking, so it needs
  // the same headroom to let unseen candidates rise into the final limit.
  const requestLimit = projectIds || (options.surfacedIds && options.surfacedIds.length > 0)
    ? Math.max((options.limit ?? 20) * 3, 40)
    : (options.limit ?? 20);
  const exactHits = hasQuery ? await searchExactTitles(options, projectIds, requestLimit) : [];
  // A comparison can lose the second subject before ranking, especially in
  // CJK lexical search. Recover only unambiguous, authorized title pairs.
  if (hasQuery && !exactHits.length && !options.automaticRecall && (options.limit ?? 20) >= 2 && projectIds?.length === 1) {
    const pair = comparisonOperands(options.query!);
    if (pair && pair[0] !== pair[1] && pair.every(title => title.length >= 2)) {
      const matches = await Promise.all(pair.map(query => searchExactTitles({ ...options, query }, projectIds, 2)));
      if (matches.every(rows => rows.length === 1 &&
          (!rows[0].document.admissionState || rows[0].document.admissionState === 'qualified')) &&
          matches[0][0].document.observationId !== matches[1][0].document.observationId) {
        exactHits.push(matches[0][0], matches[1][0]);
      }
    }
  }

  // Default field boosts — overridden by intent-specific boosts when detected
  const defaultBoost: Record<string, number> = {
    title: 3,
    entityName: 2,
    concepts: 1.5,
    narrative: 1,
    facts: 1,
    filesModified: 0.5,
  };
  const fieldBoost = (intentResult?.confidence ?? 0) > 0.3 && intentResult?.fieldBoosts
    ? intentResult.fieldBoosts
    : defaultBoost;

  let searchParams: Record<string, unknown> = {
    term: originalQuery,
    limit: requestLimit,
    // Fast search never uses vectors, so returning them only adds work and
    // payload pressure to an explicitly latency-sensitive path.
    includeVectors: quality !== 'fast',
    ...(Object.keys(filters).length > 0 ? { where: filters } : {}),
    // Search specific fields (not tokens, accessCount, etc.)
    properties: ['title', 'entityName', 'narrative', 'facts', 'concepts', 'filesModified', 'attachments', 'topicKey'],
    // Field boosting: intent-aware or default
    boost: fieldBoost,
    // Fuzzy tolerance: allow 1-char typos for short queries, 2 for longer
    // Fuzzy matching is useful for ordinary recall, but grows sharply with
    // corpus size. The fast profile deliberately uses exact lexical matching.
    ...(hasQuery && !exactHits.length
      ? (() => {
        const tolerance = resolveSearchFuzzyTolerance(originalQuery!, quality);
        return tolerance === undefined ? {} : { tolerance };
      })()
      : {}),
  };

  // If embedding provider is available and query tier warrants it, use hybrid search
  // Fast-tier queries skip embedding entirely (fulltext is sufficient)
  let queryVector: number[] | null = null;
  let embeddingProviderForSearch: EmbeddingProvider | null = null;
  // Distinct from `embeddingEnabled` (static config): this tracks whether the
  // current query can use embeddings (provider unavailable, incompatible
  // dimensions, TLS, network, or timeout). `canUsePersistentLexical` below
  // must fall back whenever this is true.
  let embeddingUnavailable = false;
  let fallbackUsed = false;
  let fallbackReason: string | undefined;
  // With an empty Orama index and the durable vector index explicitly off,
  // no search path can consume a query vector. Use the available FTS index.
  const lexicalOnlyEmptyOrama = count(database) === 0 &&
    (process.env.MEMORIX_SEMANTIC_INDEX === 'off' || process.env.MEMORIX_SEMANTIC_INDEX === 'orama') &&
    Boolean(getOptionalObservationStore()?.hasLexicalIndex?.());
  if (quality !== 'fast' && embeddingEnabled && hasQuery && tier !== 'fast' && !lexicalOnlyEmptyOrama) {
    try {
      const provider = await getEmbeddingProvider();
      if (provider) {
        embeddingProviderForSearch = provider;
        const activeVectorDimensions = getVectorDimensions();
        if (activeVectorDimensions !== null && provider.dimensions !== activeVectorDimensions) {
          embeddingUnavailable = true;
          fallbackUsed = true;
          fallbackReason = 'embedding dimension mismatch; lexical search used';
          setMode(`fulltext (embedding dimension mismatch: provider ${provider.dimensions}d vs index ${activeVectorDimensions}d)`);
          console.error(
            `[memorix] Embedding provider dimension mismatch (${provider.dimensions}d provider vs ${activeVectorDimensions}d index); using fulltext search`,
          );
        } else {
          // Embedding timeout: 15 seconds
          const EMBEDDING_TIMEOUT_MS = 15000;
          queryVector = await withTimeoutSignal(
            (signal) => provider.embedInput
              ? provider.embedInput(
                { modality: 'text', text: expandedEmbeddingQuery! },
                { intent: 'query', timeoutMs: EMBEDDING_TIMEOUT_MS, retry: false, signal },
              )
              : provider.embed(expandedEmbeddingQuery!, {
                preferCachedQuery: true,
                timeoutMs: EMBEDDING_TIMEOUT_MS,
                retry: false,
                signal,
              }),
            EMBEDDING_TIMEOUT_MS,
            'Embedding',
            options.signal,
          );
          mark('embedding');
          // Keep the existing similarity floor. Short CJK tokens can dominate
          // lexical scores even when a long Latin identifier dilutes the ratio.
          const cjkRatio = (originalQuery!.match(/[\u4e00-\u9fff\u3040-\u309f\u30a0-\u30ff\uac00-\ud7af]/g) || []).length / originalQuery!.length;
          const isCJKHeavy = cjkRatio > 0.3;
          setMode('hybrid');
          searchParams = {
            ...searchParams,
            mode: 'hybrid',
            vector: {
              value: queryVector,
              property: 'embedding',
            },
            // English paraphrase queries were getting clipped just below 0.5
            // even when vector-only search could already find the right memory.
            similarity: isCJKHeavy ? 0.3 : NON_CJK_HYBRID_SIMILARITY,
            hybridWeights: isCJKHeavy || hasCjkTokens(originalQuery!)
              ? { text: 0.2, vector: 0.8 }
              : { text: 0.6, vector: 0.4 },
          };
        }
      } else {
        embeddingUnavailable = true;
        fallbackUsed = true;
        fallbackReason = 'embedding provider unavailable; lexical search used';
      }
    } catch (error) {
      // Fallback to fulltext if embedding fails or times out
      embeddingUnavailable = true;
      fallbackUsed = true;
      fallbackReason = 'embedding failed or timed out; lexical search used';
      setMode('fulltext (embedding unavailable)');
      console.error('[memorix] Embedding failed or timed out, falling back to fulltext search');
    }
  }

  mark('preSearch');
  let results: SearchResultLike | Awaited<ReturnType<typeof search>>;
  let lanceOrderUsed = false;
  let persistent: SearchResultLike | null = null;
  if (queryVector && embeddingProviderForSearch?.local === true && quality !== 'fast' && !options.automaticRecall) {
    await recoverExplicitCandidateVectors(options, projectIds, embeddingProviderForSearch);
  }
  if (queryVector && embeddingProviderForSearch) {
    const retrieval = getResolvedConfig().retrieval;
    mark('resolveRetrievalConfig');
    const wantLanceOrder = (isCjkHeavyQuery(originalQuery ?? '') ? retrieval.cjk : retrieval.ascii) === 'vector';
    if (wantLanceOrder) {
      persistent = await searchLanceInVectorOrder(options, projectIds, requestLimit, queryVector, embeddingProviderForSearch);
      if (persistent) lanceOrderUsed = true;
      else {
        fallbackUsed = true;
        fallbackReason = fallbackReason ?? 'lance vector index empty; hybrid search used';
      }
    }
  }
  // Before binding, even a small SQLite store can be the only populated index.
  const persistentCorpusEligible = (options.unboundRead && getOptionalObservationStore()?.hasLexicalIndex?.())
    || await shouldUsePersistentSearch(projectIds, options.projectId);
  // `embeddingEnabled` alone misses the common case: embedding is configured
  // (enabled) but the current provider is unavailable, has incompatible
  // dimensions, or failed at runtime. Without this per-query state, those
  // failures leave queryVector null AND canUsePersistentLexical false, so
  // neither the semantic nor lexical persistent path runs — a silent,
  // deterministic empty result despite the FTS5 index having real matches.
  const canUsePersistentLexical = (persistentCorpusEligible || lexicalOnlyEmptyOrama) && Boolean(hasQuery) && !queryVector &&
    (quality === 'fast' || tier === 'fast' || !embeddingEnabled || embeddingUnavailable || lexicalOnlyEmptyOrama);
  // 10000 only decides whether the whole corpus is hydrated into Orama.
  // A small project still fuses Lance with FTS once a query vector exists.
  const lexicalReady = Boolean(getOptionalObservationStore()?.hasLexicalIndex?.());
  if (!persistent && queryVector && embeddingProviderForSearch && (persistentCorpusEligible || lexicalReady)) {
    persistent = await searchPersistentSemantically(options, projectIds, requestLimit, queryVector, embeddingProviderForSearch);
  } else if (!persistent && canUsePersistentLexical) {
    persistent = await searchPersistentLexically(options, projectIds, requestLimit);
  }

  // In lazy large-corpus mode Orama is intentionally empty. If a semantic
  // shadow index has not been built yet, retain a correct lexical answer
  // instead of returning no memories while background indexing catches up.
  const durableStore = getOptionalObservationStore();
  if (!persistent && queryVector && durableStore?.hasLexicalIndex?.() && count(database) === 0) {
    persistent = await searchPersistentLexically(options, projectIds, requestLimit);
  }

  let persistentBrowseUsed = false;
  if (!persistent && !hasQuery && (persistentCorpusEligible || count(database) === 0)) {
    persistent = await searchPersistentBrowse(options, projectIds, requestLimit);
    if (persistent) persistentBrowseUsed = true;
  }

  if (persistent) {
    results = persistent;
    // In lazy mode SQLite holds observations, but promoted instructions
    // still live in Orama. Keep project filtering on both sources.
    if (hasQuery && projectIds && !options.type && count(database) > 0 &&
        (!options.source || options.source === 'agent') && durableStore &&
        (await import('../memory/observations.js')).usesLazyObservationIndex(durableStore)) {
      const skills = await search(database, {
        ...stripVectorSearchParams(searchParams),
        includeVectors: false,
        where: { ...filters, documentType: 'mini-skill' },
      });
      const hits = [...results.hits, ...skills.hits];
      results = { ...results, count: hits.length, hits } as typeof results;
    }
    if (persistentBrowseUsed) {
      setMode('sqliteBrowse');
      mark('sqliteBrowse');
    } else {
      // Keep the public mode label compatible with existing integrations while
      // exposing the concrete accelerator through performance marks/status.
      setMode(lanceOrderUsed ? 'vector' : queryVector ? 'hybrid' : quality === 'fast' ? 'fulltext (fast profile)' : 'fulltext');
      mark(queryVector ? 'persistentHybridSearch' : 'sqliteFtsSearch');
    }
  } else {
    try {
      results = await search(database, searchParams);
    } catch (error) {
      if (queryVector && isVectorDimensionMismatchError(error)) {
        setMode('fulltext (embedding dimension mismatch)');
        console.error('[memorix] Vector search dimension mismatch detected, retrying without embeddings');
        results = await search(database, stripVectorSearchParams(searchParams));
      } else {
        throw error;
      }
    }
    mark('oramaSearch');
  }

  // Fallback: if hybrid returned nothing but we have a vector, retry with vector-only
  if (results.count === 0 && queryVector && embeddingEnabled) {
    try {
      const vectorOnlyParams: Record<string, unknown> = {
        term: '',
        limit: requestLimit,
        includeVectors: true,
        ...(Object.keys(filters).length > 0 ? { where: filters } : {}),
        mode: 'vector',
        vector: {
          value: queryVector,
          property: 'embedding',
        },
        similarity: 0.25,
      };
      setMode('vector-only (hybrid empty fallback)');
      fallbackUsed = true;
      fallbackReason = 'hybrid search returned no results; vector-only fallback used';
      results = await search(database, vectorOnlyParams);
    } catch {
      // Keep original empty results
    }
  }

  // An exact title can be absent from a bounded lexical/vector candidate set.
  // Add only canonical, readable matches; all normal policies still apply below.
  const exactKeys = new Set(exactHits.map(hit => makeEntryKey(hit.document.projectId, hit.document.observationId)));
  if (exactHits.length) {
    const canonical = new Map(exactHits.map(hit => [makeEntryKey(hit.document.projectId, hit.document.observationId), hit]));
    const existing = new Set<string>();
    const hits = results.hits.map(hit => {
      const doc = hit.document as unknown as MemorixDocument;
      const key = makeEntryKey(doc.projectId, doc.observationId);
      existing.add(key);
      const current = canonical.get(key);
      return current ? { ...hit, document: current.document } : hit;
    });
    const added = exactHits.filter(hit => !existing.has(makeEntryKey(hit.document.projectId, hit.document.observationId)));
    results = { ...results, count: results.count + added.length, hits: [...hits, ...added] } as SearchResultLike;
  }

  // SQLite covers observations only. Keep the promoted instructions already
  // indexed by the freshness gate, without loading the observation corpus.
  if (persistent && options.unboundRead && !options.type && count(database) > 0 &&
      (!options.source || options.source === 'agent')) {
    const skills = await search(database, {
      ...stripVectorSearchParams(searchParams),
      includeVectors: false,
      where: { ...filters, documentType: 'mini-skill' },
    });
    const hits = [...results.hits, ...skills.hits];
    results = { ...results, count: hits.length, hits } as typeof results;
  }

  // Status filter: default to 'active' only
  const statusFilter = options.status ?? 'active';

  const explicitAsOfMs = options.asOf ? Date.parse(options.asOf) : Number.NaN;
  const hasExplicitAsOf = Number.isFinite(explicitAsOfMs);
  const enforceBiTemporal = hasExplicitAsOf || (statusFilter !== 'all' && options.includeExpired !== true);
  const effectiveAsOfMs = hasExplicitAsOf ? explicitAsOfMs : Date.now();
  let omittedByValidity = 0;

  // Build intermediate results with rawTime for temporal filtering
  const numericTerms = numericIdentifierTerms(originalQuery ?? '');
  const readableHits = (hits: typeof results.hits) => hits
    // Always post-filter by projectIds. Vector/hybrid search can leak hits even when
    // the `where` clause is present, so this keeps project isolation deterministic.
    .filter((hit) => {
      if (!projectIds) return true;
      const doc = hit.document as unknown as MemorixDocument;
      return projectIds.includes(doc.projectId);
    })
    // Visibility is enforced before scoring/ranking so private records cannot
    // affect result order, fallback behavior, or downstream detail reads.
    .filter((hit) => canReadObservation(hit.document as unknown as MemorixDocument, options.reader, projectIds ?? undefined))
    // Post-filter by status (active/resolved/archived)
    .filter((hit) => {
      if (statusFilter === 'all') return true;
      const doc = hit.document as unknown as MemorixDocument;
      return (doc.status || 'active') === statusFilter;
    })
    // Post-filter by bi-temporal validity window [validFrom, validUntil)
    .filter((hit) => {
      if (!enforceBiTemporal) return true;
      const doc = hit.document as unknown as MemorixDocument;
      const valid = isValidAtTimestamp(doc, effectiveAsOfMs);
      if (!valid) omittedByValidity++;
      return valid;
    })
    // Post-filter: exclude probe observations from default search.
    // Probe is operational memory (heartbeats, connectivity checks) — not durable knowledge.
    // Only included when the caller explicitly requests type: 'probe'.
    .filter((hit) => {
      if (options.type === 'probe') return true;
      const doc = hit.document as unknown as MemorixDocument;
      return doc.type !== 'probe';
    })
    // Numeric issue/version/round identifiers are exact constraints even when
    // other query terms match a neighboring record.
    .filter((hit) => {
      if (!numericTerms.length) return true;
      const doc = hit.document as unknown as MemorixDocument;
      // An authorized exact comparison operand only contains its own identifier.
      return exactKeys.has(makeEntryKey(doc.projectId, doc.observationId))
        || documentMatchesNumericIdentifiers(doc, numericTerms);
    });

  let readable = readableHits(results.hits);
  // A bounded Orama page can consist entirely of probes or private records.
  // Retry a non-empty, fully filtered page through the scoped FTS reader,
  // which widens the window without exposing or scoring rejected documents.
  if (!readable.length && results.hits.length && !persistent && hasQuery && projectIds && !queryVector) {
    const recovered = await searchPersistentLexically(options, projectIds, requestLimit);
    if (recovered?.hits.length) {
      results = recovered;
      readable = readableHits(recovered.hits);
      mark('sqliteFtsAfterFilteredPage');
    }
  }
  let intermediate = readable
    .map((hit) => {
      const doc = hit.document as unknown as MemorixDocument;
      const obsType = doc.type as ObservationType;
      const recencyBoost = computeRecencyBoost(doc.createdAt);

      return {
        id: doc.observationId,
        time: formatTime(doc.createdAt),
        rawTime: doc.createdAt,
        type: obsType,
        icon: OBSERVATION_ICONS[obsType] ?? '[UNKNOWN]',
        title: doc.title,
        tokens: doc.tokens,
        score: (hit.score ?? 1) * recencyBoost,
        projectId: doc.projectId,
        source: (doc.source || 'agent') as 'agent' | 'git' | 'manual',
        sourceDetail: (doc.sourceDetail || undefined) as 'explicit' | 'hook' | 'git-ingest' | undefined,
        valueCategory: (doc.valueCategory || undefined) as 'core' | 'contextual' | 'ephemeral' | undefined,
        admissionState: (doc.admissionState || undefined) as IndexEntry['admissionState'],
        visibility: (doc.visibility || undefined) as IndexEntry['visibility'],
        entityName: doc.entityName || undefined,
        documentType: (doc.documentType || 'observation') as 'observation' | 'mini-skill',
        knowledgeLayer: (doc.knowledgeLayer || 'project-truth') as KnowledgeLayer,
        ...(doc.validFrom ? { validFrom: doc.validFrom } : {}),
        ...(doc.validUntil ? { validUntil: doc.validUntil } : {}),
        ...(doc.supersededBy ? { supersededBy: doc.supersededBy } : {}),
        _isCommandLog: isCommandLogEntry(doc.title),
      };
    });

  // Only in-range matches can displace command logs or unqualified candidates.
  intermediate = applyTemporalRangeFilter(intermediate, options.since, options.until);

  // ── Knowledge-Layer Boost (Phase 3a, step 3) ─────────────────
  // Explicit layer-aware ranking: promoted knowledge gets a mild boost
  // for general queries, evidence gets a boost for evidence-seeking queries.
  // This is the dedicated layer signal — NOT borrowed from valueCategory.
  {
    const isEvidenceSeeking = intentResult?.intent === 'what_changed' ||
      (hasQuery && /\b(evidence|verify|proof|git|commit)\b/i.test(originalQuery!));
    const layerBoosts: Record<string, number> = isEvidenceSeeking
      ? { promoted: 1.10, 'project-truth': 1.00, evidence: 1.15 }
      : { promoted: 1.20, 'project-truth': 1.00, evidence: 0.90 };
    intermediate = intermediate.map(entry => ({
      ...entry,
      score: entry.score * (layerBoosts[(entry as any).knowledgeLayer] ?? 1.0),
    }));
  }

  // ── Intent-Aware Type Boosting ───────────────────────────────
  // Boost scores for observation types that match the query intent
  if (intentResult && intentResult.confidence > 0.3) {
    intermediate = intermediate.map(entry => ({
      ...entry,
      score: applyIntentBoost(entry.score, entry.type, intentResult),
    }));
  }

  // ── Source-Aware Retrieval ─────────────────────────────────────
  // Boost scores based on memory source matching query intent.
  // e.g., "what changed" queries boost git-derived memories,
  //        "why" queries boost agent-authored reasoning memories.
  if (intentResult && intentResult.confidence > 0.3 && intentResult.sourceBoosts) {
    const srcBoosts = intentResult.sourceBoosts;
    intermediate = intermediate.map(entry => {
      const boost = srcBoosts[effectiveSource(entry.source, entry.sourceDetail)] ?? 1.0;
      const effectiveBoost = 1 + (boost - 1) * intentResult.confidence;
      return { ...entry, score: entry.score * effectiveBoost };
    });
  }

  // ── Command-log noise suppression (two-pass) ────────────────
  // 73% of observations are Ran:/Command:/Executed: hook logs.  When the query
  // is NOT command-like, we first try excluding them entirely.  If that would
  // leave 0 real results (the query only matched command logs), we fall back to
  // keeping them with a very aggressive 0.05x demotion so SOMETHING is returned
  // but noise never dominates when real results exist.
  if (hasQuery && !isCommandLikeQuery(originalQuery!)) {
    const nonCommandEntries = intermediate.filter(e => !(e as any)._isCommandLog);
    if (nonCommandEntries.length > 0) {
      // Enough real results — drop command logs entirely
      intermediate = nonCommandEntries;
    } else {
      // Only command logs matched — keep them but demote heavily
      intermediate = intermediate.map(entry => ({
        ...entry,
        score: (entry as any)._isCommandLog ? entry.score * 0.05 : entry.score,
      }));
    }
    // Also soft-demote shell-specific patterns in remaining results
    intermediate = intermediate.map(entry => ({
      ...entry,
      score: isCommandStyleEntry(entry.title) ? entry.score * 0.3 : entry.score,
    }));
  }

  // Automatic capture is useful as an audit trail, but unqualified evidence
  // should not crowd out durable project knowledge in ordinary retrieval.
  // Keep it available as a fallback when it is all the project has.
  if (hasQuery) {
    intermediate = applyAdmissionPreference(intermediate);
  }

  // Re-sort: chronological for WHEN queries, relevance for others
  if (intentResult?.preferChronological) {
    intermediate.sort((a, b) => new Date(b.rawTime).getTime() - new Date(a.rawTime).getTime());
  } else {
    intermediate.sort((a, b) => b.score - a.score);
  }

  // ─── Project Affinity Scoring (mcp-memory-service style) ───
  // Penalize memories that don't reference the current project to prevent
  // cross-project pollution (e.g., discussing Memorix in a test project workspace)
  if (options.projectId && intermediate.length > 0) {
    const projectName = options.projectId.split('/').pop() ?? options.projectId;
    const affinityContext: AffinityContext = {
      projectName,
      projectId: options.projectId,
      projectKeywords: extractProjectKeywords(projectName, options.projectId),
    };

    // Build a map of memory content for affinity calculation
    const memoryContentMap = new Map<number, MemoryContent>();
    for (const hit of results.hits) {
      const doc = hit.document as unknown as MemorixDocument;
      memoryContentMap.set(doc.observationId, {
        title: doc.title,
        narrative: doc.narrative,
        facts: doc.facts?.split?.('\n') ?? (Array.isArray(doc.facts) ? doc.facts : []),
        concepts: doc.concepts?.split?.('\n') ?? (Array.isArray(doc.concepts) ? doc.concepts : []),
        entityName: doc.entityName,
        filesModified: doc.filesModified?.split?.('\n') ?? (Array.isArray(doc.filesModified) ? doc.filesModified : []),
      });
    }

    // Affinity is a tie-breaker, not a second relevance model. RRF scores are
    // intentionally flat; multiplying every result by 0.65 can demote a rank-1
    // exact lexical match below rank-30 noise. Only close candidates receive a
    // bounded affinity adjustment, while the primary retrieval score remains
    // the ordering authority.
    const topScore = Math.max(...intermediate.map((entry) => entry.score));
    const affinityTieWindow = topScore * 0.92;

    // Apply affinity scoring only to close candidates.
    intermediate = intermediate.map(entry => {
      const memory = memoryContentMap.get(entry.id);
      if (!memory) return entry;

      const { score: affinityScore } = calculateProjectAffinity(memory, affinityContext);
      if (entry.score < affinityTieWindow) return entry;
      return {
        ...entry,
        score: entry.score * (0.98 + (affinityScore * 0.02)),
      };
    });

    // Re-sort after affinity adjustment
    intermediate.sort((a, b) => b.score - a.score);
  }

  // ── Session dedup (demote, never remove) ────────────────────────
  if (!exactKeys.size) intermediate = applySurfacedDemotion(intermediate, options.surfacedIds);

  // 近邻只补向量序。词法和 hybrid 自己的候选已经在窗口里，再搜一次会把
  // probe、个人可见性和会话去重的基线改掉。补进来的词法行仍走同一套可见性过滤。
  const lexicalSupplements: MemorixDocument[] = [];
  if (hasQuery && originalQuery && projectIds && lanceOrderUsed) {
    const overlapTokens = queryOverlapTokens(originalQuery);
    const lexical = await searchPersistentLexically(options, projectIds, (options.limit ?? 20) * 3);
    // FTS scores and reciprocal vector ranks are on different scales. Continue
    // the ranked list so a later tie-break sort cannot turn a supplement into #1.
    // Exact titles have their own score anchoring and session demotion below.
    const leadingScore = exactKeys.size ? undefined : intermediate[0]?.score;
    for (const hit of lexical?.hits ?? []) {
      const doc = hit.document as unknown as MemorixDocument;
      if (!projectIds.includes(doc.projectId)) continue;
      if (!canReadObservation(doc, options.reader, projectIds)) continue;
      if (statusFilter !== 'all' && (doc.status || 'active') !== statusFilter) continue;
      if (enforceBiTemporal && !isValidAtTimestamp(doc, effectiveAsOfMs)) {
        omittedByValidity++;
        continue;
      }
      if (options.type === 'probe' ? doc.type !== 'probe' : doc.type === 'probe') continue;
      if (options.type && options.type !== 'probe' && doc.type !== options.type) continue;
      if (options.source && doc.source !== options.source) continue;
      const candidateKey = makeEntryKey(doc.projectId, doc.observationId);
      if (intermediate.some((entry) => makeEntryKey(entry.projectId, entry.id) === candidateKey)) continue;
      lexicalSupplements.push(doc);
      intermediate.push({
        id: doc.observationId,
        time: formatTime(doc.createdAt),
        rawTime: doc.createdAt,
        type: doc.type as ObservationType,
        icon: OBSERVATION_ICONS[doc.type as ObservationType] ?? '[UNKNOWN]',
        title: doc.title,
        tokens: doc.tokens,
        score: leadingScore === undefined ? hit.score ?? 0 : leadingScore / (1 + intermediate.length),
        projectId: doc.projectId,
        source: (doc.source || 'agent') as 'agent' | 'git' | 'manual',
        sourceDetail: (doc.sourceDetail || undefined) as 'explicit' | 'hook' | 'git-ingest' | undefined,
        valueCategory: (doc.valueCategory || undefined) as 'core' | 'contextual' | 'ephemeral' | undefined,
        admissionState: (doc.admissionState || undefined) as IndexEntry['admissionState'],
        visibility: (doc.visibility || undefined) as IndexEntry['visibility'],
        entityName: doc.entityName || undefined,
        documentType: (doc.documentType || 'observation') as 'observation' | 'mini-skill',
        knowledgeLayer: (doc.knowledgeLayer || 'project-truth') as KnowledgeLayer,
        _isCommandLog: isCommandLogEntry(doc.title),
      });
    }
    // A qualified supplement can displace an unqualified literal fallback.
    if (exactKeys.size) intermediate = applyAdmissionPreference(intermediate);
    const supplementKeys = new Set(lexicalSupplements.map(doc => makeEntryKey(doc.projectId, doc.observationId)));
    intermediate = promoteOverlappingNeighbors(intermediate, options.limit ?? 20, overlapTokens, exactKeys.size ? undefined : {
      query: originalQuery,
      isSupplement: entry => supplementKeys.has(makeEntryKey(entry.projectId, entry.id)),
    });
    if (!exactKeys.size) {
      intermediate = promoteComplementaryNeighbors(intermediate, Math.min(options.limit ?? 20, 3), originalQuery);
    }
  }

  // Supplementary lexical scores have a different scale than Lance ranks.
  // Give readable literal matches priority once both candidate lists are
  // present, before limiting. Session and feedback policies still apply.
  if (exactKeys.size && intermediate.length) {
    const top = intermediate.reduce((max, entry) => Math.max(max, entry.score), 0);
    // Stay below 2x so the session's 0.5 penalty can still lift an unseen match.
    intermediate = intermediate.map(entry => exactKeys.has(makeEntryKey(entry.projectId, entry.id))
      ? { ...entry, score: Math.max(top * 1.5, Number.EPSILON) }
      : entry);
    intermediate.sort((a, b) => b.score - a.score);
    intermediate = applySurfacedDemotion(intermediate, options.surfacedIds);
  }

  // Resolve case and punctuation collisions only within the authorized window.
  // Respect exact titles, session demotion, chronological order and automatic recall.
  if (persistent && queryVector && originalQuery && quality === 'balanced' && !options.automaticRecall &&
      !exactKeys.size && !options.surfacedIds?.length && !intentResult?.preferChronological && intermediate.length > 1) {
    const identifier = singleIdentifier(originalQuery);
    if (identifier) {
      const matches = new Set<string>();
      for (const doc of [...readable.map(hit => hit.document as MemorixDocument), ...lexicalSupplements]) {
        if (containsIdentifier([doc.title, doc.entityName, doc.narrative, doc.facts, doc.filesModified], identifier)) {
          matches.add(makeEntryKey(doc.projectId, doc.observationId));
        }
      }
      const index = intermediate.findIndex(entry => matches.has(makeEntryKey(entry.projectId, entry.id)));
      if (index > 0) {
        const [match] = intermediate.splice(index, 1);
        // Keep the ordering consistent with scores through the downstream
        // provenance and entity tie-breaks (at most 1.06 * 1.08).
        intermediate.unshift({ ...match, score: Math.max(intermediate[0].score * 1.15, match.score) });
      }
    }
  }

  // Keep the filtered tail separate from local tie-breaking and fallback order.
  const filteredCandidates = intermediate;
  // Session demotion can over-fetch even when no project or exact title is selected.
  if (intermediate.length > retrievalPlan.limit) {
    intermediate = intermediate.slice(0, retrievalPlan.limit);
  }

  // ── Provenance Tiebreaker (standard tier only) ──────────────────
  // When Orama scores converge — a common outcome in standard-tier queries
  // where both fulltext and embedding are used — this pass gives a tiny
  // preference to repository-backed and core memories within the top-K
  // results whose scores fall within a 20% window of the highest score.
  // Amplitudes are intentionally small: the tiebreaker must never reverse
  // a meaningful score gap, only resolve genuine ambiguity.
  //   git-ingest / source=git  → ×1.06 (repository evidence)
  //   valueCategory=core       → ×1.03 (explicitly classified durable memory)
  // Constraints:
  //   - Standard tier only (fast has no ambiguity; heavy has LLM rerank)
  //   - Top-8 results only (doesn't affect long tail)
  //   - 20% score window from top score (score ≥ topScore × 0.80)
  if (tier === 'standard' && intermediate.length > 1) {
    const TIEBREAK_TOP_K = 8;
    const TIEBREAK_WINDOW = 0.20;
    const topScore = intermediate[0]?.score ?? 0;
    const threshold = topScore * (1 - TIEBREAK_WINDOW);
    let changed = false;
    for (let i = 0; i < Math.min(TIEBREAK_TOP_K, intermediate.length); i++) {
      const entry = intermediate[i];
      if (entry.score < threshold) break; // outside tiebreak window, stop
      const isGitEvidence = effectiveSource(entry.source, entry.sourceDetail) === 'git';
      const isCore = entry.valueCategory === 'core';
      if (isGitEvidence) {
        intermediate[i] = { ...entry, score: entry.score * 1.06 };
        changed = true;
      } else if (isCore) {
        intermediate[i] = { ...entry, score: entry.score * 1.03 };
        changed = true;
      }
    }
    if (changed) intermediate.sort((a, b) => b.score - a.score);
  }

  // ── Entity-affinity hint (standard + heavy tier only) ──────────────
  // When query tokens (4+ chars) match some entity names in results but not
  // others, mildly boost the matching entities (×1.08). This helps queries
  // like "blog VPS deployment" surface blog-vps observations over api-relay
  // observations stored in the same project bucket.
  // Gates:
  //   - standard or heavy tier only (fast tier is single-word, too noisy)
  //   - only fires when some but not all entity names match the query
  //   - top-8 and within the 20% window of the top score
  //   - cannot reverse a meaningful score gap (amplitude ×1.08)
  if ((tier === 'standard' || tier === 'heavy') && intermediate.length > 1 && hasQuery) {
    const affTokens = originalQuery!
      .toLowerCase()
      .split(/\s+/)
      .map(t => t.replace(/[_-]/g, ''))
      .filter(t => t.length >= 4);

    if (affTokens.length > 0) {
      const entityNames = [...new Set(intermediate.map(e => e.entityName).filter((n): n is string => !!n))];
      const matchedEntities = new Set(
        entityNames.filter(name => {
          const norm = name.toLowerCase().replace(/[_-]/g, '');
          return affTokens.some(t => norm.includes(t));
        }),
      );

      if (matchedEntities.size > 0 && matchedEntities.size < entityNames.length) {
        const AFF_TOP_K = 8;
        const AFF_WINDOW = 0.20;
        const AFF_BOOST = 1.08;
        const topScore = intermediate[0]?.score ?? 0;
        const threshold = topScore * (1 - AFF_WINDOW);
        let affChanged = false;
        for (let i = 0; i < Math.min(AFF_TOP_K, intermediate.length); i++) {
          const entry = intermediate[i];
          if (entry.score < threshold) break;
          if (matchedEntities.has(entry.entityName ?? '')) {
            intermediate[i] = { ...entry, score: entry.score * AFF_BOOST };
            affChanged = true;
          }
        }
        if (affChanged) intermediate.sort((a, b) => b.score - a.score);
      }
    }
  }

  // HTTP rerank: thorough search with enough candidates.
  // LLM rerank: original thorough + heavy + close top-2 gate, and only when
  // HTTP rerank is not configured. A configured HTTP miss keeps original order.
  const httpGate = shouldAttemptHttpRerank({
    quality,
    hasQuery: Boolean(hasQuery),
    candidateCount: intermediate.length,
  });
  const llmGateWithoutHttp = shouldAttemptLlmRerank({
    quality,
    tier,
    hasQuery: Boolean(hasQuery),
    candidateCount: intermediate.length,
    topScore: intermediate[0]?.score ?? 0,
    secondScore: intermediate[1]?.score ?? 0,
    httpRerankConfigured: false,
  });

  if (httpGate || llmGateWithoutHttp) {
    const narrativeMap = new Map<string, string>();
    for (const hit of results.hits) {
      const doc = hit.document as unknown as MemorixDocument;
      narrativeMap.set(makeEntryKey(doc.projectId, doc.observationId), doc.narrative);
    }
    const { isNeuralRerankEnabled, neuralRerankCandidates } = await import('../rerank/index.js');
    const httpConfigured = isNeuralRerankEnabled();
    const candidateLimit = httpConfigured && httpGate && !options.automaticRecall
      && (options.limit ?? 20) >= MIN_RERANK_CANDIDATES
      ? getResolvedConfig().rerank.candidateLimit
      : DEFAULT_RERANK_CANDIDATE_LIMIT;
    const toRerank = intermediate.slice(0, candidateLimit);
    if (candidateLimit > DEFAULT_RERANK_CANDIDATE_LIMIT && intermediate.length < candidateLimit) {
      toRerank.push(...filteredCandidates.slice(intermediate.length, candidateLimit));
    }
    const candidates = toRerank.map((e, index) => ({
      id: `r${index + 1}`,
      title: e.title,
      type: e.type,
      score: e.score,
      narrative: narrativeMap.get(makeEntryKey(e.projectId, e.id)),
    }));
    const RERANK_TIMEOUT_MS = parseRerankTimeoutMs(process.env.MEMORIX_RERANK_TIMEOUT_MS);
    const candidateMap = new Map(candidates.map((candidate, index) => [candidate.id, toRerank[index]]));
    if (httpConfigured && httpGate) {
      try {
        const neural = await withTimeout(
          neuralRerankCandidates(originalQuery!, candidates),
          RERANK_TIMEOUT_MS,
          'neural rerank',
        );
        if (neural && neural.length > 0) {
          const rerankedTop = neural
            .map((row) => candidateMap.get(row.id))
            .filter((entry): entry is NonNullable<typeof entry> => entry != null);
          if (rerankedTop.length > 0) {
            intermediate = [...rerankedTop.slice(0, intermediate.length), ...intermediate.slice(candidateLimit)];
            setMode(requestMode + ' + neural rerank');
            mark('rerank(usedNeural=true)');
          }
        }
      } catch {
        console.error('[memorix] neural rerank failed or timed out; keeping original order');
      }
    } else if (!httpConfigured && llmGateWithoutHttp) {
      try {
        const { rerankResults } = await import('../llm/quality.js');
        const { reranked, usedLLM } = await withTimeout(
          rerankResults(originalQuery!, candidates),
          RERANK_TIMEOUT_MS,
          'LLM rerank',
        );
        mark(`rerank(usedLLM=${usedLLM})`);
        if (usedLLM) {
          setMode(requestMode + ' + LLM rerank');
          const rerankedTop = reranked
            .map((row) => candidateMap.get(row.id))
            .filter((entry): entry is NonNullable<typeof entry> => entry != null);
          if (rerankedTop.length > 0) {
            intermediate = [...rerankedTop, ...intermediate.slice(candidateLimit)];
          }
        }
      } catch {
        console.error('[memorix] LLM rerank failed or timed out, using original order');
      }
    } else {
      mark(`rerank(skipped,tier=${tier})`);
    }
  } else {
    mark(`rerank(skipped,tier=${tier})`);
  }

  // Build IndexEntry with optional match explanation
  let entries: IndexEntry[] = intermediate.map(({ rawTime: _, _isCommandLog: _c, ...rest }: any) => rest);
  const candidateCount = entries.length;

  for (const hit of results.hits) {
    const doc = hit.document as unknown as MemorixDocument;
    if (canReadObservation(doc, options.reader, projectIds ?? undefined)) rememberObservationDoc(doc);
  }

  // Explainable recall: annotate entries with match reasons (O(1) lookup via Map)
  if (hasQuery && originalQuery) {
    const queryLower = originalQuery.toLowerCase();
    const queryTokens = queryLower.split(/\s+/).filter(t => t.length > 1);
    // Allow one sentence terminator only for a whole-field literal. ASCII
    // punctuation can be significant in identifiers, patterns and paths.
    const sentenceLiteral = queryLower.trim().match(/^([\p{L}\p{N}_]{2,})[。！？]$/u)?.[1];
    const entryMap = new Map(entries.map(e => [makeEntryKey(e.projectId, e.id), e]));
    const explain = (doc: MemorixDocument, mode: string, sources?: IndexEntry['retrievalSources']) => {
      const entry = entryMap.get(makeEntryKey(doc.projectId, doc.observationId));
      if (!entry) return;
      if (sources?.length) entry.retrievalSources = sources;

      const fieldHits: string[] = [];
      const fields: [string, string][] = [
        ['title', doc.title], ['entity', doc.entityName], ['concept', doc.concepts],
        ['narrative', doc.narrative], ['fact', doc.facts], ['file', doc.filesModified],
      ];
      for (const [name, value] of fields) {
        const valueLower = value.toLowerCase();
        if (valueLower === sentenceLiteral || queryTokens.some(t => valueLower.includes(t))) fieldHits.push(name);
      }
      const reasons = labelMatchReasons(fieldHits, mode);

      // Prepend a single evidence-type tag (max 1) ahead of field-match labels.
      // Priority: git evidence > synthesized > core
      // This surfaces WHY this result is notable beyond the query match.
      const isGitEvidence = doc.sourceDetail === 'git-ingest' || doc.source === 'git';
      const isSynthesized = doc.sourceDetail === 'explicit' &&
        // Note: relatedCommits not in MemorixDocument; flag is best-effort from sourceDetail alone.
        // Full synthesized detection is handled in the detail/timeline path where we have the full obs.
        false; // reserved — set explicitly if MemorixDocument gains relatedCommits in future
      const isCore = doc.valueCategory === 'core';

      if (isGitEvidence) {
        entry.matchedFields = ['git evidence', ...reasons];
      } else if (isSynthesized) {
        entry.matchedFields = ['synthesized', ...reasons];
      } else if (isCore) {
        entry.matchedFields = ['core', ...reasons];
      } else {
        entry.matchedFields = reasons;
      }
    };
    // Supplemental rows came from FTS even when the query used vector order.
    for (const doc of lexicalSupplements) explain(doc, 'fulltext');
    for (const hit of results.hits) {
      explain(hit.document as unknown as MemorixDocument, requestMode, 'retrievalSources' in hit ? hit.retrievalSources : undefined);
    }
  }

  // Apply token budget if specified (inspired by MemCP)
  const beforeTokenBudget = entries.length;
  if (options.maxTokens && options.maxTokens > 0) {
    entries = applyTokenBudget(entries, options.maxTokens);
  }

  const diagnostics: SearchDiagnostics = {
    version: '1',
    mode: requestMode,
    rawCandidateCount: results.hits.length,
    candidateCount,
    selectedCount: entries.length,
    omittedCount: Math.max(0, candidateCount - entries.length),
    omittedByTokenBudget: Math.max(0, beforeTokenBudget - entries.length),
    ...(omittedByValidity > 0 ? { omittedByValidity } : {}),
    fallbackUsed,
    ...(fallbackReason ? { fallbackReason } : {}),
    elapsedMs: Math.max(0, Date.now() - searchStartedAt),
  };
  rememberSearchDiagnostics(modeKey, diagnostics);

  const recordAccess = (selected: IndexEntry[]): void => {
    if (options.trackAccess === false || selected.length === 0) return;
    const returnedKeys = new Set(selected.map((entry) => makeEntryKey(entry.projectId, entry.id)));
    const hitDocs = results.hits
      .map((hit) => ({ id: hit.id, doc: hit.document as unknown as MemorixDocument }))
      .filter(({ doc }) => returnedKeys.has(makeEntryKey(doc.projectId, doc.observationId)));
    recordAccessBatch(hitDocs).catch(() => {});
  };

  const derivedViews = getSearchDerivedViews();
  if (fallbackUsed && fallbackReason) {
    derivedViews.embedding = { freshness: 'stale', rebuildStatus: 'failed', failureReason: fallbackReason };
  }
  return { entries, diagnostics, derivedViews, recordAccess };
}

/** Keep the historical array API for SDKs and integrations. */
export async function searchObservations(options: SearchOptions): Promise<IndexEntry[]> {
  const result = await searchObservationsDetailed(options);
  result.recordAccess?.(result.entries);
  return result.entries;
}

/**
 * Get full observation documents by their observation IDs.
 *
 * Progressive Disclosure Layer 3 — adopted from claude-mem.
 */
export async function getObservationsByIds(
  ids: number[],
  projectId?: string,
): Promise<MemorixDocument[]> {
  const database = await getDb();

  // Search for each ID individually and collect results
  const results: MemorixDocument[] = [];

  for (const id of ids) {
    const searchResult = await search(database, {
      term: '',
      includeVectors: true,
      where: {
        observationId: { eq: id },
        ...(projectId ? { projectId } : {}),
      },
      limit: 1,
    });

    if (searchResult.hits.length > 0) {
      results.push(rememberObservationDoc(searchResult.hits[0].document as unknown as MemorixDocument));
    }
  }

  return results;
}

/**
 * Get observations around an anchor for timeline context.
 *
 * Progressive Disclosure Layer 2 — adopted from claude-mem.
 */
export async function getTimeline(
  anchorId: number,
  projectId?: string,
  depthBefore = 3,
  depthAfter = 3,
  reader?: ObservationReader,
): Promise<{ before: IndexEntry[]; anchor: IndexEntry | null; after: IndexEntry[] }> {
  const { ensureFreshIndex, withFreshIndex } = await import('../memory/freshness.js');
  const { getAllObservations } = await import('../memory/observations.js');
  const store = getOptionalObservationStore();
  let sorted: import('../types.js').Observation[];
  if (projectId && store?.timelinePage) {
    await ensureFreshIndex({ loadCorpus: false });
    const anchor = await store.getById(anchorId);
    if (!anchor || anchor.projectId !== projectId || !canReadObservation(anchor, reader)) {
      return { before: [], anchor: null, after: [] };
    }
    const page = store.timelinePage.bind(store);
    const adjacent = (direction: 'before' | 'after', depth: number) => {
      const visible = [];
      let cursor = anchor;
      while (visible.length < depth) {
        const rows = page(cursor, direction, 64);
        for (const row of rows) {
          if (canReadObservation(row, reader)) visible.push(row);
          if (visible.length >= depth) break;
        }
        if (rows.length < 64) break;
        cursor = rows[rows.length - 1];
      }
      return visible;
    };
    sorted = [...adjacent('before', depthBefore).reverse(), anchor, ...adjacent('after', depthAfter)];
  } else {
    const rows = await withFreshIndex(() => getAllObservations());
    sorted = rows.filter(o => (!projectId || o.projectId === projectId) && canReadObservation(o, reader))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
  }
  const anchorIndex = sorted.findIndex(o => o.id === anchorId);
  if (anchorIndex === -1) return { before: [], anchor: null, after: [] };

  const toIndexEntry = (obs: {
    id: number; type: string; title: string; tokens: number; createdAt: string;
    source?: string; sourceDetail?: string; valueCategory?: string; admissionState?: string; visibility?: string;
  }): IndexEntry => {
    const obsType = obs.type as ObservationType;
    return {
      id: obs.id,
      time: formatTime(obs.createdAt),
      type: obsType,
      icon: OBSERVATION_ICONS[obsType] ?? '[UNKNOWN]',
      title: obs.title,
      tokens: obs.tokens,
      source: (obs.source as IndexEntry['source']) || undefined,
      sourceDetail: (obs.sourceDetail as IndexEntry['sourceDetail']) || undefined,
      valueCategory: (obs.valueCategory as IndexEntry['valueCategory']) || undefined,
      admissionState: (obs.admissionState as IndexEntry['admissionState']) || undefined,
      visibility: (obs.visibility as IndexEntry['visibility']) || undefined,
    };
  };

  const before = sorted
    .slice(Math.max(0, anchorIndex - depthBefore), anchorIndex)
    .map(toIndexEntry);

  const after = sorted
    .slice(anchorIndex + 1, anchorIndex + 1 + depthAfter)
    .map(toIndexEntry);

  return {
    before,
    anchor: toIndexEntry(sorted[anchorIndex]),
    after,
  };
}

/**
 * Record access for observations returned in search results.
 * Increments accessCount and updates lastAccessedAt.
 * Inspired by mcp-memory-service's record_access() pattern.
 */
async function recordAccessBatch(hitDocs: { id: string; doc: MemorixDocument }[]): Promise<void> {
  if (hitDocs.length === 0) return;
  const now = new Date().toISOString();
  let database: AnyOrama | null = null;
  try {
    database = await getDb();
  } catch {
    // Access tracking remains available even when the derived index cannot initialize.
  }

  for (const { id, doc } of hitDocs) {
    try {
      const previous = observationAccessStats.get(doc.observationId);
      const nextCount = (previous?.accessCount ?? doc.accessCount ?? 0) + 1;
      observationAccessStats.set(doc.observationId, {
        accessCount: nextCount,
        lastAccessedAt: now,
      });
      if (!database) continue;
      // accessCount and lastAccessedAt are not full-text indexed. Mutating the
      // stored document in place avoids Orama's delete-and-reinsert update(),
      // which would rebuild every indexed field and retokenize CJK text.
      const existing = getByID(database, id) as MemorixDocument | undefined;
      if (!existing) continue;
      existing.accessCount = nextCount;
      existing.lastAccessedAt = now;
    } catch {
      // Best-effort — don't break search if access tracking fails
    }
  }
}

/**
 * Get total observation count, optionally filtered by project.
 */
export async function getObservationCount(projectId?: string): Promise<number> {
  const durableStore = getObservationStore();
  if (durableStore.countAll && durableStore.countByProject) {
    return projectId
      ? durableStore.countByProject(projectId)
      : durableStore.countAll();
  }
  const database = await getDb();
  if (!projectId) {
    return await count(database);
  }
  const results = await search(database, {
    term: '',
    where: { projectId },
    limit: 0,
  });
  return results.count;
}

/**
 * Format ISO date string to compact time display.
 */
function formatTime(isoDate: string): string {
  try {
    const date = new Date(isoDate);
    return date.toLocaleTimeString('en-US', {
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });
  } catch {
    return isoDate;
  }
}
