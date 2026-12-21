import { createHash, randomUUID } from 'node:crypto';
import type { ObservationStatus } from '../types.js';

export type MemoryFeedbackSignal =
  | 'user-correction'
  | 'verification-success'
  | 'verification-failure'
  | 'code-change'
  | 'used'
  | 'not-used'
  | 'code-conflict'
  | 'strengthen'
  | 'weaken'
  | 'revoke';

export interface MemoryFeedbackEvent {
  signal: MemoryFeedbackSignal;
  at: string;
  actor?: string;
  note?: string;
  sourceRef?: string;
  targetEventId?: string;
}

export interface FeedbackState {
  weight: number;
  status: ObservationStatus;
  audit: MemoryFeedbackEvent[];
}

export type FeedbackCandidateKind = 'observation' | 'claim' | 'durable-memory' | 'workflow';

export interface PersistedFeedbackEvent extends MemoryFeedbackEvent {
  id: string;
  projectId: string;
  candidateKind: FeedbackCandidateKind;
  candidateId: string;
  delta: number;
}

export const FEEDBACK_DELTAS: Record<Exclude<MemoryFeedbackSignal, 'revoke'>, number> = {
  'user-correction': -0.35,
  'verification-success': 0.25,
  'verification-failure': -0.25,
  'code-change': -0.15,
  used: 0.1,
  'not-used': -0.05,
  'code-conflict': -0.4,
  strengthen: 0.2,
  weaken: -0.2,
};

/** Deterministic feedback reducer used by MCP/CLI adapters and tests. */
export function applyMemoryFeedback(
  current: FeedbackState,
  event: MemoryFeedbackEvent,
): FeedbackState {
  const delta = event.signal === 'revoke' ? 0 : FEEDBACK_DELTAS[event.signal];
  const weight = Math.max(0, Math.min(2, current.weight + delta));
  const status: ObservationStatus = (event.signal === 'code-conflict' || event.signal === 'user-correction' || event.signal === 'weaken') && weight < 0.5
    ? 'archived'
    : current.status;
  return { weight, status, audit: [...current.audit, { ...event }] };
}

export function rowToEvent(row: any): PersistedFeedbackEvent {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    candidateKind: row.candidate_kind,
    candidateId: String(row.candidate_id),
    signal: row.signal,
    ...(row.observed_at ? { at: String(row.observed_at) } : { at: new Date().toISOString() }),
    ...(row.actor ? { actor: String(row.actor) } : {}),
    ...(row.note ? { note: String(row.note) } : {}),
    ...(row.source_ref ? { sourceRef: String(row.source_ref) } : {}),
    ...(row.target_event_id ? { targetEventId: String(row.target_event_id) } : {}),
    delta: Number(row.delta ?? 0),
  };
}

export interface Experience {
  stage: 'unverified' | 'verified' | 'reinforced' | 'held';
  checks: number;
  hold?: MemoryFeedbackSignal;
  ignoredReports: number;
  lastCheckId?: string;
}

// One linear replay per write. Reporting the same check again is audit history,
// even across a contradiction or revocation. It is never a fresh check.
export function replayFeedback(events: PersistedFeedbackEvent[]) {
  const revoked = new Set(events.filter(e => e.signal === 'revoke').map(e => e.targetEventId));
  const seen = new Set<string>();
  let weight = 1;
  let status: ObservationStatus = 'active';
  let manualArchive = false;
  let checks = 0;
  let lastCheckId: string | undefined;
  let ignoredReports = 0;
  let hold: MemoryFeedbackSignal | undefined;
  for (const e of events) {
    const { signal } = e;
    if (signal === 'revoke') continue;
    if (signal === 'verification-success' || signal === 'verification-failure') {
      const key = e.sourceRef?.trim();
      // A failed run cannot subsequently attest its own recovery.
      const contradicted = signal === 'verification-success' && seen.has('verification-failure:' + key);
      if (!key || contradicted || seen.has(signal + ':' + key)) {
        ignoredReports++;
        continue;
      }
      seen.add(signal + ':' + key);
    }
    if (revoked.has(e.id)) continue;
    if (signal === 'verification-success') {
      if (hold) {
        // Restart from neutral. Neither past popularity nor automatic penalties
        // carry across a new check. Explicit demotion stays under manual control.
        if (!manualArchive) {
          status = 'active';
          weight = 1;
        }
        hold = undefined;
      }
      checks++;
      lastCheckId = e.id;
    } else if (signal === 'verification-failure' || signal === 'code-change'
        || signal === 'code-conflict' || signal === 'user-correction') {
      checks = 0;
      lastCheckId = undefined;
      weight = Math.min(1, weight);
      hold = signal;
    } else if (hold && (signal === 'strengthen' || signal === 'used')) {
      continue;
    }
    const next = applyMemoryFeedback({ weight, status, audit: [] }, e);
    if (signal === 'weaken' && next.status === 'archived') manualArchive = true;
    weight = next.weight;
    status = next.status;
  }
  const experience: Experience = {
    stage: hold ? 'held' : checks >= 2 ? 'reinforced' : checks ? 'verified' : 'unverified',
    checks, ignoredReports, ...(lastCheckId ? { lastCheckId } : {}), ...(hold ? { hold } : {}),
  };
  return { weight, status, audit: events, experience };
}

// Hash the persisted fields, so missing optional arrays serialize consistently.
// Timestamps, access counters and lifecycle housekeeping are not new advice.
function contentHash(db: any, project: string, id: string) {
  const row = db.prepare(`
    SELECT entityName, type, title, narrative, facts, filesModified, relatedEntities, executionOutcome, concepts
    FROM observations WHERE projectId = ? AND id = ?
  `).get(project, id);
  return row ? createHash('sha256').update(JSON.stringify(row)).digest('hex') : null;
}

// Called inside the observation writer's transaction, including bulk replacement.
export function reviewEditedObservation(db: any, project: string, id: string, previous: string) {
  const current = contentHash(db, project, id);
  if (!current || previous === current) return;
  db.prepare(`
    INSERT INTO memory_feedback_events
      (id, project_id, candidate_kind, candidate_id, signal, source_ref, delta, observed_at)
    VALUES (?, ?, 'observation', ?, 'code-change', ?, ?, ?)
  `).run(randomUUID(), project, id, 'revision:' + current, FEEDBACK_DELTAS['code-change'], new Date().toISOString());
  projectFeedback(db, project, 'observation', id);
}

// The same projection is used at upgrade and on every append. Hot retrieval
// reads only candidate rows, never the event log or a full observation corpus.
export function projectFeedback(db: any, project: string, kind: string, id: string) {
  const events = db.prepare(`
    SELECT * FROM memory_feedback_events
    WHERE project_id = ? AND candidate_kind = ? AND candidate_id = ?
    ORDER BY observed_at ASC, rowid ASC
  `).all(project, kind, id).map(rowToEvent);
  const state = replayFeedback(events);
  const { weight, status, experience } = state;
  const hash = kind === 'observation' && (experience.checks || experience.hold) ? contentHash(db, project, id) : null;
  db.prepare(`
    INSERT INTO memory_feedback_states (project_id, candidate_kind, candidate_id, weight, lifecycle_status, recall_hold, verified_hash, last_check_id, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, candidate_kind, candidate_id) DO UPDATE SET
      weight = excluded.weight, lifecycle_status = excluded.lifecycle_status,
      recall_hold = excluded.recall_hold, verified_hash = excluded.verified_hash,
      last_check_id = excluded.last_check_id, updated_at = excluded.updated_at
  `).run(project, kind, id, weight, status, experience.hold ?? null, hash, experience.lastCheckId ?? null, new Date().toISOString());
  if (kind === 'observation') {
    db.prepare(`
      UPDATE evidence_cards SET verification = ?, updated_at = ?
      WHERE project_id = ? AND candidate_kind = 'observation' AND candidate_id = ?
    `).run(experience.hold ? 'conflicted' : experience.checks ? 'verified' : 'unverified',
      new Date().toISOString(), project, id);
  }
  return state;
}
