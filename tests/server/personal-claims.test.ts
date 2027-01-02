import { describe, expect, it } from 'vitest';
import { claimDigest, claimKey, planPersonalClaims, type ClaimRecord, type ClaimReview, type ClaimSubject } from '../../src/remote/personal-claims.js';

const at = '2026-01-01T00:00:00.000Z';
function record(n: number): ClaimRecord {
  const id = `record-${n}`, ownerId = `legacy-${n}`;
  return {
    source: `device-${n}`,
    memory: { id, ownerId, originProjectId: 'project', scope: 'user', kind: 'semantic', state: 'qualified',
      portability: 'portable', title: 'Preference', content: 'Concise answers', facts: [], tags: [],
      origin: 'manual', createdAt: at, updatedAt: at, qualifiedAt: at, accessCount: 0 },
    evidence: [{ id: `e-${n}`, memoryId: id, kind: 'user', referenceId: ownerId, relation: 'user-confirmed', createdAt: at }],
    events: [
      { id: `created-${n}`, memoryId: id, kind: 'created', toState: 'candidate', createdAt: at },
      { id: `qualified-${n}`, memoryId: id, kind: 'qualified', fromState: 'candidate', toState: 'qualified', createdAt: at },
    ],
  };
}
const subjects: ClaimSubject[] = [
  { accountId: 'account-a', personId: 'person-a', ownerId: 'cloud-a', projects: ['project'] },
  { accountId: 'account-b', personId: 'person-b', ownerId: 'cloud-b', projects: ['project'] },
];
const mapping = (r: ClaimRecord, person = 'a') => ({ source: r.source, legacyOwner: r.memory.ownerId,
  accountId: `account-${person}`, personId: `person-${person}`, confirmed: true });
const reviewFor = (...records: ClaimRecord[]): ClaimReview => ({ owners: records.map(r => mapping(r)) });

describe('personal claim planning', () => {
  it('requires approval of the complete duplicate group and is order independent', () => {
    const records = [record(1), record(2), record(3)], review = reviewFor(...records);
    const pending = planPersonalClaims(records, review, subjects);
    expect(pending.counts.conflict).toBe(3);
    const incomplete = { ...review, duplicates: [pending.rows.slice(0, 2).map(r => r.digest)] };
    expect(planPersonalClaims(records, incomplete, subjects).counts.duplicate).toBe(0);
    const approved = { ...review, duplicates: [pending.rows.map(r => r.digest)] };
    const result = planPersonalClaims(records, approved, subjects);
    expect(result.counts).toMatchObject({ new: 1, duplicate: 2, conflict: 0 });
    expect(planPersonalClaims([...records].reverse(), approved, subjects)).toEqual(result);
  });

  it('keeps separate people separate and never merges by title alone', () => {
    const a = record(1), b = record(2), c = record(3);
    c.memory.content = 'Detailed answers';
    const review = { owners: [mapping(a), mapping(b, 'b'), mapping(c)] };
    expect(planPersonalClaims([a, b, c], review, subjects).counts).toMatchObject({ new: 3, duplicate: 0 });
  });

  it('refuses ambiguous mappings, missing confirmation and invalid sources', () => {
    const a = record(1);
    expect(planPersonalClaims([a], { owners: [] }, subjects).counts.unclaimed).toBe(1);
    expect(planPersonalClaims([a], { owners: [{ ...mapping(a), confirmed: 'false' as unknown as boolean }] }, subjects).counts.unclaimed).toBe(1);
    expect(planPersonalClaims([a], { owners: [mapping(a), mapping(a, 'b')] }, subjects).counts.conflict).toBe(1);
    const bad = structuredClone(a); bad.source = '  ';
    expect(() => planPersonalClaims([bad], reviewFor(a), subjects)).toThrow();
    expect(() => planPersonalClaims([a, a], reviewFor(a), subjects)).toThrow();
  });

  it('rejects equal content in different states even with approval', () => {
    const a = record(1), b = record(2);
    b.memory.state = 'archived'; b.memory.archivedAt = at;
    b.events.push({ id: 'archive', memoryId: b.memory.id,
      kind: 'archived', fromState: 'qualified', toState: 'archived', createdAt: at });
    const review = reviewFor(a, b), first = planPersonalClaims([a, b], review, subjects);
    expect(planPersonalClaims([a, b], { ...review, duplicates: [first.rows.map(r => r.digest)] }, subjects).counts.conflict).toBe(2);
    const invalid = record(3); invalid.events[1].fromState = 'approved';
    expect(planPersonalClaims([invalid], reviewFor(invalid), subjects).counts.conflict).toBe(1);
  });

  it('rejects replacement cycles and edges crossing source or owner boundaries', () => {
    const a = record(1), b = record(2);
    b.source = a.source; b.memory.ownerId = a.memory.ownerId; b.evidence[0].referenceId = a.memory.ownerId;
    for (const [current, next] of [[a, b], [b, a]] as const) {
      current.memory.state = 'superseded'; current.memory.supersededBy = next.memory.id;
      current.events.push({ id: `s-${current.memory.id}`, memoryId: current.memory.id, kind: 'superseded', fromState: 'qualified', toState: 'superseded', createdAt: at });
    }
    expect(planPersonalClaims([a, b], reviewFor(a), subjects).counts.conflict).toBe(2);
    b.source = 'other-device'; b.memory.state = 'qualified'; b.memory.supersededBy = undefined; b.events.pop();
    expect(planPersonalClaims([a, b], reviewFor(a, b), subjects).rows.find(r => r.key === claimKey(a.source, a.memory.id))?.decision).toBe('conflict');
  });

  it('replays only the exact version and isolates pre-existing or excluded items', () => {
    const a = record(1), review = reviewFor(a), first = planPersonalClaims([a], review, subjects).rows[0];
    const prior = [{ key: first.key, version: first.version, digest: first.digest, targetId: 'existing', ownerId: 'cloud-a' }];
    expect(planPersonalClaims([a], review, subjects, prior).counts.replay).toBe(1);
    const changed = structuredClone(a); changed.memory.content = 'Changed';
    expect(planPersonalClaims([changed], review, subjects, prior).counts.conflict).toBe(1);
    expect(planPersonalClaims([a], { ...review, excluded: [claimDigest(a)] }, subjects).counts.excluded).toBe(1);
    const enrolled = { ...a.memory, id: 'existing', ownerId: 'cloud-a' };
    expect(planPersonalClaims([a], review, subjects, [], [enrolled]).counts.conflict).toBe(1);
  });

  it('does not attach a late active duplicate to a terminal enrolled target', () => {
    const a = record(1), b = record(2), review = reviewFor(a, b);
    const initial = planPersonalClaims([a], review, subjects).rows[0];
    const prior = [{ key: initial.key, version: initial.version, digest: initial.digest, targetId: 'existing', ownerId: 'cloud-a' }];
    const enrolled = { ...a.memory, id: 'existing', ownerId: 'cloud-a', state: 'archived' as const };
    const pending = planPersonalClaims([a, b], review, subjects, prior, [enrolled]);
    const result = planPersonalClaims([a, b], { ...review, duplicates: [pending.rows.map(r => r.digest)] }, subjects, prior, [enrolled]);
    expect(result.counts.conflict).toBe(2);
    expect(result.counts.duplicate).toBe(0);
  });

  it('rejects aliases that would overwrite the same local lifecycle', () => {
    const a = record(1), b = record(2);
    b.source = a.source; b.memory.ownerId = a.memory.ownerId; b.evidence[0].referenceId = a.memory.ownerId;
    const review = reviewFor(a);
    const rows = planPersonalClaims([a, b], review, subjects).rows;
    expect(planPersonalClaims([a, b], { ...review, duplicates: [rows.map(r => r.digest)] }, subjects).counts.conflict).toBe(2);
  });

  it('rejects an enrolled supersession edge redirected after import', () => {
    const a = record(1), b = record(2);
    b.source = a.source; b.memory.ownerId = a.memory.ownerId; b.evidence[0].referenceId = a.memory.ownerId;
    const review = reviewFor(a);
    a.memory.state = 'superseded'; a.memory.supersededBy = b.memory.id;
    a.events.push({ id: 's', memoryId: a.memory.id, kind: 'superseded', fromState: 'qualified', toState: 'superseded', createdAt: at });
    b.memory.title = 'Revised';
    const prior = [a, b].map(r => ({ key: claimKey(r.source, r.memory.id), version: at, digest: claimDigest(r),
      targetId: 'saved-' + r.memory.id, ownerId: 'cloud-a' }));
    const enrolled = [a, b].map(r => ({ ...r.memory, id: 'saved-' + r.memory.id, ownerId: 'cloud-a' }));
    enrolled[0].supersededBy = enrolled[1].id;
    expect(planPersonalClaims([a, b], review, subjects, prior, enrolled).counts.replay).toBe(2);
    enrolled[0].supersededBy = 'wrong-id';
    expect(planPersonalClaims([a, b], review, subjects, prior, enrolled).counts.conflict).toBe(1);
  });
});
