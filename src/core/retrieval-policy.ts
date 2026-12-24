/**
 * Pure, host-independent retrieval ranking, admission, temporal validity,
 * feedback, and budget policies.
 *
 * Consolidated here from `orama-store.ts` so both direct store queries and
 * `RetrievalFacade` pipelines share one canonical, unit-testable policy source.
 */

import type { IndexEntry, SearchOptions } from '../types.js';
import type { RetrievalExecution } from './retrieval-facade.js';

export interface RetrievalFeedbackState {
  weight: number;
  status: string;
}

/** Pure feedback weight used by retrieval and retention. */
export function feedbackWeightMultiplier(weight: number): number {
  return Math.max(0.35, Math.min(1.4, 0.35 + Math.max(0, Math.min(2, weight)) * 0.525));
}

/** 4-band recency decay multiplier used during observation ranking. */
export function computeRecencyBoost(createdAt: string, nowMs = Date.now()): number {
  const ageDays = Math.max(0, (nowMs - Date.parse(createdAt)) / (1000 * 60 * 60 * 24));
  if (!Number.isFinite(ageDays)) return 1.0;
  if (ageDays < 1) return 1.0;
  if (ageDays < 7) return 0.85;
  if (ageDays < 30) return 0.6;
  return 0.35;
}

/**
 * Evaluate half-open bi-temporal validity interval `[validFrom, validUntil)`
 * at `asOfMs`. Missing/unparseable boundaries are treated as open (-∞ / +∞)
 * so legacy observations remain fully visible.
 */
export function isValidAtTimestamp(
  record: { validFrom?: string; validUntil?: string },
  asOfMs = Date.now(),
): boolean {
  if (record.validFrom) {
    const fromMs = Date.parse(record.validFrom);
    if (Number.isFinite(fromMs) && asOfMs < fromMs) return false;
  }
  if (record.validUntil) {
    const untilMs = Date.parse(record.validUntil);
    if (Number.isFinite(untilMs) && asOfMs >= untilMs) return false;
  }
  return true;
}

/** Apply bi-temporal validity filtering to a retrieval result set with truthful receipt counts. */
export function applyBiTemporalValidity<Views>(
  execution: RetrievalExecution<Views>,
  options: {
    status?: SearchOptions['status'];
    asOf?: string;
    includeExpired?: boolean;
    nowMs?: number;
  },
): RetrievalExecution<Views> {
  const explicitAsOf = options.asOf ? Date.parse(options.asOf) : Number.NaN;
  const hasExplicitAsOf = Number.isFinite(explicitAsOf);
  if (!hasExplicitAsOf && (options.status === 'all' || options.includeExpired === true)) {
    return {
      ...execution,
      receipt: {
        ...execution.receipt,
        omittedByValidity: execution.receipt.omittedByValidity ?? 0,
      },
    };
  }
  const asOfMs = hasExplicitAsOf ? explicitAsOf : (options.nowMs ?? Date.now());
  const entries = execution.entries.filter((entry) => isValidAtTimestamp(entry, asOfMs));
  const newlyOmitted = execution.entries.length - entries.length;
  return {
    ...execution,
    entries,
    receipt: {
      ...execution.receipt,
      selectedCount: entries.length,
      omittedCount: Math.max(0, execution.receipt.candidateCount - entries.length),
      omittedByValidity: (execution.receipt.omittedByValidity ?? 0) + newlyOmitted,
    },
  };
}

/** Prefer qualified/active observations when available; fall back to candidates only when none exist. */
export function applyAdmissionPreference<T extends { admissionState?: string }>(
  entries: readonly T[],
): T[] {
  const preferred = entries.filter(
    (item) => item.admissionState !== 'candidate' && item.admissionState !== 'ephemeral' && item.admissionState !== 'quarantined',
  );
  if (preferred.length > 0) return preferred;
  return entries.filter((item) => item.admissionState !== 'quarantined');
}

/** Demote (never remove) observations already surfaced earlier in the same session. */
export function applySurfacedDemotion<T extends { id: number; score?: number }>(
  entries: readonly T[],
  surfacedIds?: readonly number[],
  penalty = 0.5,
): T[] {
  if (!surfacedIds || surfacedIds.length === 0) return [...entries];
  const surfaced = new Set(surfacedIds);
  return entries
    .map((entry) => (surfaced.has(entry.id) ? { ...entry, score: (entry.score ?? 0) * penalty } : entry))
    .sort((left, right) => (right.score ?? 0) - (left.score ?? 0));
}

/** Filter ranked entries by optional ISO `since` / `until` bounds. */
export function applyTemporalRangeFilter<T extends { rawTime?: string }>(
  entries: readonly T[],
  since?: string,
  until?: string,
): T[] {
  let result = [...entries];
  if (since) {
    const sinceTime = new Date(since).getTime();
    if (!Number.isNaN(sinceTime)) {
      result = result.filter((entry) => (entry.rawTime ? new Date(entry.rawTime).getTime() >= sinceTime : true));
    }
  }
  if (until) {
    const untilTime = new Date(until).getTime();
    if (!Number.isNaN(untilTime)) {
      result = result.filter((entry) => (entry.rawTime ? new Date(entry.rawTime).getTime() <= untilTime : true));
    }
  }
  return result;
}

/**
 * Trim entries to fit within a token budget (always preserves at least 1 top hit
 * so a single large high-relevance entry never turns into an empty result).
 */
export function applyTokenBudget(entries: readonly IndexEntry[], maxTokens: number): IndexEntry[] {
  const result: IndexEntry[] = [];
  let tokenSum = 0;
  for (const entry of entries) {
    if (result.length > 0 && tokenSum + entry.tokens > maxTokens) break;
    result.push(entry);
    tokenSum += entry.tokens;
  }
  return result;
}

/** Apply project feedback to one result set and keep its receipt truthful. */
export function applyRetrievalFeedback<Views>(
  execution: RetrievalExecution<Views>,
  states: ReadonlyMap<string, RetrievalFeedbackState>,
  status: SearchOptions['status'],
): RetrievalExecution<Views> {
  const scored = execution.entries.map((entry): IndexEntry => {
    const state = states.get(String(entry.id));
    if (!state) return entry;
    return {
      ...entry,
      score: (entry.score ?? 0) * feedbackWeightMultiplier(state.weight),
      feedbackWeight: state.weight,
      feedbackStatus: state.status as IndexEntry['feedbackStatus'],
    };
  });
  const entries = scored.filter((entry) => entry.feedbackStatus !== 'archived' || status === 'all');
  // The incoming order may combine incomparable vector and lexical scores.
  // Uniform feedback cannot change relative relevance, so keep that order.
  const multipliers = new Set(entries.map(entry =>
    entry.feedbackWeight === undefined ? 1 : feedbackWeightMultiplier(entry.feedbackWeight)));
  if (multipliers.size > 1) {
    entries.sort((left, right) => (right.score ?? 0) - (left.score ?? 0));
  }
  const omittedByFeedback = scored.length - entries.length;
  return {
    ...execution,
    entries,
    receipt: {
      ...execution.receipt,
      selectedCount: entries.length,
      omittedCount: Math.max(0, execution.receipt.candidateCount - entries.length),
      omittedByFeedback,
    },
  };
}
