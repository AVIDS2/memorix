/** Offline planning only. Caller supplies a reviewed mapping and independently
 * resolved registry subjects. Neither is accepted from a remote client. */
import { createHash } from 'node:crypto';
import type { LongTermMemory, LongTermMemoryEvent, LongTermMemoryEvidence } from '../memory/long-term-types.js';

export interface ClaimRecord {
  source: string;
  memory: LongTermMemory;
  evidence: LongTermMemoryEvidence[];
  events: LongTermMemoryEvent[];
}
export interface ClaimSubject {
  accountId: string;
  personId: string;
  ownerId: string;
  projects: string[];
}
export interface ClaimReview {
  owners: Array<{ source: string; legacyOwner: string; accountId: string; personId: string; confirmed: boolean }>;
  /** Each group is the complete set of reviewed record digests, not a title or a similarity score. */
  duplicates?: string[][];
  /** Explicitly retired sources or operator exclusions, pinned to a version. */
  excluded?: string[];
}
export interface ClaimReceipt {
  key: string;
  digest: string;
  version: string;
  ownerId: string;
  targetId: string;
}
type Decision = 'new' | 'duplicate' | 'replay' | 'unclaimed' | 'conflict' | 'excluded';
export interface ClaimRow {
  key: string;
  digest: string;
  version: string;
  decision: Decision;
  ownerId?: string;
  primary?: string;
}

export function claimDigest(value: unknown): string {
  const json = JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
  return createHash('sha256').update(json).digest('hex');
}

export const claimKey = (source: string, id: string) => claimDigest([source, id]);

export function hasLineage(record: ClaimRecord): boolean {
  const { memory, events } = record;
  let state: LongTermMemory['state'] | undefined;
  for (const change of events) {
    if (!['created', 'qualified', 'approved', 'archived', 'superseded'].includes(change.kind) ||
        !Number.isFinite(Date.parse(change.createdAt)) || new Date(change.createdAt).toISOString() !== change.createdAt) return false;
    if (change.memoryId !== memory.id || change.fromState !== state ||
        change.toState !== (change.kind === 'created' ? 'candidate' : change.kind)) return false;
    if (!state && change.kind !== 'created') return false;
    if (state && (change.kind === 'created' || state === 'archived' || state === 'superseded')) return false;
    if (change.kind === 'qualified' && state !== 'candidate') return false;
    if (change.kind === 'approved' && state !== 'qualified') return false;
    state = change.toState;
  }
  const time = (kind: LongTermMemoryEvent['kind']) => events.find(e => e.kind === kind)?.createdAt;
  return !!state && state === memory.state && (state === 'superseded') === !!memory.supersededBy &&
    memory.createdAt === time('created') && memory.updatedAt === events.at(-1)?.createdAt &&
    memory.qualifiedAt === time('qualified') && memory.approvedAt === time('approved') &&
    memory.archivedAt === time('archived') &&
    (!memory.lastValidatedAt || memory.lastValidatedAt === (memory.approvedAt ?? memory.qualifiedAt));
}

function eligibility({ memory: m, evidence }: ClaimRecord): boolean {
  const [e] = evidence;
  return m.scope === 'user' && m.origin === 'manual' && evidence.length === 1 &&
    e.memoryId === m.id && e.kind === 'user' && e.relation === 'user-confirmed' && e.referenceId === m.ownerId;
}

function meaning(m: LongTermMemory) {
  // Compare lifecycle *after* grouping. Otherwise a withdrawn copy could
  // silently return through a device that still considers it active.
  const project = m.portability === 'project-bound' ? m.originProjectId : null;
  return claimDigest([project, m.portability, m.kind, m.title, m.content, m.facts, m.tags, m.applicability]);
}

export function planPersonalClaims(
  records: ClaimRecord[], review: ClaimReview, subjects: ClaimSubject[], previous: ClaimReceipt[] = [],
  enrolled?: LongTermMemory[],
) {
  const prior = new Map(previous.map(r => [r.key, r]));
  if (prior.size !== previous.length) throw new Error('Ambiguous import ledger.');
  const retired = new Set(review.excluded);
  const mappings = new Map<string, ClaimReview['owners']>();
  for (const owner of review.owners) {
    if (owner.confirmed !== true) continue;
    const key = claimDigest([owner.source, owner.legacyOwner]);
    const entries = mappings.get(key) ?? [];
    entries.push(owner);
    mappings.set(key, entries);
  }
  const subjectIndex = new Map<string, ClaimSubject[]>();
  const ownerCounts = new Map<string, number>();
  const projects = new Map<ClaimSubject, Set<string>>();
  for (const subject of subjects) {
    const key = claimDigest([subject.accountId, subject.personId]);
    const entries = subjectIndex.get(key) ?? [];
    entries.push(subject);
    subjectIndex.set(key, entries);
    ownerCounts.set(subject.ownerId, (ownerCounts.get(subject.ownerId) ?? 0) + 1);
    projects.set(subject, new Set(subject.projects));
  }
  const existing = new Map<string, Set<string>>();
  const enrolledById = new Map<string, LongTermMemory>();
  for (const memory of enrolled ?? []) {
    if (enrolledById.has(memory.id)) throw new Error('Ambiguous enrolled memory.');
    enrolledById.set(memory.id, memory);
    const bucket = claimDigest([memory.ownerId, meaning(memory)]);
    const ids = existing.get(bucket) ?? new Set<string>();
    ids.add(memory.id);
    existing.set(bucket, ids);
  }
  const inputs = new Map<string, ClaimRecord>();
  const rows = new Map<string, ClaimRow>();
  const groups = new Map<string, ClaimRow[]>();
  for (const record of records) {
    const { source, memory: m } = record;
    const key = claimKey(source, m.id);
    if (!source.trim() || !m.id || !m.ownerId || !m.updatedAt || inputs.has(key)) throw new Error('Ambiguous source record.');
    inputs.set(key, record);
    const row: ClaimRow = { key, digest: claimDigest(record), version: m.updatedAt, decision: 'conflict' };
    rows.set(key, row);
    const found = prior.get(key);
    if (found && (found.digest !== row.digest || found.version !== row.version)) continue;
    if (retired.has(row.digest) || !eligibility(record)) {
      if (!found) row.decision = 'excluded';
      continue;
    }
    const matches = mappings.get(claimDigest([source, m.ownerId])) ?? [];
    if (!matches.length) { row.decision = found ? 'conflict' : 'unclaimed'; continue; }
    const [owner] = matches;
    if (matches.some(o => o.accountId !== owner.accountId || o.personId !== owner.personId)) continue;
    const resolved = subjectIndex.get(claimDigest([owner.accountId, owner.personId])) ?? [];
    const [target] = resolved;
    if (resolved.length !== 1 || !target.ownerId || !projects.get(target)!.has(m.originProjectId) ||
        ownerCounts.get(target.ownerId) !== 1 ||
        (found && found.ownerId !== target.ownerId) || !hasLineage(record)) continue;
    row.ownerId = target.ownerId;
    row.decision = found ? 'replay' : 'new';
    const bucket = claimDigest([target.ownerId, meaning(m)]);
    const group = groups.get(bucket) ?? [];
    group.push(row);
    groups.set(bucket, group);
  }

  // Explicit review is required even for exact matches from two devices.
  const approvals = (review.duplicates ?? []).map(set => [...set].sort());
  const approvalsByDigest = new Map<string, Set<number>>();
  approvals.forEach((approval, index) => {
    for (const digest of approval) {
      const indices = approvalsByDigest.get(digest) ?? new Set<number>();
      indices.add(index);
      approvalsByDigest.set(digest, indices);
    }
  });
  for (const [bucket, group] of groups) {
    const members = group.map(r => r.digest).sort();
    const indices = new Set<number>();
    for (const digest of members) for (const index of approvalsByDigest.get(digest) ?? []) indices.add(index);
    const approvalsHere = [...indices].map(index => approvals[index]);
    const saved = group.filter(r => prior.has(r.key));
    const linked = new Set(saved.map(r => prior.get(r.key)!.targetId));
    // When a current inventory is supplied, a receipt alone does not authorize
    // attaching an old active copy to a missing or changed target.
    if (enrolled !== undefined && saved.some(row => {
      const target = enrolledById.get(prior.get(row.key)!.targetId);
      const { source, memory } = inputs.get(row.key)!;
      const successor = memory.supersededBy && prior.get(claimKey(source, memory.supersededBy))?.targetId;
      return !target || target.ownerId !== row.ownerId || target.state !== memory.state ||
        (memory.supersededBy && !successor) || target.supersededBy !== successor || meaning(target) !== meaning(memory);
    })) {
      for (const row of group) row.decision = 'conflict';
      continue;
    }
    // A later device may arrive in its own batch. Require the enrolled
    // source in the same review before attaching another reference.
    if ([...(existing.get(bucket) ?? [])].some(id => !linked.has(id))) {
      for (const row of group) row.decision = 'conflict';
      continue;
    }
    if (group.length === 1 && !approvalsHere.length) continue;
    const approved = approvalsHere.length === 1 && claimDigest(approvalsHere[0]) === claimDigest(members);
    const states = new Set(group.map(r => inputs.get(r.key)!.memory.state));
    // A destination must map back to a single original lifecycle in each legacy profile.
    const profiles = new Set(group.map(r => {
      const item = inputs.get(r.key)!;
      return claimDigest([item.source, item.memory.ownerId]);
    }));
    if (profiles.size !== group.length || states.size !== 1 || linked.size > 1 || (!approved && saved.length !== group.length) ||
        (group.length > 1 && group.some(r => inputs.get(r.key)!.memory.supersededBy))) {
      for (const row of group) row.decision = 'conflict';
      continue;
    }
    const [primary] = (saved.length ? saved : group).sort((a, b) => a.key.localeCompare(b.key));
    for (const row of group) {
      if (row !== primary && row.decision === 'new') {
        row.decision = 'duplicate';
        row.primary = primary.key;
      }
    }
  }

  // A replacement is an ID edge in the original library, not a title match.
  const checked = new Map<string, boolean>();
  for (const row of rows.values()) {
    if (!row.ownerId || row.decision === 'conflict') continue;
    const seen = new Set<string>();
    let current = inputs.get(row.key)!;
    let currentKey = row.key;
    let valid = true;
    while (current.memory.supersededBy) {
      if (seen.has(currentKey)) { valid = false; break; }
      if (checked.has(currentKey)) { valid = checked.get(currentKey)!; break; }
      seen.add(currentKey);
      const nextKey = claimKey(current.source, current.memory.supersededBy);
      const next = rows.get(nextKey), target = inputs.get(nextKey)?.memory;
      if (!next || !target || seen.has(nextKey) || next.ownerId !== row.ownerId ||
          next.decision === 'conflict' || target.ownerId !== current.memory.ownerId ||
          target.portability !== current.memory.portability ||
          (target.portability === 'project-bound' && target.originProjectId !== current.memory.originProjectId) ||
          target.state === 'candidate') {
        valid = false;
        break;
      }
      currentKey = nextKey;
      current = inputs.get(nextKey)!;
    }
    for (const key of seen) checked.set(key, valid);
    if (!valid) row.decision = 'conflict';
  }
  const ordered = [...rows.values()].sort((a, b) => a.key.localeCompare(b.key));
  const counts: Record<Decision, number> = { new: 0, duplicate: 0, replay: 0, unclaimed: 0, conflict: 0, excluded: 0 };
  for (const row of ordered) counts[row.decision]++;
  return { rows: ordered, counts, digest: claimDigest(ordered) };
}
