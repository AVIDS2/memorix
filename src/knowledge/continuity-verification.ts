import { observationIdFromRef } from '../core/observation-ref.js';
import type { MemoryFeedbackStore } from '../memory/feedback.js';
import { currentSourcePin, sourceDigest } from '../store/source-policy.js';
import type { TaskContinuityEvent, TaskContinuityVerification } from './task-continuity.js';

export function conditionDigest(conditions?: string): string | undefined {
  if (conditions === undefined) return;
  const value = conditions.trim();
  if (!value || value.length > 200) throw new Error('Conditions must be a nonempty label of at most 200 characters.');
  return sourceDigest(value);
}

/** History can show stale evidence, but must never disclose a private or deleted source. */
export function hiddenContinuityEvents(db: any, projectId: string, events: TaskContinuityEvent[]): Set<string> {
  const hidden = new Set<string>();
  const visible = new Map<string, boolean>();
  for (const event of events) {
    if (event.invalidEvidence) {
      hidden.add(event.id);
      continue;
    }
    for (const ref of [event.sourceRef, ...event.evidenceRefs]) {
      if (!ref?.startsWith('obs:')) continue;
      if (!visible.has(ref)) {
        try {
          const id = observationIdFromRef(projectId, ref);
          visible.set(ref, !!db.prepare(`
            SELECT 1 FROM observations WHERE projectId = ? AND id = ?
              AND COALESCE(visibility, 'project') = 'project'
          `).get(projectId, id));
        } catch {
          visible.set(ref, false);
        }
      }
      if (!visible.get(ref)) {
        hidden.add(event.id);
        break;
      }
    }
  }
  return hidden;
}

/** Typed observation receipts opt a ledger entry into the same source policy as MemCode. */
export function continuityBinding(
  db: any, feedback: MemoryFeedbackStore, projectId: string, root: string | undefined,
  refs: (string | undefined)[], checked = new Map<string, string | null>(),
): string | undefined {
  const pins: string[] = [];
  for (const ref of refs) {
    if (!ref?.startsWith('obs:')) continue;
    if (!checked.has(ref)) {
      const id = observationIdFromRef(projectId, ref);
      const row = db.prepare(`
        SELECT id FROM evidence_cards
        WHERE project_id = ? AND candidate_id = ? AND candidate_kind = 'observation'
      `).get(projectId, id);
      const pin = row && currentSourcePin(db, projectId, row.id);
      checked.set(ref, pin && feedback.currentProjectObservation(projectId, id, root) ? pin.id : null);
    }
    const pinId = checked.get(ref);
    if (!pinId) throw new Error('Referenced continuity entry requires current, pinned, project-visible evidence.');
    pins.push(pinId);
  }
  return pins.length ? sourceDigest(JSON.stringify(pins)) : undefined;
}

/** The audit ledger retains each condition separately. Move refreshed obligations to the end. */
export function latestVerifications(events: TaskContinuityEvent[]): TaskContinuityVerification[] {
  const latest = new Map<string, TaskContinuityVerification>();
  const failures = new Map<string, TaskContinuityEvent>();
  for (const event of events) {
    if (event.kind !== 'verification') continue;
    const key = JSON.stringify([event.itemKey ?? null, event.itemKey ? null : event.id, event.conditionHash]);
    const status = event.status as TaskContinuityVerification['status'] | undefined;
    const failure = failures.get(key);
    const recoveredFrom = status === 'passed' && failure?.sourceBinding === event.sourceBinding ? failure?.id : undefined;
    if (status === 'failed') failures.set(key, event);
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
  checks: TaskContinuityVerification[], hash: string | undefined,
  binding: (refs: (string | undefined)[]) => string | undefined,
): TaskContinuityVerification[] {
  // Once an obligation distinguishes environments, no generic legacy entry
  // for that ID can answer an unscoped request.
  const scoped = new Set(checks.filter(check => check.conditionHash).map(check => check.id));
  const matched = new Set(checks.filter(check => check.conditionHash === hash).map(check => check.id));
  const omitted = new Set<string | undefined>();
  const result: TaskContinuityVerification[] = [];
  for (const check of checks) {
    if (check.conditionHash !== hash) {
      if (!matched.has(check.id)) omitted.add(check.id);
      continue;
    }
    if (!hash && (scoped.has(check.id) || check.status === 'failed' || check.status === 'environment-blocked')) {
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
