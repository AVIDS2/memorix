import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { FsRemote } from '../../src/sync/adapters/fs.js';
import * as relayLock from '../../src/sync/adapters/fs-lock.js';
import { isCleanupMarker, planCleanup, runCleanup, SyncHistoryGapError } from '../../src/sync/cleanup.js';
import type { ChangeBatch } from '../../src/sync/types.js';

const NAMESPACE = 'user-lock-test';
let bundles: string;
let script: string;
let root: string;
const children: ChildProcess[] = [];

beforeAll(async () => {
  bundles = await mkdtemp(path.join(os.tmpdir(), 'memorix-relay-child-'));
  script = path.join(bundles, 'child.mjs');
  await build({
    entryPoints: [fileURLToPath(new URL('./fs-relay-child.ts', import.meta.url))],
    outfile: script, bundle: true, platform: 'node', format: 'esm', logLevel: 'error',
  });
}, 60_000);
afterAll(async () => { await rm(bundles, { recursive: true, force: true }); });

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'memorix-relay-lock-'));
  const relay = connect();
  for (const sequence of [1, 2, 3]) await relay.push(batch(sequence));
  for (const deviceId of ['a', 'b']) await relay.join(member(deviceId, 3));
});
afterEach(async () => {
  for (const child of children.splice(0)) await stop(child);
  await rm(root, { recursive: true, force: true });
});

const connect = (machine?: string | null) => new FsRemote({ root, namespace: NAMESPACE, machine });
const member = (deviceId: string, applied: number) => ({
  deviceId, applied: { a: applied }, sequence: deviceId === 'a' ? 3 : 0, record: true,
});
const batch = (sequence: number): ChangeBatch => ({
  formatVersion: 3, namespace: NAMESPACE, projectId: 'example/project', deviceId: 'a', sequence,
  producedAt: '2026-01-01T00:00:00.000Z', entries: [],
});
const stored = async () => (await connect().pull({}, 100)).batches
  .filter((item) => !isCleanupMarker(item)).map((item) => item.sequence);

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await gone;
}

/** The driver the started processes use; contention looks different in each. */
let driver: 'node' | 'default' = 'default';

function start(job: object) {
  const child = spawn(process.execPath, ['--no-warnings', script, JSON.stringify({ root, namespace: NAMESPACE, ...job })], {
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
    env: { ...process.env, NODE_PATH: path.resolve('node_modules'), MEMORIX_SQLITE_DRIVER: driver === 'node' ? 'node' : '' },
  });
  children.push(child);
  const seen: any[] = [];
  const waiting: Array<() => void> = [];
  createInterface({ input: child.stdout! }).on('line', (line) => {
    seen.push(JSON.parse(line));
    for (const wake of waiting.splice(0)) wake();
  });
  const reach = async (state: string): Promise<any> => {
    for (;;) {
      const message = seen.find((item) => item.state === state);
      if (message) return message;
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
  };
  return { child, reach, release: () => child.stdin!.write('go\n') };
}

const BEFORE_MARKER = { call: 'rename', path: '/batches/' };
const BEFORE_REMOVAL = { call: 'rm', path: '/batches/.*\\.jsonl$' };
const BEFORE_RECORD = { call: 'rename', path: '/devices/' };
/** Long enough for an unguarded operation to finish, short enough to wait for. */
const settled = (operation: Promise<unknown>) => Promise.race([
  operation, new Promise((resolve) => setTimeout(resolve, 1500)),
]);

/** The rule: what a waited-for device has not applied is still there, unless that device was refused. */
async function expectNothingLost(join: { error?: string }): Promise<void> {
  if (join.error) expect(join.error).toBe('SyncHistoryGapError');
  else expect(await stored()).toEqual(expect.arrayContaining([2, 3]));
}

describe.each(['default', 'node'] as const)('filesystem relay shared by separate processes (%s SQLite driver)', (name) => {
  beforeEach(() => { driver = name; });

  it('does not accept a lower position while a cleanup is deleting', async () => {
    const cleanup = start({ action: 'cleanup', hold: BEFORE_MARKER });
    await cleanup.reach('held');
    const join = start({ action: 'join', member: member('b', 1) });
    await join.reach('started');
    await settled(join.reach('done'));
    cleanup.release();
    expect((await cleanup.reach('done')).error).toBeUndefined();
    await expectNothingLost(await join.reach('done'));
  }, 30_000);

  it('does not delete while a device is reporting a lower position', async () => {
    const join = start({ action: 'join', member: member('b', 1), hold: BEFORE_RECORD });
    await join.reach('held');
    const cleanup = start({ action: 'cleanup' });
    await cleanup.reach('started');
    await settled(cleanup.reach('done'));
    join.release();
    const joined = await join.reach('done');
    expect((await cleanup.reach('done')).error).toBeUndefined();
    await expectNothingLost(joined);
    // The device was accepted, so the outdated cutoff no longer counts.
    expect(joined.error).toBeUndefined();
    expect(await stored()).toEqual([1, 2, 3]);
  }, 30_000);

  it.each([['marker', BEFORE_MARKER], ['removal', BEFORE_REMOVAL]])(
    'recovers when a cleanup is killed before its first %s', async (_step, hold) => {
      const cleanup = start({ action: 'cleanup', hold });
      await cleanup.reach('held');
      await stop(cleanup.child);

      const join = start({ action: 'join', member: member('b', 1) });
      await expectNothingLost(await join.reach('done'));
      await connect().join(member('b', 3));
      await runCleanup(connect(), { dryRun: false });
      expect(await stored()).toEqual([]);
      await expect(connect().join(member('late', 0))).rejects.toBeInstanceOf(SyncHistoryGapError);
    }, 30_000);

  it('recovers when a device is killed while it reports its position', async () => {
    const join = start({ action: 'join', member: member('b', 1), hold: BEFORE_RECORD });
    await join.reach('held');
    await stop(join.child);
    expect(await runCleanup(connect(), { dryRun: false })).toMatchObject({ deleted: 3 });
  }, 30_000);

  it('refuses an event that a cleanup overtook while it was being written', async () => {
    await connect().push(batch(5));
    for (const deviceId of ['a', 'b']) await connect().join({ ...member(deviceId, 5), sequence: 5 });
    // A restored copy without cleanup reuses a number the other devices are past.
    const push = start({ action: 'push', batch: batch(4), hold: { call: 'rename', path: '/batches/' } });
    await push.reach('held');
    expect((await runCleanup(connect(), { dryRun: false })).deleted).toBe(4);
    push.release();
    expect((await push.reach('done')).error).toBe('SyncStaleReplicaError');
    await runCleanup(connect(), { dryRun: false });
    expect(await stored()).toEqual([]);
  }, 30_000);
});

describe('filesystem relay without a shared lock', () => {
  const refusal = [{ reason: 'separate-lock', deviceId: 'b' }];

  it('keeps everything once a device uses the directory from another machine', async () => {
    await connect('other-machine').join(member('b', 3));
    for (const dryRun of [true, false]) {
      expect(await runCleanup(connect(), { dryRun })).toMatchObject({ candidates: 0, deleted: 0, through: {}, blockers: refusal });
    }
    expect(await connect().compact({ a: 3 }, { acknowledged: true })).toEqual({ candidates: 0, deleted: 0 });
    expect(await stored()).toEqual([1, 2, 3]);
    // Back on this machine, or retired, it no longer stands in the way.
    await connect().join(member('b', 3));
    expect((await runCleanup(connect(), { dryRun: false })).deleted).toBe(3);
  });

  it('keeps everything where locks cannot be trusted, but still syncs', async () => {
    await rm(path.join(root, 'projects', NAMESPACE, 'cleanup-lock.db'));
    const remote = connect(null);
    for (const deviceId of ['a', 'b']) await remote.join(member(deviceId, 3));
    expect((await remote.pull({}, 10)).batches).toHaveLength(3);
    const report = await runCleanup(remote, { dryRun: false });
    expect(report).toMatchObject({ deleted: 0, blockers: [{ reason: 'separate-lock' }, { reason: 'separate-lock' }] });
    expect(await stored()).toEqual([1, 2, 3]);
    // No lock file is left on a share that may not support one.
    expect(await readdir(path.join(root, 'projects', NAMESPACE))).toEqual(['batches', 'devices']);
  });

  it('does not delete when the lock was unavailable only at the start', async () => {
    const domain = vi.spyOn(relayLock, 'lockDomain').mockResolvedValueOnce(null);
    try {
      expect(await connect().compact({ a: 3 }, { acknowledged: true })).toEqual({ candidates: 0, deleted: 0 });
      expect(domain).toHaveBeenCalled();
    } finally {
      domain.mockRestore();
    }
    expect(await stored()).toEqual([1, 2, 3]);
  });

  it('keeps everything when a file synchronization tool left a second copy of a position', async () => {
    const devices = path.join(root, 'projects', NAMESPACE, 'devices');
    await writeFile(path.join(devices, 'b (conflicted copy).json'), JSON.stringify({ deviceId: 'b', applied: { a: 1 }, retired: false, seenAt: '' }));
    expect(planCleanup(await connect().devices())).toMatchObject({ through: {}, blockers: refusal });
    expect((await runCleanup(connect(), { dryRun: false })).deleted).toBe(0);
    expect((await readdir(devices)).length).toBe(3);
  });
});
