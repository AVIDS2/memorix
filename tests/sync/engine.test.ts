import { describe, it, expect } from 'vitest';

import { runSync, type SyncStorePort } from '../../src/sync/engine.js';
import type { Observation } from '../../src/types.js';
import type { ChangeBatch, SyncCursor, SyncRemote, SyncRowState, SyncConflict, SyncPullPage } from '../../src/sync/types.js';
import { emptyCursor } from '../../src/sync/types.js';
import { syncNamespace } from '../../src/sync/namespace.js';
import { contentHash } from '../../src/sync/journal.js';
import { comparePageKey, decodePageCursor, encodePageCursor } from '../../src/sync/paging.js';

function obs(partial: Partial<Observation> & { id: number }): Observation {
  return {
    entityName: 'e', type: 'insight', title: 't', narrative: '', facts: [], filesModified: [],
    concepts: [], tokens: 0, createdAt: '2026-01-01T00:00:00.000Z', projectId: 'p', status: 'active',
    ...partial,
  } as Observation;
}

/** In-memory store implementing the engine's port. */
class FakeStore implements SyncStorePort {
  rows = new Map<number, Observation>();
  state = new Map<string, SyncRowState>();
  seq = 0;
  idCounter = 1000;
  cursor = emptyCursor();
  conflicts: SyncConflict[] = [];
  pending: Array<{ batch: ChangeBatch; states: SyncRowState[] }> = [];
  constructor(
    private readonly dev: string,
    initial: Observation[] = [],
    private readonly scopeId = 'p',
    private readonly syncScope: 'project' | 'user' = 'project',
  ) {
    for (const o of initial) this.rows.set(o.id, o);
  }
  projectId() { return this.scopeId; }
  scope() { return this.syncScope; }
  namespace() { return this.syncScope === 'user' ? 'user-global' : syncNamespace(this.scopeId); }
  deviceId() { return this.dev; }
  assertCanPublish() {}
  rotateDevice() { return this.dev; }
  async loadCursor() { return structuredClone(this.cursor); }
  async saveCursor(cursor: SyncCursor) { this.cursor = structuredClone(cursor); }
  async loadPendingBatches() { return structuredClone(this.pending); }
  async enqueueBatch(pending: { batch: ChangeBatch; states: SyncRowState[] }) { this.pending.push(structuredClone(pending)); }
  async markBatchShipped(sequence: number) { this.pending = this.pending.filter((pending) => pending.batch.sequence !== sequence); }
  async loadAll() { return [...this.rows.values()]; }
  async loadState() { return new Map(this.state); }
  async saveState(rows: SyncRowState[]) { for (const r of rows) this.state.set(r.syncKey, { ...r }); }
  async allocateId() { return this.idCounter++; }
  async applyInsert(row: Observation, state: SyncRowState) { this.rows.set(row.id, row); this.state.set(state.syncKey, { ...state }); }
  async applyUpdate(row: Observation, state: SyncRowState) { this.rows.set(row.id, row); this.state.set(state.syncKey, { ...state }); }
  async applyRemove(id: number, state: SyncRowState) { this.rows.delete(id); this.state.set(state.syncKey, { ...state }); }
  async getById(id: number) { return this.rows.get(id); }
  async recordConflict(conflict: SyncConflict) { this.conflicts.push(conflict); }
  async nextSequence() { return ++this.seq; }
  async lastSequence() { return this.seq; }
  find(title: string) { return [...this.rows.values()].find((r) => r.title === title); }
}

/** Shared in-memory remote both stores sync against. */
class FakeRemote implements SyncRemote {
  readonly kind = 'fake';
  constructor(readonly namespace = syncNamespace('p')) {}
  batches: ChangeBatch[] = [];
  failNextPush = false;
  async init() {}
  async push(batch: ChangeBatch) {
    if (this.failNextPush) {
      this.failNextPush = false;
      throw new Error('temporary remote failure');
    }
    if (this.batches.some((b) => b.deviceId === batch.deviceId && b.sequence === batch.sequence)) return;
    this.batches.push(JSON.parse(JSON.stringify(batch)));
  }
  async pull(since: Record<string, number>, limit: number, pageToken?: string): Promise<SyncPullPage> {
    const after = decodePageCursor(pageToken);
    const batches = this.batches
      .filter((b) => b.sequence > (since[b.deviceId] ?? 0))
      .sort((a, b) => (a.deviceId === b.deviceId ? a.sequence - b.sequence : a.deviceId < b.deviceId ? -1 : 1))
      .filter((b) => !after || comparePageKey(b, after) > 0)
      .map((b) => JSON.parse(JSON.stringify(b)) as ChangeBatch);
    const page = batches.slice(0, limit);
    return {
      batches: page,
      hasMore: batches.length > page.length,
      nextPageToken: batches.length > page.length && page.length > 0
        ? encodePageCursor(page[page.length - 1])
        : undefined,
    };
  }
  async compact() { return { candidates: 0, deleted: 0 }; }
  async close() {}
}

const both = { push: true, pull: true, dryRun: false };

describe('runSync end-to-end', () => {
  it('keeps hook drafts on the source device and only publishes the reviewed version once', async () => {
    const remote = new FakeRemote();
    const row = obs({ id: 1, title: 'private draft', sourceDetail: 'hook', visibility: 'project' });
    const store = new FakeStore('A', [row]);
    for (const admissionState of ['candidate', 'ephemeral', undefined, 'qualified'] as const) {
      store.rows.set(1, admissionState ? { ...row, admissionState } : row);
      await runSync(store, remote, { deviceId: 'A', ...both, pull: false });
      expect(remote.batches).toHaveLength(0);
      expect(store.pending).toHaveLength(0);
    }
    // Maintenance can qualify the hook automatically. Only publish the explicit review.
    store.rows.set(2, obs({ id: 2, sourceDetail: 'explicit', admissionState: 'qualified', title: 'reviewed decision' }));
    await runSync(store, remote, { deviceId: 'A', ...both });
    await runSync(store, remote, { deviceId: 'A', ...both });
    expect(remote.batches).toHaveLength(1);
    expect(remote.batches[0].entries.map(entry => entry.row?.title)).toEqual(['reviewed decision']);
    expect(JSON.stringify(remote.batches)).not.toContain('private draft');
  });

  it('withdraws a previously queued auto-qualified hook without publishing a deletion', async () => {
    const remote = new FakeRemote();
    const row = obs({ id: 1, sourceDetail: 'hook', admissionState: 'qualified', topicKey: 'draft' });
    const store = new FakeStore('A', [row]);
    const hash = contentHash(row);
    store.seq = 1;
    store.pending.push({
      batch: {
        formatVersion: 3, namespace: syncNamespace('p'), projectId: 'p', deviceId: 'A', sequence: 1,
        producedAt: '2026-01-01T00:00:00.000Z',
        entries: [{ syncKey: 'p:p:t:draft', kind: 'upsert', version: { revision: 1, writer: 'A' }, contentHash: hash, row }],
      },
      states: [{ projectId: 'p', syncKey: 'p:p:t:draft', obsId: 1, revision: 1, writer: 'A', kind: 'upsert', contentHash: hash, shippedSeq: 1 }],
    });
    await runSync(store, remote, { deviceId: 'A', ...both });
    expect(store.pending).toHaveLength(0);
    expect(remote.batches).toHaveLength(0);
  });

  it('replicates a new observation from A to B (independent local ids)', async () => {
    const remote = new FakeRemote();
    const A = new FakeStore('A', [obs({ id: 1, title: 'hello', updatedAt: '2026-02-01T00:00:00.000Z' })]);
    const B = new FakeStore('B');
    await runSync(A, remote, { deviceId: 'A', ...both });
    const rep = await runSync(B, remote, { deviceId: 'B', ...both });
    const copy = B.find('hello');
    expect(copy).toBeDefined();
    expect(copy!.id).toBeGreaterThanOrEqual(1000); // B allocated its own local id
    expect(rep.applied).toBe(1);
  });

  it('does not re-apply or re-ship its own writes', async () => {
    const remote = new FakeRemote();
    const A = new FakeStore('A', [obs({ id: 1, title: 'x' })]);
    await runSync(A, remote, { deviceId: 'A', ...both });
    const rep = await runSync(A, remote, { deviceId: 'A', ...both });
    expect(rep.applied).toBe(0);
    expect(rep.pushed).toBe(0);
  });

  it('converges a concurrent topic-key edit by last-writer-wins', async () => {
    const remote = new FakeRemote();
    const A = new FakeStore('A', [obs({ id: 1, topicKey: 'auth', title: 'A-old' })]);
    const B = new FakeStore('B', [obs({ id: 7, topicKey: 'auth', title: 'B-first' })]);

    await runSync(A, remote, { deviceId: 'A', ...both }); // A ships rev1
    await runSync(B, remote, { deviceId: 'B', ...both }); // B pulls A(rev1)->applies, then would ship
    // B now edits the shared topic to a newer revision
    const bRow = B.find('A-old') ?? B.find('B-first')!;
    B.rows.set(bRow.id, { ...bRow, title: 'B-new' });
    await runSync(B, remote, { deviceId: 'B', ...both }); // B ships rev2
    await runSync(A, remote, { deviceId: 'A', ...both }); // A pulls B(rev2)

    expect(A.find('B-new')).toBeDefined();
    expect(A.find('A-old')).toBeUndefined();
  });

  it('propagates a delete as a durable tombstone', async () => {
    const remote = new FakeRemote();
    const A = new FakeStore('A', [obs({ id: 1, topicKey: 't', title: 'doomed' })]);
    const B = new FakeStore('B');
    await runSync(A, remote, { deviceId: 'A', ...both });
    await runSync(B, remote, { deviceId: 'B', ...both });
    expect(B.find('doomed')).toBeDefined();

    // delete on A
    A.rows.clear();
    await runSync(A, remote, { deviceId: 'A', ...both });
    const rep = await runSync(B, remote, { deviceId: 'B', ...both });
    expect(B.find('doomed')).toBeUndefined();
    expect(rep.tombstoned).toBe(1);
  });

  it('a stale upsert re-pulled later cannot resurrect a deleted row', async () => {
    const remote = new FakeRemote();
    const A = new FakeStore('A', [obs({ id: 1, topicKey: 't', title: 'v1' })]);
    const B = new FakeStore('B');
    await runSync(A, remote, { deviceId: 'A', ...both }); // A ships upsert rev1
    await runSync(A, remote, { deviceId: 'A', push: false, pull: true, dryRun: false });

    // A deletes and ships a tombstone (rev2)
    A.rows.clear();
    await runSync(A, remote, { deviceId: 'A', ...both });

    // B pulls both batches (upsert rev1 then tombstone rev2) in one go
    await runSync(B, remote, { deviceId: 'B', ...both });
    expect(B.find('v1')).toBeUndefined();

    // Re-pull is idempotent — the recorded tombstone still wins.
    await runSync(B, remote, { deviceId: 'B', ...both });
    expect(B.find('v1')).toBeUndefined();
  });

  it('dry run reports decisions without mutating', async () => {
    const remote = new FakeRemote();
    const A = new FakeStore('A', [obs({ id: 1, title: 'y' })]);
    await runSync(A, remote, { deviceId: 'A', ...both });
    const B = new FakeStore('B');
    const rep = await runSync(B, remote, { deviceId: 'B', push: true, pull: true, dryRun: true });
    expect(rep.decisions.length).toBeGreaterThan(0);
    expect(B.rows.size).toBe(0);
    expect(B.state.size).toBe(0);
  });

  it('never ships personal, agent-targeted, candidate, or ephemeral observations', async () => {
    const remote = new FakeRemote();
    const A = new FakeStore('A', [
      obs({ id: 1, title: 'project', visibility: 'project' }),
      obs({ id: 2, title: 'personal', visibility: 'personal' }),
      obs({ id: 5, title: 'targeted', sharedWithAgentIds: ['agent-b'] }),
      obs({ id: 3, title: 'candidate', admissionState: 'candidate' }),
      obs({ id: 4, title: 'ephemeral', valueCategory: 'ephemeral' }),
    ]);
    const report = await runSync(A, remote, { deviceId: 'A', ...both });
    expect(report.eligible).toBe(1);
    expect(report.excluded).toBe(4);
    expect(remote.batches[0].entries.map((entry) => entry.row?.title)).toEqual(['project']);
  });

  it('retracts a previously shared row when its visibility is downgraded', async () => {
    const remote = new FakeRemote();
    const A = new FakeStore('A', [obs({ id: 1, title: 'keep-local' })]);
    await runSync(A, remote, { deviceId: 'A', ...both });
    A.rows.set(1, { ...A.rows.get(1)!, visibility: 'personal' });
    const report = await runSync(A, remote, { deviceId: 'A', ...both });
    expect(report.pushed).toBe(1);
    expect(remote.batches).toHaveLength(2);
    expect(remote.batches[1].entries[0].kind).toBe('tombstone');
  });

  it('does not create a retraction for a row that was never shared', async () => {
    const remote = new FakeRemote();
    const A = new FakeStore('A', [obs({ id: 1, title: 'local-only', visibility: 'personal' })]);
    const report = await runSync(A, remote, { deviceId: 'A', ...both });
    expect(report.pushed).toBe(0);
    expect(remote.batches).toHaveLength(0);
  });

  it('records a same-revision conflict while keeping the deterministic winner', async () => {
    const remote = new FakeRemote();
    const A = new FakeStore('A', [obs({ id: 1, topicKey: 'decision', title: 'local' })]);
    await runSync(A, remote, { deviceId: 'A', ...both });
    remote.batches.push({
      formatVersion: 3,
      namespace: syncNamespace('p'),
      projectId: 'p',
      deviceId: 'B',
      sequence: 1,
      producedAt: '2026-09-07T00:00:00.000Z',
      entries: [{
        syncKey: remote.batches[0].entries[0].syncKey,
        kind: 'upsert',
        version: { revision: 1, writer: 'B' },
        contentHash: 'invalid',
        row: obs({ id: 99, topicKey: 'decision', title: 'remote' }),
      }],
    });
    // Fix the fixture hash through the same canonical helper used by runtime.
    remote.batches[1].entries[0].contentHash = contentHash(remote.batches[1].entries[0].row!);
    const report = await runSync(A, remote, { deviceId: 'A', push: false, pull: true, dryRun: false });
    expect(report.conflicts).toBe(1);
    expect(A.conflicts).toHaveLength(1);
  });

  it('keeps a failed push in the local outbox and retries it idempotently', async () => {
    const remote = new FakeRemote();
    remote.failNextPush = true;
    const A = new FakeStore('A', [obs({ id: 1, title: 'retry-me' })]);
    await expect(runSync(A, remote, { deviceId: 'A', ...both })).rejects.toThrow('temporary remote failure');
    expect(A.pending).toHaveLength(1);
    await runSync(A, remote, { deviceId: 'A', ...both });
    expect(A.pending).toHaveLength(0);
    expect(remote.batches).toHaveLength(1);
  });

  it.each<[string, (store: FakeStore) => void]>([
    ['made personal', (store) => { store.rows.set(1, { ...store.rows.get(1)!, visibility: 'personal' }); }],
    ['shared with one agent', (store) => { store.rows.set(1, { ...store.rows.get(1)!, sharedWithAgentIds: ['agent-b'] }); }],
    ['deleted', (store) => { store.rows.delete(1); }],
  ])('never sends a queued note that was %s before the retry', async (_change, change) => {
    const remote = new FakeRemote();
    remote.failNextPush = true;
    const A = new FakeStore('A', [obs({ id: 1, title: 'withdrawn-note' }), obs({ id: 2, title: 'other-note' })]);
    const B = new FakeStore('B');
    await expect(runSync(A, remote, { deviceId: 'A', ...both })).rejects.toThrow('temporary remote failure');
    change(A);
    await runSync(A, remote, { deviceId: 'A', ...both });
    expect(JSON.stringify(remote.batches)).not.toContain('withdrawn-note');
    expect(A.pending).toHaveLength(0);
    await runSync(B, remote, { deviceId: 'B', ...both });
    expect([...B.rows.values()].map((row) => row.title)).toEqual(['other-note']);
    expect((await runSync(A, remote, { deviceId: 'A', ...both })).pushed).toBe(0);
  });

  it('retracts a queued note that had already reached the relay when it became personal', async () => {
    const remote = new FakeRemote();
    const push = remote.push.bind(remote);
    remote.push = async (batch) => { await push(batch); throw new Error('connection lost'); };
    const A = new FakeStore('A', [obs({ id: 1, title: 'withdrawn-note' })]);
    const B = new FakeStore('B');
    await expect(runSync(A, remote, { deviceId: 'A', ...both })).rejects.toThrow('connection lost');
    remote.push = push;
    await runSync(B, remote, { deviceId: 'B', ...both });
    expect(B.find('withdrawn-note')).toBeDefined();
    A.rows.set(1, { ...A.rows.get(1)!, visibility: 'personal' });
    await runSync(A, remote, { deviceId: 'A', ...both });
    await runSync(B, remote, { deviceId: 'B', ...both });
    expect(B.find('withdrawn-note')).toBeUndefined();
    expect(A.find('withdrawn-note')).toBeDefined();
  });

  it('fails closed on a foreign project or tampered content hash', async () => {
    const remote = new FakeRemote();
    remote.batches.push({
      formatVersion: 3,
      namespace: syncNamespace('p'),
      projectId: 'other/project',
      deviceId: 'B',
      sequence: 1,
      producedAt: '2026-09-07T00:00:00.000Z',
      entries: [],
    });
    const B = new FakeStore('B');
    await expect(runSync(B, remote, { deviceId: 'B', push: false, pull: true, dryRun: false })).rejects.toThrow(/wrong format, project/);

    const tampered = new FakeRemote();
    tampered.batches.push({
      formatVersion: 3,
      namespace: syncNamespace('p'),
      projectId: 'p',
      deviceId: 'B',
      sequence: 1,
      producedAt: '2026-09-07T00:00:00.000Z',
      entries: [{
        syncKey: 'p:p:t:bad',
        kind: 'upsert',
        version: { revision: 1, writer: 'B' },
        contentHash: '0'.repeat(64),
        row: obs({ id: 4, topicKey: 'bad' }),
      }],
    });
    await expect(runSync(new FakeStore('C'), tampered, { deviceId: 'C', push: false, pull: true, dryRun: false })).rejects.toThrow(/content hash mismatch/);
  });

  it('does not skip batches when a pull crosses the bounded page size', async () => {
    const remote = new FakeRemote();
    for (let sequence = 1; sequence <= 105; sequence++) {
      remote.batches.push({
        formatVersion: 3,
        namespace: syncNamespace('p'),
        projectId: 'p',
        deviceId: 'remote',
        sequence,
        producedAt: '2026-09-07T00:00:00.000Z',
        entries: [],
      });
    }
    const B = new FakeStore('B');
    const report = await runSync(B, remote, { deviceId: 'B', push: false, pull: true, dryRun: false });
    expect(report.pulledBatches).toBe(105);
    expect(B.cursor.applied.remote).toBe(105);
  });

  it('splits a push whose entries only exceed the batch limit together with the envelope', async () => {
    // Sweep the total entry size across the limit in steps smaller than the
    // envelope, so one of the pairs lands between the two sums.
    for (let size = 374_300; size <= 375_000; size += 40) {
      const remote = new FakeRemote();
      const A = new FakeStore('A', [
        obs({ id: 1, title: 'first', narrative: 'x'.repeat(size) }),
        obs({ id: 2, title: 'second', narrative: 'x'.repeat(size) }),
      ]);
      expect((await runSync(A, remote, { deviceId: 'A', ...both })).pushed).toBe(2);
      for (const batch of remote.batches) {
        expect(Buffer.byteLength(JSON.stringify(batch), 'utf8')).toBeLessThanOrEqual(750_000);
      }
    }
  });

  it('replicates other-project rows when scope is user', async () => {
    const remote = new FakeRemote('user-global');
    const A = new FakeStore('A', [
      obs({ id: 1, title: 'alpha', projectId: 'org/one' }),
      obs({ id: 2, title: 'beta', projectId: 'org/two' }),
      obs({ id: 3, title: 'secret', projectId: 'org/one', visibility: 'personal' }),
    ], '__user__', 'user');
    const B = new FakeStore('B', [], '__user__', 'user');
    await runSync(A, remote, { deviceId: 'A', ...both });
    const report = await runSync(B, remote, { deviceId: 'B', ...both });
    expect(B.find('alpha')?.projectId).toBe('org/one');
    expect(B.find('beta')?.projectId).toBe('org/two');
    expect(B.find('secret')).toBeUndefined();
    expect(report.applied).toBe(2);
    expect(report.scope).toBe('user');
  });
});

describe('credential redaction', () => {
  const SECRET = 'synthetic-value-1';
  const raw = (partial: Partial<Observation> = {}) =>
    obs({ id: 1, topicKey: 'deploy', title: 'deploy notes', facts: [`password=${SECRET}`, 'region: north'], ...partial });

  it('ships a redacted copy, keeps the local original, and stays quiet afterwards', async () => {
    const remote = new FakeRemote();
    const A = new FakeStore('A', [raw({ narrative: `api_key: ${SECRET}` })]);
    const B = new FakeStore('B');
    const report = await runSync(A, remote, { deviceId: 'A', ...both });
    expect(report.redacted).toBe(1);
    expect(JSON.stringify(remote.batches)).not.toContain(SECRET);
    expect(A.rows.get(1)!.facts[0]).toBe(`password=${SECRET}`);
    await runSync(B, remote, { deviceId: 'B', ...both });
    expect(B.find('deploy notes')!.facts).toEqual(['password=[REDACTED]', 'region: north']);
    expect((await runSync(A, remote, { deviceId: 'A', ...both })).pushed).toBe(0);
    expect((await runSync(B, remote, { deviceId: 'B', ...both })).pushed).toBe(0);
  });

  it('keeps the local original when another device edits a different part of the note', async () => {
    const remote = new FakeRemote();
    const A = new FakeStore('A', [raw()]);
    const B = new FakeStore('B');
    await runSync(A, remote, { deviceId: 'A', ...both });
    await runSync(B, remote, { deviceId: 'B', ...both });
    const copy = B.find('deploy notes')!;
    B.rows.set(copy.id, { ...copy, title: 'edited on B', facts: [...copy.facts, 'added on B'] });
    await runSync(B, remote, { deviceId: 'B', ...both });
    await runSync(A, remote, { deviceId: 'A', ...both });
    expect(A.rows.get(1)!.title).toBe('edited on B');
    expect(A.rows.get(1)!.facts).toEqual([`password=${SECRET}`, 'region: north', 'added on B']);
    expect(A.conflicts).toHaveLength(0);
    expect((await runSync(A, remote, { deviceId: 'A', ...both })).pushed).toBe(0);
  });

  it('records the local original when the redacted part itself was replaced', async () => {
    const remote = new FakeRemote();
    const A = new FakeStore('A', [raw()]);
    const B = new FakeStore('B');
    await runSync(A, remote, { deviceId: 'A', ...both });
    await runSync(B, remote, { deviceId: 'B', ...both });
    const copy = B.find('deploy notes')!;
    B.rows.set(copy.id, { ...copy, facts: ['credential moved to the vault'] });
    await runSync(B, remote, { deviceId: 'B', ...both });
    await runSync(A, remote, { deviceId: 'A', ...both });
    expect(A.rows.get(1)!.facts).toEqual(['credential moved to the vault']);
    expect(A.conflicts).toHaveLength(1);
    expect(A.conflicts[0].loserRow!.facts[0]).toBe(`password=${SECRET}`);
    expect(JSON.stringify(remote.batches)).not.toContain(SECRET);
  });

  it('replaces a row this device shipped unredacted before the upgrade', async () => {
    const remote = new FakeRemote();
    const A = new FakeStore('A', [raw()]);
    A.state.set('p:p:t:deploy', {
      projectId: 'p', syncKey: 'p:p:t:deploy', obsId: 1, revision: 1, writer: 'A',
      kind: 'upsert', contentHash: contentHash(raw()), shippedSeq: 1,
    });
    A.seq = 1;
    await runSync(A, remote, { deviceId: 'A', ...both });
    expect(remote.batches[0].entries[0].version.revision).toBe(2);
    expect(JSON.stringify(remote.batches)).not.toContain(SECRET);
  });

  it('leaves replacing an unredacted row to the device that wrote it', async () => {
    const remote = new FakeRemote();
    remote.batches.push({
      formatVersion: 3, namespace: syncNamespace('p'), projectId: 'p', deviceId: 'old', sequence: 1,
      producedAt: '2026-01-01T00:00:00.000Z',
      entries: [{ syncKey: 'p:p:t:deploy', kind: 'upsert', version: { revision: 1, writer: 'old' }, contentHash: contentHash(raw()), row: raw() }],
    });
    const B = new FakeStore('B');
    await runSync(B, remote, { deviceId: 'B', ...both });
    expect((await runSync(B, remote, { deviceId: 'B', ...both })).pushed).toBe(0);
  });

  it('never sends an unredacted batch left in the outbox and supersedes its versions', async () => {
    const remote = new FakeRemote();
    const A = new FakeStore('A', [raw()]);
    const hash = contentHash(raw());
    A.seq = 1;
    A.pending.push({
      batch: {
        formatVersion: 3, namespace: syncNamespace('p'), projectId: 'p', deviceId: 'A', sequence: 1,
        producedAt: '2026-01-01T00:00:00.000Z',
        entries: [
          { syncKey: 'p:p:t:deploy', kind: 'upsert', version: { revision: 1, writer: 'A' }, contentHash: hash, row: raw() },
          { syncKey: 'p:p:t:gone', kind: 'tombstone', version: { revision: 2, writer: 'A' }, contentHash: '' },
        ],
      },
      states: [
        { projectId: 'p', syncKey: 'p:p:t:deploy', obsId: 1, revision: 1, writer: 'A', kind: 'upsert', contentHash: hash, shippedSeq: 1 },
        { projectId: 'p', syncKey: 'p:p:t:gone', obsId: null, revision: 2, writer: 'A', kind: 'tombstone', contentHash: '', shippedSeq: 1 },
      ],
    });
    await runSync(A, remote, { deviceId: 'A', ...both });
    expect(JSON.stringify(remote.batches)).not.toContain(SECRET);
    expect(remote.batches).toHaveLength(1);
    expect(remote.batches[0].sequence).toBe(2);
    expect(remote.batches[0].entries.map((entry) => entry.version.revision)).toEqual([2, 3]);
    expect(A.pending).toHaveLength(0);
    expect((await runSync(A, remote, { deviceId: 'A', ...both })).pushed).toBe(0);
  });
});

describe('sync journal fingerprints', () => {
  it('canonicalizes nested object keys and excludes local replica fields', () => {
    const first = obs({
      id: 1,
      writeGeneration: 4,
      attachments: [{ modality: 'document', url: 'https://example.test/a', mimeType: 'text/plain' }],
    });
    const second = obs({
      id: 99,
      writeGeneration: 100,
      attachments: [{ mimeType: 'text/plain', url: 'https://example.test/a', modality: 'document' }],
    });
    expect(contentHash(first)).toBe(contentHash(second));
  });
});
