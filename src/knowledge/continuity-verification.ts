import { observationIdFromRef } from '../core/observation-ref.js';
import { isValidAtTimestamp } from '../core/retrieval-policy.js';
import type { MemoryFeedbackStore } from '../memory/feedback.js';
import { currentSourcePin, sourceDigest } from '../store/source-policy.js';
import type { TaskContinuityEvent, TaskContinuityVerification } from './task-continuity.js';

export function conditionDigest(conditions?: string): string | undefined {
  if (conditions === undefined) return;
  const value = conditions.trim();
  if (!value || value.length > 200) throw new Error('Conditions must be a nonempty label of at most 200 characters.');
  return sourceDigest(value);
}

/** Typed observation receipts opt a check into the same source and feedback policy as MemCode. */
export function verificationBinding(
  db: any, feedback: MemoryFeedbackStore, projectId: string, root: string | undefined,
  refs: (string | undefined)[],
): string | undefined {
  const pins: string[] = [];
  for (const ref of refs) {
    if (!ref?.startsWith('obs:')) continue;
    const id = observationIdFromRef(projectId, ref);
    const row = db.prepare(`
      SELECT c.id AS card, o.validFrom, o.validUntil
      FROM observations o JOIN evidence_cards c
        ON c.project_id = o.projectId AND c.candidate_id = ? AND c.candidate_kind = 'observation'
      LEFT JOIN memory_feedback_states s
        ON s.project_id = o.projectId AND s.candidate_id = ? AND s.candidate_kind = 'observation'
      WHERE o.projectId = ? AND o.id = ? AND COALESCE(o.visibility, 'project') = 'project'
        AND o.status = 'active' AND o.supersededBy IS NULL
        AND COALESCE(o.admissionState, 'qualified') = 'qualified'
        AND COALESCE(o.valueCategory, '') <> 'ephemeral'
        AND COALESCE(s.lifecycle_status, 'active') <> 'archived'
    `).get(id, id, projectId, id);
    const pin = row && currentSourcePin(db, projectId, row.card);
    if (!pin || !isValidAtTimestamp(row) || feedback.recallHold(projectId, id, root)) {
      throw new Error('Referenced verification requires current, pinned, project-visible evidence.');
    }
    pins.push(pin.id);
  }
  return pins.length ? sourceDigest(JSON.stringify(pins)) : undefined;
}

/** The audit ledger retains each condition separately. Move refreshed obligations to the end. */
export function latestVerifications(events: TaskContinuityEvent[]): TaskContinuityVerification[] {
  const latest = new Map<string, TaskContinuityVerification>();
  const failures = new Map<string, string>();
  for (const event of events) {
    if (event.kind !== 'verification') continue;
    const key = JSON.stringify([event.itemKey ?? null, event.itemKey ? null : event.id, event.conditionHash]);
    const status = event.status as TaskContinuityVerification['status'] | undefined;
    const recoveredFrom = status === 'passed' ? failures.get(key) : undefined;
    if (status === 'failed') failures.set(key, event.id);
    if (status === 'passed') failures.delete(key);
    latest.delete(key);
    latest.set(key, {
      id: event.itemKey ?? event.id, eventId: event.id, content: event.content,
      status: status ?? 'pending', evidenceRefs: event.evidenceRefs,
      ...(event.sourceRef ? { sourceRef: event.sourceRef } : {}),
      ...(event.conditionHash ? { conditionHash: event.conditionHash } : {}),
      ...(event.sourceBinding ? { sourceBinding: event.sourceBinding } : {}),
      ...(recoveredFrom ? { recoveredFrom } : {}),
    });
  }
  return [...latest.values()];
}

export function applicableVerifications(
  checks: TaskContinuityVerification[], conditions: string | undefined,
  binding: (refs: (string | undefined)[]) => string | undefined,
): TaskContinuityVerification[] {
  const hash = conditionDigest(conditions);
  const matched = new Set(checks.filter(check => check.conditionHash === hash).map(check => check.id));
  const omitted = new Set<string | undefined>();
  const result: TaskContinuityVerification[] = [];
  for (const check of checks) {
    if (check.conditionHash !== hash) {
      if (!matched.has(check.id)) omitted.add(check.id);
      continue;
    }
    if (!hash && (check.status === 'failed' || check.status === 'environment-blocked')) {
      omitted.add(check.id);
      continue;
    }
    try {
      if (binding([check.sourceRef, ...check.evidenceRefs]) === check.sourceBinding) {
        result.push(check);
        continue;
      }
    } catch {
      // A withdrawn source or an unavailable store cannot authorize reuse.
    }
    omitted.add(check.id);
  }
  if (omitted.size) result.push({
    status: 'pending', evidenceRefs: [],
    content: 'Recheck ' + omitted.size + ' verification(s) under current conditions and reviewed sources.',
  });
  return result;
}
