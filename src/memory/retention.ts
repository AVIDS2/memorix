/**
 * Retention & Decay Engine
 *
 * Manages memory relevance over time using exponential decay.
 * Sources:
 *   - mcp-memory-service: ExponentialDecayCalculator (importance × decay × access_boost)
 *   - MemCP: Active → Archive → Purge lifecycle with immunity rules
 *
 * Relevance formula:
 *   score = baseImportance × e^(-ageDays / retentionPeriod) × accessBoost × connectionBoost
 *
 * Immunity: observations with importance=critical, valueCategory=core, accessCount>=3,
 * or tagged "keep"/"pinned" are never auto-archived.
 * High-importance types (gotcha/decision/trade-off/reasoning) retain a long 180-day
 * retention period but are no longer permanently immune — they decay normally.
 */

import type { MemorixDocument, Observation, ObservationReader, ObservationStatus } from '../types.js';
import { getObservationStore } from '../store/obs-store.js';
import { canManageObservation } from './visibility.js';
import { feedbackWeightMultiplier } from './feedback-model.js';

// ── Importance → Retention Period mapping ────────────────────────────

export type ImportanceLevel = 'critical' | 'high' | 'medium' | 'low';

const RETENTION_DAYS: Record<ImportanceLevel, number> = {
  critical: 365,
  high: 180,
  medium: 90,
  low: 30,
};

const BASE_IMPORTANCE: Record<ImportanceLevel, number> = {
  critical: 1.0,
  high: 0.8,
  medium: 0.5,
  low: 0.3,
};

// ── Observation Type → Default Importance ────────────────────────────

const TYPE_IMPORTANCE: Record<string, ImportanceLevel> = {
  gotcha: 'high',
  decision: 'high',
  'trade-off': 'high',
  reasoning: 'high',
  'problem-solution': 'medium',
  'how-it-works': 'medium',
  'what-changed': 'low',
  'why-it-exists': 'medium',
  discovery: 'low',
  'session-request': 'low',
  probe: 'low',
};

/** Per-type retention period overrides (in days). When set, replaces the importance-based base retention. */
const TYPE_RETENTION_OVERRIDE: Partial<Record<string, number>> = {
  probe: 7, // Operational heartbeats: expire after ~7 days regardless of source/valueCategory
};

// ── Immunity ─────────────────────────────────────────────────────────

const PROTECTED_TAGS = new Set(['keep', 'important', 'pinned', 'critical']);
const MIN_ACCESS_FOR_IMMUNITY = 3;

/** Minimum effective retention period in days — prevents extreme multiplier combinations
 *  (e.g. hook × ephemeral = 0.25×) from producing unreasonably short windows. */
const MIN_RETENTION_DAYS = 7;

/**
 * Get retention period multiplier based on sourceDetail.
 * Neutral (1.0) for unknown/undefined sourceDetail — backward-compatible.
 */
function getSourceRetentionMultiplier(doc: MemorixDocument): number {
  if (doc.sourceDetail === 'hook') return 0.5;        // hook auto-captures: half the retention period
  if (doc.sourceDetail === 'git-ingest') return 1.5;  // git-backed truth: extend retention
  return 1.0;                                         // explicit/undefined: neutral
}

/**
 * Get retention period multiplier based on valueCategory.
 * Neutral (1.0) for undefined/contextual — backward-compatible.
 */
function getValueCategoryMultiplier(doc: MemorixDocument): number {
  if (doc.valueCategory === 'ephemeral') return 0.5;  // short-lived context: decay faster
  if (doc.valueCategory === 'core')      return 2.0;  // durable knowledge: extend retention
  return 1.0;                                         // contextual/undefined: neutral
}

/**
 * Compute the effective retention period in days, with floor applied.
 * Combines base retention (from importance/type) with source and valueCategory multipliers.
 */
export function getEffectiveRetentionDays(doc: MemorixDocument): number {
  const typeOverride = TYPE_RETENTION_OVERRIDE[doc.type];
  if (typeOverride !== undefined) {
    // Type-specific override: use the override directly, ignoring importance-based base retention.
    // Source multiplier still applies so that e.g. hook-sourced probes decay even faster.
    // valueCategory multiplier is intentionally excluded for type-override types:
    // probe + core must NOT extend to 14 days -- probe is always short-lived.
    const raw = typeOverride * getSourceRetentionMultiplier(doc);
    return Math.max(MIN_RETENTION_DAYS, raw);
  }
  const importance = getImportanceLevel(doc);
  const raw = RETENTION_DAYS[importance] * getSourceRetentionMultiplier(doc) * getValueCategoryMultiplier(doc);
  return Math.max(MIN_RETENTION_DAYS, raw);
}

/**
 * Check if an observation is immune from archiving/decay.
 * Immune observations maintain a minimum relevance score.
 */
export function isImmune(doc: MemorixDocument): boolean {
  // Probe observations are operational heartbeats -- never immune, regardless of valueCategory or access.
  if (doc.type === 'probe') return false;
  if (doc.feedbackStatus === 'archived') return false;

  // A candidate has not earned durable status. Never let an automatic core
  // classification turn unqualified capture into permanently retained memory.
  if (doc.admissionState === 'candidate' || doc.admissionState === 'ephemeral') return false;

  // formation-classified core memories are immune regardless of type
  if (doc.valueCategory === 'core') return true;

  const importance = getImportanceLevel(doc);
  // Only 'critical' importance grants type-based immunity.
  // 'high' importance types (gotcha/decision/trade-off/reasoning) keep their long
  // 180-day retention period but are no longer permanently immune — this prevents
  // unbounded growth of never-accessed high-type observations.
  if (importance === 'critical') return true;
  if ((doc.accessCount ?? 0) >= MIN_ACCESS_FOR_IMMUNITY) return true;

  const concepts = doc.concepts?.split(', ').map((c) => c.toLowerCase()) ?? [];
  return concepts.some((c) => PROTECTED_TAGS.has(c));
}

/**
 * Return a human-readable reason for why an observation is immune, or null if not immune.
 */
export function getImmunityReason(doc: MemorixDocument): string | null {
  // Probe observations are never immune
  if (doc.type === 'probe') return null;

  // Automatic traces and candidates have not earned durable status. Keep the
  // explanation aligned with isImmune() even when an earlier classifier gave
  // a candidate the core value category.
  if (doc.admissionState === 'candidate' || doc.admissionState === 'ephemeral') return null;

  if (doc.valueCategory === 'core') return 'core valueCategory (formation-classified)';
  const importance = getImportanceLevel(doc);
  if (importance === 'critical') return 'critical importance';
  if ((doc.accessCount ?? 0) >= MIN_ACCESS_FOR_IMMUNITY) return `frequently accessed (${doc.accessCount}×)`;
  const concepts = doc.concepts?.split(', ').map((c) => c.toLowerCase()) ?? [];
  if (concepts.some((c) => PROTECTED_TAGS.has(c))) return 'protected tag';
  return null;
}

// ── Relevance Scoring ────────────────────────────────────────────────

export interface RelevanceScore {
  observationId: number;
  totalScore: number;
  baseImportance: number;
  decayFactor: number;
  accessBoost: number;
  ageDays: number;
  isImmune: boolean;
  feedbackMultiplier: number;
}

/**
 * Get the importance level for an observation based on its type.
 */
export function getImportanceLevel(doc: MemorixDocument): ImportanceLevel {
  return TYPE_IMPORTANCE[doc.type] ?? 'medium';
}

/**
 * Calculate the relevance score for a single observation.
 *
 * Formula (from mcp-memory-service):
 *   score = baseImportance × e^(-ageDays / retentionPeriod) × accessBoost
 *
 * Access boost (from mcp-memory-service):
 *   1 + 0.1 × accessCount (10% boost per access, capped at 2.0)
 */
export function calculateRelevance(
  doc: MemorixDocument,
  referenceTime?: Date,
): RelevanceScore {
  const now = referenceTime ?? new Date();
  const importance = getImportanceLevel(doc);
  const base = BASE_IMPORTANCE[importance];
  const retention = getEffectiveRetentionDays(doc);

  // Age in days
  const createdAt = new Date(doc.createdAt);
  const ageDays = Math.max(0, (now.getTime() - createdAt.getTime()) / (1000 * 60 * 60 * 24));

  // Exponential decay
  const decayFactor = Math.exp(-ageDays / retention);

  // Access boost: 10% per access, capped at 2.0×
  const accessCount = doc.accessCount ?? 0;
  const accessBoost = Math.min(2.0, 1 + 0.1 * accessCount);

  // Legacy memories have no feedback row. Preserve their historical score
  // exactly; only an explicit feedback projection changes relevance.
  const feedbackMultiplier = doc.feedbackWeight === undefined
    ? 1
    : feedbackWeightMultiplier(doc.feedbackWeight);
  let totalScore = base * decayFactor * accessBoost * feedbackMultiplier;

  // Immune observations get minimum 0.5 relevance
  const immune = isImmune(doc);
  if (immune) {
    totalScore = Math.max(totalScore, 0.5);
  }

  return {
    observationId: doc.observationId,
    totalScore,
    baseImportance: base,
    decayFactor,
    accessBoost,
    ageDays,
    isImmune: immune,
    feedbackMultiplier,
  };
}

/**
 * Score and rank observations by relevance.
 * Returns sorted (highest relevance first) with scores.
 */
export function rankByRelevance(
  docs: MemorixDocument[],
  referenceTime?: Date,
): RelevanceScore[] {
  return docs
    .map((doc) => calculateRelevance(doc, referenceTime))
    .sort((a, b) => b.totalScore - a.totalScore);
}

// ── Retention Lifecycle ──────────────────────────────────────────────

export type RetentionZone = 'active' | 'stale' | 'archive-candidate';

/**
 * Classify an observation into a retention zone.
 *
 * Lifecycle (from MemCP):
 *   Active: recently accessed or high importance
 *   Stale: not accessed, beyond 50% of retention period
 *   Archive-candidate: not accessed, beyond 100% of retention period, not immune
 */
export function getRetentionZone(doc: MemorixDocument, referenceTime?: Date): RetentionZone {
  const now = referenceTime ?? new Date();
  if (doc.feedbackStatus === 'archived') return 'archive-candidate';
  const importance = getImportanceLevel(doc);
  const retention = getEffectiveRetentionDays(doc);

  const createdAt = new Date(doc.createdAt);
  const ageDays = (now.getTime() - createdAt.getTime()) / (1000 * 60 * 60 * 24);

  // Recently accessed = active regardless of age
  if (doc.lastAccessedAt) {
    const lastAccess = new Date(doc.lastAccessedAt);
    const daysSinceAccess = (now.getTime() - lastAccess.getTime()) / (1000 * 60 * 60 * 24);
    if (daysSinceAccess < 7) return 'active';
  }

  if (isImmune(doc)) return 'active';
  if (ageDays > retention) return 'archive-candidate';
  if (ageDays > retention * 0.5) return 'stale';
  return 'active';
}

/**
 * Get archive candidates from a list of observations.
 * Returns observations that are beyond their retention period and not immune.
 */
export function getArchiveCandidates(
  docs: MemorixDocument[],
  referenceTime?: Date,
): MemorixDocument[] {
  return docs.filter((doc) => getRetentionZone(doc, referenceTime) === 'archive-candidate');
}

/**
 * Get retention summary statistics.
 */
export function getRetentionSummary(
  docs: MemorixDocument[],
  referenceTime?: Date,
): { active: number; stale: number; archiveCandidates: number; immune: number } {
  let active = 0;
  let stale = 0;
  let archiveCandidates = 0;
  let immune = 0;

  for (const doc of docs) {
    const zone = getRetentionZone(doc, referenceTime);
    if (zone === 'active') active++;
    else if (zone === 'stale') stale++;
    else archiveCandidates++;
    if (isImmune(doc)) immune++;
  }

  return { active, stale, archiveCandidates, immune };
}

// ── Retention Explainability ─────────────────────────────────────────

export interface RetentionExplanation {
  observationId: number;
  importanceLevel: ImportanceLevel;
  baseRetentionDays: number;
  sourceMultiplier: number;
  valueCategoryMultiplier: number;
  effectiveRetentionDays: number;
  zone: RetentionZone;
  immune: boolean;
  /** Human-readable reason for immunity, or null when not immune. */
  immunityReason: string | null;
  ageDays: number;
  /** Short human-readable summary of the retention posture. */
  summary: string;
}

/** Access metadata maintained outside the persisted observation record. */
export type ObservationAccessMap = ReadonlyMap<number, {
  accessCount: number;
  lastAccessedAt: string;
}>;

/**
 * One canonical retention result for a persisted observation.
 *
 * Consumers should use this projection instead of recreating a local decay
 * formula. That keeps the UI, HTTP control plane, and archive worker aligned
 * on the same retention state.
 */
export interface RetentionProjection extends RetentionExplanation {
  relevance: RelevanceScore;
  /** A backwards-compatible 0-10 display value derived from relevance. */
  displayScore: number;
  ageHours: number;
  accessCount: number;
  lastAccessedAt: string;
}

export interface ObservationRetentionProjectionOptions {
  referenceTime?: Date;
  accessMap?: ObservationAccessMap;
  feedback?: { weight: number; status: ObservationStatus };
}

export interface RetentionProjectionSummary {
  active: number;
  stale: number;
  archiveCandidates: number;
  immune: number;
}

/**
 * Produce a structured explanation of why an observation has its current
 * retention posture.  Designed for operator-facing reporting.
 */
export function explainRetention(
  doc: MemorixDocument,
  referenceTime?: Date,
): RetentionExplanation {
  const importance = getImportanceLevel(doc);
  const baseRetention = RETENTION_DAYS[importance];
  const srcMul = getSourceRetentionMultiplier(doc);
  const vcMul = getValueCategoryMultiplier(doc);
  const effective = getEffectiveRetentionDays(doc);
  const zone = getRetentionZone(doc, referenceTime);
  const immuneFlag = isImmune(doc);
  const immunityReason = getImmunityReason(doc);

  const now = referenceTime ?? new Date();
  const ageDays = Math.max(
    0,
    (now.getTime() - new Date(doc.createdAt).getTime()) / (1000 * 60 * 60 * 24),
  );

  // Build a concise human-readable summary
  const parts: string[] = [];
  parts.push(`${importance} importance (${baseRetention}d base)`);
  if (srcMul !== 1.0) parts.push(`source ${srcMul}×`);
  if (vcMul !== 1.0) parts.push(`valueCategory ${vcMul}×`);
  parts.push(`→ ${effective}d effective`);
  if (immuneFlag) {
    parts.push(`immune: ${immunityReason}`);
  } else {
    parts.push(`zone: ${zone}`);
  }

  return {
    observationId: doc.observationId,
    importanceLevel: importance,
    baseRetentionDays: baseRetention,
    sourceMultiplier: srcMul,
    valueCategoryMultiplier: vcMul,
    effectiveRetentionDays: effective,
    zone,
    immune: immuneFlag,
    immunityReason,
    ageDays: Math.round(ageDays),
    // Summary is rendered inside markdown table cells in memorix_retention output,
    // so avoid pipe separators that would split the row into extra columns.
    summary: parts.join(' ; '),
  };
}

/**
 * Convert a stored observation into the search/retention document shape.
 *
 * Observation fields such as concepts are arrays, while the retrieval schema
 * intentionally stores them as strings. Centralising that conversion prevents
 * callers from accidentally feeding raw observations into retention helpers.
 */
export function toRetentionDocument(
  obs: Observation,
  accessMap?: ObservationAccessMap,
  feedback?: { weight: number; status: ObservationStatus },
): MemorixDocument {
  const access = accessMap?.get(obs.id);
  return {
    id: `obs-${obs.id}`,
    observationId: obs.id,
    entityName: obs.entityName,
    type: obs.type,
    title: obs.title,
    narrative: obs.narrative,
    facts: obs.facts.join('\n'),
    filesModified: obs.filesModified.join('\n'),
    concepts: obs.concepts.join(', '),
    tokens: obs.tokens,
    createdAt: obs.createdAt,
    projectId: obs.projectId,
    accessCount: access?.accessCount ?? 0,
    lastAccessedAt: access?.lastAccessedAt ?? '',
    status: obs.status ?? 'active',
    source: obs.source ?? 'agent',
    sourceDetail: obs.sourceDetail ?? '',
    valueCategory: obs.valueCategory ?? '',
    admissionState: obs.admissionState ?? '',
    admissionReason: obs.admissionReason ?? '',
    ...(feedback ? { feedbackWeight: feedback.weight, feedbackStatus: feedback.status } : {}),
  };
}

/** Build the canonical retention result used by every Observation consumer. */
export function projectObservationRetention(
  observation: Observation,
  options: ObservationRetentionProjectionOptions = {},
): RetentionProjection {
  const document = toRetentionDocument(observation, options.accessMap, options.feedback);
  const relevance = calculateRelevance(document, options.referenceTime);
  const explanation = explainRetention(document, options.referenceTime);

  return {
    ...explanation,
    relevance,
    displayScore: Math.round(Math.min(10, relevance.totalScore * 10) * 100) / 100,
    ageHours: Math.round(relevance.ageDays * 24 * 10) / 10,
    accessCount: document.accessCount,
    lastAccessedAt: document.lastAccessedAt,
  };
}

/** Summarise canonical projections without reimplementing retention thresholds. */
export function summarizeRetentionProjections(
  projections: readonly Pick<RetentionProjection, 'zone' | 'immune'>[],
): RetentionProjectionSummary {
  let active = 0;
  let stale = 0;
  let archiveCandidates = 0;
  let immune = 0;

  for (const projection of projections) {
    if (projection.zone === 'active') active++;
    else if (projection.zone === 'stale') stale++;
    else archiveCandidates++;
    if (projection.immune) immune++;
  }

  return { active, stale, archiveCandidates, immune };
}

// ── Auto-Archive ────────────────────────────────────────────────────

export interface ArchiveExpiredBatchOptions {
  projectId: string;
  afterId?: number;
  limit?: number;
  referenceTime?: Date;
  accessMap?: ObservationAccessMap;
  /** Omit only for trusted background maintenance. */
  reader?: ObservationReader;
}

export interface ArchiveExpiredBatchResult {
  archived: number;
  scanned: number;
  nextCursor?: number;
}

async function loadFeedbackStore(dataDir: string): Promise<import('./feedback.js').MemoryFeedbackStore | undefined> {
  try {
    const { MemoryFeedbackStore } = await import('./feedback.js');
    const store = new MemoryFeedbackStore();
    await store.init(dataDir);
    return store;
  } catch {
    // Pre-1.8 databases or degraded SQLite installations keep the legacy
    // retention behavior until the feedback projection is available.
    return undefined;
  }
}

/**
 * Archive one bounded page of a project's active memories. The caller owns the
 * cursor, which makes the operation safe to run from a durable maintenance job.
 */
export async function archiveExpiredBatch(
  projectDir: string,
  options: ArchiveExpiredBatchOptions,
): Promise<ArchiveExpiredBatchResult> {
  const store = getObservationStore();
  const limit = Math.min(500, Math.max(1, Math.floor(options.limit ?? 100)));
  const afterId = Math.max(0, Math.floor(options.afterId ?? 0));
  const page = await store.loadByProject(options.projectId, {
    status: 'active',
    afterId,
    limit: limit + 1,
  });
  const feedback = await loadFeedbackStore(projectDir);
  const hasMore = page.length > limit;
  const scanned = hasMore ? page.slice(0, limit) : page;
  const candidateIds = scanned
    .filter((observation) => !options.reader || canManageObservation(observation, options.reader))
    .filter((observation) => projectObservationRetention(observation, {
      accessMap: options.accessMap,
      referenceTime: options.referenceTime,
      ...(feedback ? { feedback: feedback.getState(options.projectId, 'observation', String(observation.id)) } : {}),
    }).zone === 'archive-candidate')
    .map((observation) => observation.id);

  const archived = candidateIds.length === 0
    ? 0
    : await store.atomic(async (tx) => {
      const updates = await Promise.all(
        candidateIds.map((id) => tx.setStatus(id, 'archived', 'active')),
      );
      const changedIds = candidateIds.filter((_, index) => updates[index]);
      await Promise.all(changedIds.map((id) => tx.enqueueMaintenanceJob?.({
        projectId: options.projectId,
        kind: 'observation-project',
        dedupeKey: `observation-project:${id}`,
        payload: { observationId: id },
      })));
      return changedIds.length;
    });

  const nextCursor = hasMore && scanned.length > 0
    ? scanned[scanned.length - 1].id
    : undefined;
  return nextCursor === undefined
    ? { archived, scanned: scanned.length }
    : { archived, scanned: scanned.length, nextCursor };
}

/**
 * Archive expired observations by setting status='archived' in-place.
 *
 * Phase 2 change: instead of moving observations to a separate
 * observations.archived.json file, we update their status in the
 * canonical store (SQLite or JSON). This eliminates the separate
 * archive file and keeps all observation data in one place.
 *
 * Returns the count of archived observations.
 */
export async function archiveExpired(
  projectDir: string,
  referenceTime?: Date,
  accessMap?: ObservationAccessMap,
  projectId?: string,
  reader?: ObservationReader,
): Promise<{ archived: number; remaining: number }> {
  const store = getObservationStore();
  if (projectId) {
    let afterId: number | undefined;
    let archived = 0;
    do {
      const batch = await archiveExpiredBatch(projectDir, {
        projectId,
        afterId,
        referenceTime,
        accessMap,
        reader,
      });
      archived += batch.archived;
      afterId = batch.nextCursor;
    } while (afterId !== undefined);

    const remainingObservations = await store.loadByProject(projectId, { status: 'active' });
    const remaining = reader
      ? remainingObservations.filter((observation) => canManageObservation(observation, reader)).length
      : remainingObservations.length;
    return { archived, remaining };
  }

  const feedback = await loadFeedbackStore(projectDir);
  return await store.atomic(async (tx) => {
    const allObs = await tx.loadAll();

    // Only consider active observations for archiving
    const activeObs = allObs.filter((observation) =>
      (observation.status ?? 'active') === 'active' &&
      (!projectId || observation.projectId === projectId),
    );
    const archivedTargets: Array<{ id: number; projectId: string }> = [];

    for (const obs of activeObs) {
      const retention = projectObservationRetention(obs, {
        accessMap,
        referenceTime,
        ...(feedback ? { feedback: feedback.getState(obs.projectId, 'observation', String(obs.id)) } : {}),
      });
      if (retention.zone === 'archive-candidate') {
        archivedTargets.push({ id: obs.id, projectId: obs.projectId });
      }
    }

    if (archivedTargets.length === 0) {
      return { archived: 0, remaining: activeObs.length };
    }

    const updates = await Promise.all(archivedTargets.map((item) => tx.setStatus(item.id, 'archived', 'active')));
    const changed = archivedTargets.filter((_, index) => updates[index]);
    await Promise.all(changed.map((item) => tx.enqueueMaintenanceJob?.({
      projectId: item.projectId,
      kind: 'observation-project',
      dedupeKey: `observation-project:${item.id}`,
      payload: { observationId: item.id },
    })));
    const archived = changed.length;

    return { archived, remaining: activeObs.length - archived };
  });
}
