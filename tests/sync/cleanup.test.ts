import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cp, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { Observation } from '../../src/types.js';
import { SqliteBackend } from '../../src/store/sqlite-store.js';
import { closeAllDatabases, closeDatabase } from '../../src/store/sqlite-db.js';
import { CloudflareSyncRemote } from '../../src/sync/adapters/cloudflare.js';
import { FsRemote } from '../../src/sync/adapters/fs.js';
import { GitHubRemote } from '../../src/sync/adapters/github.js';
import { ObjectStoreRemote } from '../../src/sync/adapters/object-store.js';
import { PostgresSyncRemote } from '../../src/sync/adapters/postgres.js';
import {
  planCleanup, runCleanup, syncCleanupMode, SyncHistoryGapError, SyncStaleReplicaError,
} from '../../src/sync/cleanup.js';
import { runSync } from '../../src/sync/engine.js';
import { syncNamespace } from '../../src/sync/namespace.js';
import { createSqliteSyncStore, type SqliteSyncStore } from '../../src/sync/store-port.js';
import type { ChangeBatch, SyncRemote } from '../../src/sync/types.js';
import { READ_TOKEN, startWorker, WRITE_TOKEN } from './worker-loopback.js';

const PROJECT = 'example/project';
const NAMESPACE = syncNamespace(PROJECT);

function note(id: number, title: string): Observation {
  return {
    id, entityName: 'example', type: 'decision', title, narrative: title, facts: [], filesModified: [], concepts: [],
    tokens: 1, createdAt: '2026-01-01T00:00:00.000Z', projectId: PROJECT, status: 'active', source: 'manual',
    visibility: 'project', admissionState: 'qualified',
  } as Observation;
}

interface Relay {
  remote(readOnly?: boolean): SyncRemote;
  /** Events still stored, without cleanup markers. */
  stored(): Promise<number>;
  close(): Promise<void>;
}

async function fsRelay(root: string): Promise<Relay> {
  return {
    remote: () => new FsRemote({ root, namespace: NAMESPACE }),
    stored: async () => (await new FsRemote({ root, namespace: NAMESPACE }).pull({}, 10_000)).batches
      .filter((batch) => batch.formatVersion === 3).length,
    close: async () => {},
  };
}

async function workerRelay(): Promise<Relay> {
  const worker = await startWorker(NAMESPACE);
  return {
    remote: (readOnly) => new CloudflareSyncRemote(NAMESPACE, worker.origin, readOnly ? READ_TOKEN : WRITE_TOKEN),
    stored: async () => worker.db.prepare('SELECT COUNT(*) AS count FROM sync_batches').get().count,
    close: worker.close,
  };
}

describe.each([['filesystem', fsRelay], ['Cloudflare Worker', workerRelay]] as const)(
  'acknowledged cleanup on the %s relay', (_name, createRelay) => {
    let root: string;
    let relay: Relay;

    class Device {
      store = new SqliteBackend();
      sync!: SqliteSyncStore;
      readonly dir: string;
      constructor(readonly name: string, readonly readOnly = false) { this.dir = path.join(root, name); }
      async open() {
        this.store = new SqliteBackend();
        await this.store.init(this.dir);
        this.sync = createSqliteSyncStore(this.dir, this.store, PROJECT);
        return this;
      }
      async add(title: string) { await this.store.insert(note(await this.sync.allocateId(), title)); }
      async titles() { return (await this.store.loadByProject(PROJECT)).map((row) => row.title).sort(); }
      async find(title: string) { return (await this.store.loadByProject(PROJECT)).find((row) => row.title === title)!; }
      run(options: { acknowledge?: boolean; dryRun?: boolean; push?: boolean; pull?: boolean; remote?: SyncRemote } = {}) {
        return runSync(this.sync, options.remote ?? relay.remote(this.readOnly), {
          deviceId: this.sync.deviceId(), dryRun: options.dryRun ?? false, push: options.push ?? !this.readOnly,
          pull: options.pull ?? true, acknowledge: options.acknowledge ?? true,
        });
      }
      /** Copy the data directory, as a backup or for another device. */
      async copyTo(target: string) {
        closeDatabase(this.dir);
        await cp(this.dir, path.join(root, target), { recursive: true });
        await this.open();
      }
    }

    const device = (name: string, readOnly = false) => new Device(name, readOnly).open();
    const cleanup = (dryRun = false) => runCleanup(relay.remote(), { dryRun });
    /** Two rounds: the first applies, the second acknowledges what was applied. */
    const settle = async (...devices: Device[]) => {
      for (let round = 0; round < 2; round++) for (const item of devices) await item.run();
      for (const item of devices) await item.run();
    };

    beforeEach(async () => {
      root = await mkdtemp(path.join(os.tmpdir(), 'memorix-cleanup-'));
      relay = await createRelay(path.join(root, 'relay'));
    });
    afterEach(async () => {
      closeAllDatabases();
      await relay.close();
      await rm(root, { recursive: true, force: true });
    });

    it('removes only what all three devices applied, and previews it first', async () => {
      const [a, b, c] = [await device('a'), await device('b'), await device('c')];
      await a.add('one');
      await a.run();
      await b.run();
      await c.run();
      // Everything is applied, but nobody has confirmed it with a second run.
      expect((await cleanup()).deleted).toBe(0);

      await settle(a, b, c);
      expect(await cleanup(true)).toMatchObject({ candidates: 1, deleted: 0, dryRun: true });
      expect(await relay.stored()).toBe(1);
      expect(await cleanup()).toMatchObject({ candidates: 1, deleted: 1, blockers: [] });
      expect(await relay.stored()).toBe(0);
      expect(await cleanup()).toMatchObject({ candidates: 0, deleted: 0 });

      await b.add('two');
      await settle(b, a, c);
      for (const item of [a, b, c]) expect(await item.titles()).toEqual(['one', 'two']);
    });

    it('waits for a device that is offline for weeks, and names it', async () => {
      const [a, b, c] = [await device('a'), await device('b'), await device('c')];
      await settle(a, b, c);
      for (const title of ['one', 'two', 'three']) {
        await a.add(title);
        await settle(a, b);
      }
      const report = await cleanup();
      expect(report.deleted).toBe(0);
      expect(report.blockers).toEqual([
        expect.objectContaining({ reason: 'behind', deviceId: c.sync.deviceId(), waitingFor: [a.sync.deviceId()] }),
      ]);
      await settle(c);
      expect(await c.titles()).toEqual(['one', 'three', 'two']);
      expect((await cleanup()).deleted).toBe(3);
    });

    it('goes on without a retired device and refuses it when it returns', async () => {
      const [a, b, c] = [await device('a'), await device('b'), await device('c')];
      await a.add('kept');
      await a.add('doomed');
      await settle(a, b, c);
      await a.store.remove((await a.find('doomed')).id);
      await a.add('later');
      await settle(a, b);
      expect((await cleanup()).blockers).toHaveLength(1);

      await relay.remote().retire!(c.sync.deviceId());
      expect((await cleanup()).blockers).toEqual([]);
      expect(await relay.stored()).toBe(0);

      const before = await c.titles();
      await expect(c.run()).rejects.toBeInstanceOf(SyncHistoryGapError);
      await expect(c.run({ acknowledge: false })).rejects.toBeInstanceOf(SyncHistoryGapError);
      expect(await c.titles()).toEqual(before);
      // The refused device neither revives the deleted note nor blocks again.
      await settle(a, b);
      expect(await a.titles()).toEqual(['kept', 'later']);
      expect((await relay.remote().devices!()).devices.find((row) => row.deviceId === c.sync.deviceId())?.retired).toBe(true);
    });

    it('takes a retired device back when nothing it needs is gone', async () => {
      const [a, b] = [await device('a'), await device('b')];
      await a.add('one');
      await settle(a, b);
      await relay.remote().retire!(b.sync.deviceId());
      await b.run();
      expect((await relay.remote().devices!()).devices.every((row) => !row.retired)).toBe(true);
      await expect(relay.remote().retire!('unknown-device')).rejects.toThrow();
    });

    it('treats a rotated device id as a new device and keeps its position', async () => {
      const [a, b] = [await device('a'), await device('b')];
      await a.add('one');
      await settle(a, b);
      await cleanup();
      const previous = b.sync.deviceId();
      b.sync.rotateDevice();
      await b.add('two');
      await settle(b, a);
      expect(await a.titles()).toEqual(['one', 'two']);
      expect((await cleanup()).blockers).toEqual([expect.objectContaining({ reason: 'behind', deviceId: previous })]);
      await relay.remote().retire!(previous);
      expect(await cleanup()).toMatchObject({ deleted: 1, blockers: [] });
    });

    it('counts a pull-only device', async () => {
      const [a, b] = [await device('a'), await device('b')];
      const reader = await device('reader', true);
      await settle(a, b, reader);
      await a.add('one');
      await settle(a, b);
      expect((await cleanup()).blockers).toEqual([
        expect.objectContaining({ reason: 'behind', deviceId: reader.sync.deviceId() }),
      ]);
      await settle(reader);
      expect(await reader.titles()).toEqual(['one']);
      expect((await cleanup()).deleted).toBe(1);
    });

    it('refuses a restored database until it gets a new identity, then recovers its own notes', async () => {
      const [a, b] = [await device('a'), await device('b')];
      await a.add('one');
      await settle(a, b);
      await a.copyTo('backup');
      await a.add('two');
      await settle(a, b);

      const restored = await device('backup');
      expect(restored.sync.deviceId()).toBe(a.sync.deviceId());
      await expect(restored.run()).rejects.toBeInstanceOf(SyncStaleReplicaError);
      await restored.add('new after restore');
      await expect(restored.run()).rejects.toBeInstanceOf(SyncStaleReplicaError);

      const previous = restored.sync.deviceId();
      restored.sync.rotateDevice();
      await settle(restored, b);
      expect(await restored.titles()).toEqual(['new after restore', 'one', 'two']);
      expect(await b.titles()).toEqual(['new after restore', 'one', 'two']);
      await relay.remote().retire!(previous);
      expect((await cleanup()).blockers).toEqual([]);
    });

    it('lowers the acknowledgement of a restored pull-only database', async () => {
      const [a, b] = [await device('a'), await device('b')];
      const reader = await device('reader', true);
      await settle(a, b, reader);
      await reader.copyTo('backup');
      await a.add('one');
      await settle(a, b, reader);
      const restored = await device('backup', true);
      // This run reports the older position before it applies anything again.
      await restored.run();
      expect((await cleanup()).deleted).toBe(0);
      expect(await restored.titles()).toEqual(['one']);
      await restored.run();
      expect((await cleanup()).deleted).toBe(1);
    });

    it('refuses a restored database when cleanup already removed what it lost', async () => {
      const [a, b] = [await device('a'), await device('b')];
      await a.add('one');
      await settle(a, b);
      await b.copyTo('backup');
      await a.add('two');
      await settle(a, b);
      expect((await cleanup()).deleted).toBe(2);
      const restored = await device('backup');
      await expect(restored.run()).rejects.toBeInstanceOf(SyncHistoryGapError);
      expect(await restored.titles()).toEqual(['one']);
      // It is still a known device, so nothing newer is removed behind its back.
      await a.add('three');
      await a.run();
      await a.run();
      expect((await cleanup()).deleted).toBe(0);
    });

    it('does not acknowledge what a crashed run applied', async () => {
      const [a, b] = [await device('a'), await device('b')];
      await a.add('one');
      await settle(a);
      vi.spyOn(b.sync, 'saveCursor').mockRejectedValueOnce(new Error('synthetic crash'));
      await expect(b.run()).rejects.toThrow('synthetic crash');
      expect(await b.titles()).toEqual(['one']);
      expect((await cleanup()).deleted).toBe(0);
      await b.run();
      expect((await cleanup()).deleted).toBe(0);
      await b.run();
      expect(await b.titles()).toEqual(['one']);
      expect((await cleanup()).deleted).toBe(1);
    });

    it('stays correct when two devices clean up at the same time', async () => {
      const [a, b] = [await device('a'), await device('b')];
      for (let index = 0; index < 6; index++) {
        await a.add(`note ${index}`);
        await a.run();
      }
      await settle(a, b);
      const reports = await Promise.all([cleanup(), cleanup(), cleanup()]);
      expect(reports.reduce((sum, report) => sum + report.deleted, 0)).toBeGreaterThanOrEqual(6);
      expect(await relay.stored()).toBe(0);
      await expect((await device('late')).run()).rejects.toBeInstanceOf(SyncHistoryGapError);
      await settle(a, b);
    });

    it('checks the acknowledgements again when it deletes', async () => {
      const [a, b] = [await device('a'), await device('b')];
      await a.add('one');
      await settle(a, b);
      const { through } = planCleanup(await relay.remote().devices!());
      expect(Object.keys(through)).toEqual([a.sync.deviceId()]);
      await (await device('c', true)).run({ remote: joinOnly(relay.remote(true)) });
      expect(await relay.remote().compact(through, { acknowledged: true })).toEqual({ candidates: 0, deleted: 0 });
      const beyond = { [a.sync.deviceId()]: 99 };
      expect(await relay.remote().compact(beyond, { acknowledged: true })).toEqual({ candidates: 0, deleted: 0 });
      expect(await relay.stored()).toBe(1);
    });

    it('keeps everything while a device without acknowledgements takes part', async () => {
      const [a, b, old] = [await device('a'), await device('b'), await device('old')];
      await old.add('from the older release');
      await old.run({ acknowledge: false });
      await a.add('one');
      await settle(a, b);
      const report = await cleanup();
      expect(report.deleted).toBe(0);
      expect(report.blockers).toEqual([{ reason: 'never-acknowledged', deviceId: old.sync.deviceId() }]);
    });

    it('needs two acknowledging devices before it removes anything', async () => {
      const a = await device('a');
      await a.add('one');
      await settle(a);
      expect(await cleanup()).toMatchObject({ deleted: 0, blockers: [{ reason: 'too-few-devices' }] });
    });

    it('refuses a new device after a cleanup and accepts a copied, rotated one', async () => {
      const [a, b] = [await device('a'), await device('b')];
      await a.add('kept');
      await a.add('doomed');
      await settle(a, b);
      await a.store.remove((await a.find('doomed')).id);
      await settle(a, b);
      await cleanup();
      await a.add('newer than the cleanup');
      await a.run();

      const fresh = await device('fresh');
      await expect(fresh.run({ dryRun: true })).rejects.toThrow(/copy from an up-to-date device/);
      await expect(fresh.run()).rejects.toBeInstanceOf(SyncHistoryGapError);
      expect(await fresh.titles()).toEqual([]);
      // A release without cleanup support stops as well: it rejects the marker's format.
      const page = await relay.remote().pull({}, 100);
      expect(page.batches[0]).toMatchObject({ formatVersion: 0, entries: [] });

      await b.copyTo('copied');
      const copied = await device('copied');
      copied.sync.rotateDevice();
      await settle(copied, a, b);
      for (const item of [copied, a, b]) expect(await item.titles()).toEqual(['kept', 'newer than the cleanup']);
    });

    it('keeps an event while its sender may still repeat it', async () => {
      const [a, b] = [await device('a'), await device('b')];
      await settle(a, b);
      await a.add('one');
      const lostResponse = () => {
        const remote = relay.remote();
        const push = remote.push.bind(remote);
        remote.push = async (batch) => { await push(batch); throw new Error('response lost'); };
        return remote;
      };
      await expect(a.run({ remote: lostResponse() })).rejects.toThrow('response lost');
      for (let round = 0; round < 3; round++) await a.run({ push: false });
      await settle(b);
      expect((await cleanup()).deleted).toBe(0);
      await settle(a, b);
      expect((await cleanup()).deleted).toBe(1);
      expect(await b.titles()).toEqual(['one']);
    });

    it('checks a restored push-only device before it queues anything', async () => {
      const [a, b] = [await device('a'), await device('b')];
      await a.add('one');
      await settle(a, b);
      await a.copyTo('backup');
      await a.add('two');
      await a.run();
      const restored = await device('backup');
      await restored.add('new after restore');
      await expect(restored.run({ pull: false })).rejects.toBeInstanceOf(SyncStaleReplicaError);
      expect(await restored.sync.loadPendingBatches()).toEqual([]);
    });

    it('lets a refused device send its own notes without pulling', async () => {
      const [a, b] = [await device('a'), await device('b')];
      await a.add('one');
      await settle(a, b);
      await cleanup();
      const late = await device('late');
      await late.add('only here');
      await expect(late.run()).rejects.toBeInstanceOf(SyncHistoryGapError);
      await late.run({ pull: false });
      await a.run();
      expect(await a.titles()).toEqual(['one', 'only here']);
      expect((await cleanup()).blockers).toContainEqual({ reason: 'never-acknowledged', deviceId: late.sync.deviceId() });
    });

    it('acknowledges nothing unless asked', async () => {
      const [a, b] = [await device('a'), await device('b')];
      await a.add('one');
      for (const item of [a, b, a, b]) await item.run({ acknowledge: false });
      expect((await relay.remote().devices!()).devices).toEqual([]);
      expect(await relay.stored()).toBe(1);
    });
  },
);

/** Introduces a device, then stops before it can apply anything. */
function joinOnly(remote: SyncRemote): SyncRemote {
  const pull = remote.pull.bind(remote);
  remote.pull = async (...args) => {
    await pull(...args);
    return { batches: [], hasMore: false };
  };
  return remote;
}

describe('Cloudflare Worker upgrade and cost', () => {
  let root: string;
  let worker: Awaited<ReturnType<typeof startWorker>>;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'memorix-cleanup-'));
    worker = await startWorker(NAMESPACE);
  });
  afterEach(async () => {
    closeAllDatabases();
    await worker.close();
    await rm(root, { recursive: true, force: true });
  });
  const connect = () => new CloudflareSyncRemote(NAMESPACE, worker.origin, WRITE_TOKEN);

  it('needs no more requests than a run without acknowledgements', async () => {
    const store = new SqliteBackend();
    await store.init(root);
    const sync = createSqliteSyncStore(root, store, PROJECT);
    const run = async (acknowledge: boolean) => {
      worker.requests.length = 0;
      await runSync(sync, connect(), { deviceId: sync.deviceId(), dryRun: false, push: true, pull: true, acknowledge });
      return [...worker.requests].sort();
    };
    for (const acknowledge of [false, true]) {
      await store.insert(note(await sync.allocateId(), `note ${acknowledge}`));
      expect(await run(acknowledge)).toEqual(['/v1/pull', '/v1/push']);
      expect(await run(acknowledge)).toEqual(['/v1/pull']);
    }
  });

  it('keeps serving an existing database until its schema is updated', async () => {
    worker.db.exec('DROP TABLE sync_devices; DROP TABLE sync_compacted');
    const event = (sequence: number, projectId = PROJECT) => ({
      formatVersion: 3, namespace: NAMESPACE, projectId, deviceId: 'a', sequence, producedAt: '2026-01-01T00:00:00.000Z',
      entries: [{ syncKey: 'row', kind: 'tombstone', contentHash: '', version: { revision: sequence, writer: 'a' } }],
    }) as unknown as ChangeBatch;
    /** The requests a release without cleanup support sends. */
    const older = async (route: string, body: object) => {
      const response = await fetch(`${worker.origin}/v1/${route}`, {
        method: 'POST', headers: { authorization: `Bearer ${WRITE_TOKEN}` }, body: JSON.stringify({ namespace: NAMESPACE, ...body }),
      });
      return { status: response.status, body: await response.json() };
    };
    for (let sequence = 1; sequence <= 9; sequence++) await connect().push(event(sequence));
    await connect().push(event(9));
    await expect(connect().push(event(9, 'other/project'))).rejects.toThrow(/HTTP 409/);
    expect(await older('push', { batch: event(10) })).toEqual({ status: 200, body: { ok: true } });
    const first = await connect().pull({}, 100);
    expect(first.batches.map((row) => row.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect((await connect().pull({}, 100, first.nextPageToken)).batches).toEqual([event(9), event(10)]);
    expect(await older('pull', { since: { a: 9 }, limit: 8 })).toEqual({ status: 200, body: { batches: [event(10)], hasMore: false } });
    expect(await connect().compact({ a: 1 })).toEqual({ candidates: 1, deleted: 1 });

    // Only cleanup is refused, and the message says what to do.
    const member = { deviceId: 'a', applied: { a: 10 }, sequence: 10, record: true };
    for (const refused of [
      () => connect().join(member), () => connect().devices(), () => connect().retire('a'),
      () => connect().compact({ a: 10 }, { acknowledged: true }),
    ]) await expect(refused()).rejects.toThrow(/schema\.sql/);
    expect(worker.db.prepare('SELECT COUNT(*) AS count FROM sync_batches').get().count).toBe(9);

    const before = worker.db.prepare('SELECT * FROM sync_batches').all();
    worker.db.exec(await readFile(new URL('../../deploy/cloudflare-sync/schema.sql', import.meta.url), 'utf8'));
    expect(worker.db.prepare('SELECT * FROM sync_batches').all()).toEqual(before);
    expect(worker.db.prepare('SELECT batches FROM sync_storage').get()).toEqual({ batches: 9 });
    await connect().join(member);
    expect((await connect().devices()).origins).toEqual([{ deviceId: 'a', first: 2, last: 10, compactedThrough: 0 }]);
  });

  it('never sends an acknowledged cleanup to a Worker that would ignore the check', async () => {
    worker.requests.length = 0;
    await connect().compact({ a: 1 }, { acknowledged: true });
    // An older Worker answers this route with 404 instead of deleting.
    expect(worker.requests).toEqual(['/v1/cleanup']);
  });

  it('says so when the deployed Worker is too old', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ batches: [], hasMore: false }));
    await expect(connect().join({ deviceId: 'a', applied: {}, sequence: 0, record: true })).rejects.toThrow(/deploy the current Worker/);
    vi.restoreAllMocks();
  });

  it('does not let the read-only token acknowledge for a writing device', async () => {
    const member = { deviceId: 'a', applied: { b: 1 }, sequence: 0, record: true };
    await connect().join(member);
    const reader = new CloudflareSyncRemote(NAMESPACE, worker.origin, READ_TOKEN);
    await expect(reader.join({ ...member, applied: { b: 9 } })).rejects.toThrow(/did not accept/);
    expect((await connect().devices()).devices[0].applied).toEqual({ b: 1 });
    await expect(reader.devices()).rejects.toThrow(/401/);
    await expect(reader.retire('a')).rejects.toThrow(/401/);
  });
});

describe('acknowledged cleanup details', () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'memorix-cleanup-')); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  const batch = (deviceId: string, sequence: number): ChangeBatch => ({
    formatVersion: 3, namespace: NAMESPACE, projectId: PROJECT, deviceId, sequence,
    producedAt: '2026-01-01T00:00:00.000Z', entries: [],
  });

  it('is off by default and rejects unknown modes', () => {
    expect(syncCleanupMode({})).toBe('off');
    expect(syncCleanupMode({ MEMORIX_SYNC_CLEANUP: 'auto' })).toBe('auto');
    expect(() => syncCleanupMode({ MEMORIX_SYNC_CLEANUP: 'yes' })).toThrow(/off, acknowledge, auto/);
  });

  it('leaves a detectable gap when a filesystem cleanup is interrupted, and finishes it later', async () => {
    const remote = new FsRemote({ root, namespace: NAMESPACE });
    for (const sequence of [1, 2, 3]) await remote.push(batch('a', sequence));
    for (const deviceId of ['a', 'b']) await remote.join({ deviceId, applied: { a: 3 }, sequence: 3, record: true });
    await runCleanup(remote, { dryRun: false });
    // As if the process had died after the marker and before the last removal.
    const directory = path.join(root, 'projects', NAMESPACE, 'batches', 'a');
    expect(await readdir(directory)).toEqual(['00000000000000000003.jsonl']);
    await cp(path.join(directory, '00000000000000000003.jsonl'), path.join(directory, '00000000000000000002.jsonl'));
    await expect(remote.join({ deviceId: 'c', applied: { a: 2 }, sequence: 0, record: true })).rejects.toThrow(SyncHistoryGapError);
    await runCleanup(remote, { dryRun: false });
    expect(await readdir(directory)).toEqual(['00000000000000000003.jsonl']);
    await expect(remote.push(batch('a', 2))).rejects.toThrow(SyncStaleReplicaError);
  });

  it.each([
    ['object store', () => new ObjectStoreRemote({} as never, NAMESPACE)],
    ['Postgres', () => new PostgresSyncRemote({} as never, NAMESPACE)],
    ['GitHub', () => new GitHubRemote({ repo: 'example/relay', branch: 'main', token: 'synthetic', namespace: NAMESPACE } as never)],
  ])('is refused by the %s relay, which does not track devices', async (_name, create) => {
    // The clients are empty, so any attempt to read or delete would fail differently.
    await expect(runCleanup(create(), { dryRun: false })).rejects.toThrow(/does not support acknowledged cleanup/);
  });

  it('runs automatic cleanup at most once per interval', async () => {
    const store = new SqliteBackend();
    await store.init(root);
    const sync = createSqliteSyncStore(root, store, PROJECT);
    const start = Date.now();
    expect(sync.claimCleanup(start)).toBe(true);
    expect(sync.claimCleanup(start + 60_000)).toBe(false);
    expect(sync.claimCleanup(start + 7 * 3_600_000)).toBe(true);
    closeAllDatabases();
  });
});
