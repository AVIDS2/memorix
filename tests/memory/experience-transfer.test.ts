import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { prepareTransfer } from '../../src/memory/experience-transfer.js';
import { MemoryFeedbackStore } from '../../src/memory/feedback.js';
import { approveLongTermMemory, archiveLongTermMemory, createManualLongTermMemory, qualifyLongTermMemory } from '../../src/memory/long-term.js';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';
import { createObservationStore } from '../../src/store/obs-store.js';
import type { Observation } from '../../src/types.js';

const projectId = 'org/repo';
const query = 'Fix the Redis timeout in checkout.ts';
let dataDir: string;
let store: Awaited<ReturnType<typeof createObservationStore>>;
let feedback: MemoryFeedbackStore;
let transfer: Awaited<ReturnType<typeof prepareTransfer>>;
function example(id: number, changes: Partial<Observation> = {}): Observation {
  const entityName = id === 1 ? 'billing' : 'shipping';
  return {
    id, entityName, type: 'problem-solution', projectId,
    title: 'PRIVATE_TITLE ' + entityName, narrative: 'Redis timeout in ' + entityName,
    facts: ['Check the Redis connection pool before restarting ' + entityName, 'Unique detail ' + id],
    concepts: ['Redis', 'timeout'], filesModified: [entityName + '.ts'],
    tokens: 10, createdAt: '2026-08-01T00:00:00Z', source: 'manual', status: 'active', ...changes,
  };
}
function verify(id: number, sourceRef = 'run:' + id) {
  return feedback.record({ projectId, candidateKind: 'observation', candidateId: String(id),
    signal: 'verification-success', sourceRef });
}
beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'memorix-transfer-'));
  store = await createObservationStore(dataDir);
  feedback = new MemoryFeedbackStore();
  await feedback.init(dataDir);
  transfer = await prepareTransfer({ dataDir, projectId });
  await store.insert(example(1));
  verify(1);
});
afterEach(() => {
  closeAllDatabases();
  rmSync(dataDir, { recursive: true, force: true });
});

it('abstracts the common action across entities, never copies titles, paths or singletons', async () => {
  await store.insert(example(2));
  expect(transfer(query).suggestions).toHaveLength(0);
  verify(2, 'run:1');
  expect(transfer(query).suggestions).toHaveLength(0);
  verify(2);
  const db = getDatabase(dataDir);
  const before = db.prepare('SELECT total_changes() AS writes').get();
  const result = transfer(query);
  expect(result.suggestions).toEqual([expect.objectContaining({
    method: 'Check the Redis connection pool before restarting <target>',
    refs: ['obs:1@org/repo', 'obs:2@org/repo'],
  })]);
  expect(result.formatted).not.toMatch(/billing|shipping|Unique|PRIVATE_TITLE|run:/);
  expect(transfer(query, { maxTokens: 3 }).suggestions).toHaveLength(0);
  expect(db.prepare('SELECT total_changes() AS writes').get()).toEqual(before);
  for (const other of ['Redis outage', 'MySQL timeout', 'Redis timeouts', 'not Redis timeout',
    'Redis timeout on Windows', 'Redis timeout v3.2', '不要复用 Redis timeout']) {
    expect(transfer(other).suggestions, other).toEqual([]);
  }
});
it('withdraws on negative feedback, rechecks on undo and invalidates a changed premise', async () => {
  await store.insert(example(2));
  verify(2);
  expect(transfer(query).suggestions).toHaveLength(1);
  const target = { projectId, candidateKind: 'observation' as const, candidateId: '2', sourceRef: 'review' };
  const correction = feedback.record({ ...target, signal: 'user-correction' });
  expect(transfer(query).suggestions).toEqual([]);
  feedback.record({ ...target, signal: 'revoke', targetEventId: correction.event.id });
  expect(transfer(query).suggestions).toHaveLength(1);
  await store.update(example(2, { narrative: 'Only on Linux' }));
  expect(transfer(query).suggestions).toEqual([]);
  verify(2, 'rerun');
  expect(transfer(query).suggestions).toEqual([]);
});

it.each([
  { visibility: 'personal' }, { status: 'resolved' }, { admissionState: 'candidate' },
  { validUntil: '2026-01-01' }, { supersededBy: 4 }, { entityName: 'billing' }, { projectId: 'org/other' },
  { concepts: ['Redis', 'timeout', 'production'] }, { facts: ['Do not restart shipping'] },
  { narrative: 'Only for Redis 6.2 timeout' }, { narrative: 'Maybe this works' },
] as Partial<Observation>[])('rejects ineligible support %j', async changes => {
  await store.insert(example(2, changes));
  verify(2);
  expect(transfer(query).suggestions).toEqual([]);
});

it('matches Chinese conditions and keeps conditional clauses intact', async () => {
  for (const id of [3, 4]) {
    await store.insert(example(id, { entityName: id === 3 ? '订单' : '物流', narrative: '队列积压',
      concepts: ['消息队列', '重复投递'], facts: ['检查消费者幂等键后再重放消息'] }));
    verify(id);
  }
  expect(transfer('修复消息队列重复投递').suggestions[0]?.method).toBe('检查消费者幂等键后再重放消息');
  expect(transfer('修复消息队列堆积').suggestions).toEqual([]);
});
it('only consults separately approved portable owner guidance on explicit opt-in', async () => {
  const { memory } = await createManualLongTermMemory({ dataDir, projectId: 'org/other', scope: 'user',
    portability: 'portable', kind: 'procedural', title: 'Owner method',
    content: 'Inspect outstanding pool leases before changing timeouts', tags: ['Redis', 'timeout'],
    applicability: 'Redis timeout' });
  const review = { dataDir, id: memory.id, reason: 'Reviewed for reuse.' };
  const opted = await prepareTransfer({ dataDir, projectId: 'org/target', includePortable: true });
  await qualifyLongTermMemory(review);
  expect(opted(query).suggestions).toEqual([]);
  await approveLongTermMemory(review);
  const local = await prepareTransfer({ dataDir, projectId: 'org/target' });
  expect(local(query).suggestions).toEqual([]);
  const partial = await prepareTransfer({ dataDir, projectId, includePortable: true });
  expect(partial(query).suggestions).toEqual([]);
  expect(opted(query).suggestions[0]).toMatchObject({ kind: 'portable', method: memory.content });
  expect(opted(query).formatted).not.toContain('org/other');
  expect(opted('Fix MongoDB timeout').suggestions).toEqual([]);
  await archiveLongTermMemory(review);
  expect(opted(query).suggestions).toEqual([]);
});

it('withholds the method if another active example contradicts the same conditions', async () => {
  await store.insert(example(2));
  verify(2);
  await store.insert(example(3, { entityName: 'invoices', facts: ['Rebuild every queue after a timeout'] }));
  verify(3);
  expect(transfer(query).suggestions).toEqual([]);
  feedback.record({ projectId, candidateKind: 'observation', candidateId: '3',
    signal: 'user-correction', sourceRef: 'user:review' });
  expect(transfer(query).suggestions).toEqual([]);
  await store.update(example(3, { status: 'resolved' }));
  expect(transfer(query).suggestions).toHaveLength(1);
});

it('abstains instead of generalizing from a truncated support group', async () => {
  for (let i = 2; i <= 129; i++) {
    await store.insert(example(i));
    verify(i);
  }
  expect(transfer(query)).toMatchObject({ truncated: true, suggestions: [] });
});

it('keeps explicit platform conditions and rejects different or missing environments', async () => {
  for (const id of [1, 2]) {
    await store.update(example(id, { concepts: ['Redis', 'timeout', 'Linux'], narrative: 'Redis timeout on Linux' }));
    verify(id, 'linux:' + id);
  }
  expect(transfer(query).suggestions).toEqual([]);
  expect(transfer(query + ' on Windows').suggestions).toEqual([]);
  expect(transfer(query + ' on Linux').suggestions).toHaveLength(1);
});

it('upgrades an existing 1.20 verification and keeps the old audit intact', async () => {
  await store.insert(example(2));
  verify(2);
  const db = getDatabase(dataDir);
  db.exec(`
    DELETE FROM schema_migrations WHERE id = '1.21-transfer-support';
    DROP INDEX idx_transfer_support;
    ALTER TABLE memory_feedback_states DROP COLUMN last_check_id;
  `);
  closeAllDatabases();
  const after = await prepareTransfer({ dataDir, projectId });
  expect(after(query).suggestions[0]?.checks).toHaveLength(2);
  expect(getDatabase(dataDir).prepare('SELECT COUNT(*) AS n FROM memory_feedback_events').get().n).toBe(2);
});

it('invalidates a condition-only edit and never reuses a check for the old context', async () => {
  await store.insert(example(2));
  verify(2);
  for (const id of [1, 2]) await store.update(example(id, { concepts: ['Postgres', 'timeout'] }));
  expect(transfer('Postgres timeout').suggestions).toEqual([]);
  expect(feedback.recallHold(projectId, '1')).toBe('code-change');
});

it('does not strip source-only conditions or retain a method shared with a conflicting fact', async () => {
  for (const id of [1, 2]) {
    await store.update(example(id, { facts: ['Check the Redis connection pool', 'Only on Linux'] }));
    verify(id, 'run:new:' + id);
  }
  expect(transfer(query).suggestions).toEqual([]);
});

it('abstains on conflicting task constraints', async () => {
  await store.insert(example(2));
  verify(2);
  expect(transfer('Redis timeout instead of MySQL timeout').suggestions).toEqual([]);
  expect(transfer('Redis timeout using MySQL').suggestions).toEqual([]);
  expect(transfer('Redis timeout 仅在本地').suggestions).toEqual([]);
});

async function lessons(change = (facts: string[], _id: number) => facts, run = 'check:') {
  for (const id of [1, 2]) {
    const row = example(id);
    row.concepts = id === 1 ? ['Redis', '超时'] : ['timeout', 'Redis'];
    row.facts = change([
      id === 1 ? '原因：pool leases leaked' : 'Cause: pool leases leaked',
      (id === 1 ? '步骤：Inspect ' : 'Step: Check ') + row.entityName + ' pool leases',
      'Step: Release unused pool leases',
      'Avoid: Raising the timeout alone',
      'Verify: Run the saturation test',
    ], id);
    await store.update(row);
    verify(id, run + id);
  }
}

it('transfers structured evidence across labels and picks the right phase without inventing a cause', async () => {
  await lessons();
  const result = transfer('排查 Redis 超时');
  expect(result.suggestions[0]).toMatchObject({
    reportedCause: 'pool leases leaked', avoid: ['Raising the timeout alone'],
    verify: ['Run the saturation test'], steps: ['Check <target> pool leases', 'Release unused pool leases'],
  });
  expect(result.phase).toBe('diagnose');
  const test = transfer('Validate Redis timeout');
  expect(test.phase).toBe('verify');
  expect(test.suggestions[0]?.method).toBe('Run the saturation test');
  expect(transfer('Fix Redis timeout').suggestions[0]?.method).toBe('Check <target> pool leases');
  expect(transfer('Redis timeout on FreeBSD').suggestions).toEqual([]);
  expect(transfer('Redis timeout on Python 3.12').suggestions).toEqual([]);
  expect(transfer('Redis timeout with MongoDB').suggestions).toEqual([]);
  expect(transfer('不要借鉴 Redis 超时').suggestions).toEqual([]);
});

it('does not turn a shared cause, caution or verification step into a remedy', async () => {
  await lessons(facts => facts.filter(f => !/^(步骤|Step)/.test(f)));
  expect(transfer(query).suggestions).toEqual([]);
});

it('preserves disagreement, rejects reordered procedures and never leaks a held source', async () => {
  await lessons((facts, id) => id === 1 ? facts : ['Cause: server disconnected', ...facts.slice(1)]);
  expect(transfer(query)).toMatchObject({ suggestions: [], reason: 'conflicting-evidence' });
  await lessons((facts, id) => id === 1 ? facts : [facts[0], facts[2], facts[1], ...facts.slice(3)], 'reordered:');
  expect(transfer(query)).toMatchObject({ suggestions: [], reason: 'conflicting-evidence' });
  feedback.record({ projectId, candidateKind: 'observation', candidateId: '1', signal: 'verification-failure',
    sourceRef: 'private-location', note: 'private failure diagnostic' });
  expect(transfer(query)).toMatchObject({ suggestions: [], reason: 'verification-failure' });
  expect(JSON.stringify(transfer(query))).not.toMatch(/private|billing|shipping|leases/i);
});

it('refuses a positive instruction contradicted by its own caution', async () => {
  await lessons(facts => [...facts, 'Avoid: Release unused pool leases']);
  expect(transfer(query).suggestions).toEqual([]);
});

it('keeps the full method within the actual text budget and never drops a warning to fit', async () => {
  await lessons();
  const small = transfer(query, { maxTokens: 16 });
  expect(small).toMatchObject({ suggestions: [], reason: 'budget' });
  expect(transfer(query).tokens).toBeGreaterThan(16);
  expect(transfer(query).tokens).toBeLessThanOrEqual(600);
});

it('does not transfer common instructions when the same context names conflicting platforms', async () => {
  await store.insert(example(2));
  verify(2);
  expect(transfer('Redis timeout on FreeBSD').suggestions).toEqual([]);
  expect(transfer('Redis timeout in Node.js').suggestions).toEqual([]);
  expect(transfer('复用已验证的经验排查 Redis 超时').phase).toBe('diagnose');
  expect(transfer('Redis timeout on Java').suggestions).toEqual([]);
  expect(transfer('Redis timeout on macOS').suggestions).toEqual([]);
});
