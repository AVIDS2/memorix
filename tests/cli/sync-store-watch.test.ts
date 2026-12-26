import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCommand } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import syncCommand from '../../src/cli/commands/sync.js';
import { resetObservationStore } from '../../src/store/obs-store.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { SqliteBackend } from '../../src/store/sqlite-store.js';
import { acquireLock, releaseLock } from '../../src/store/file-lock.js';

let root: string;
let dataDir: string;
let exitCode: typeof process.exitCode;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'memorix-watch-'));
  dataDir = path.join(root, 'data');
  exitCode = process.exitCode;
  process.exitCode = undefined;
  vi.stubEnv('MEMORIX_DATA_DIR', dataDir);
  vi.stubEnv('MEMORIX_SYNC_PROVIDER', 'fs');
  vi.stubEnv('MEMORIX_SYNC_USER_NAMESPACE', 'watch-test');
  vi.stubEnv('MEMORIX_SYNC_FS_ROOT', path.join(root, 'relay'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  resetObservationStore();
  closeAllDatabases();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = exitCode;
  await rm(root, { recursive: true, force: true });
});

const watch = (...flags: string[]) => runCommand(syncCommand, {
  rawArgs: ['store', 'watch', '--scope', 'user', '--json', ...flags],
});

describe('sync store watch', () => {
  it.each(['0', '4', '5.5', '3601', 'abc'])('rejects interval %s', async (value) => {
    await watch(`--interval=${value}`);
    expect(process.exitCode).toBe(2);
    expect(vi.mocked(console.error).mock.calls.flat().join(' ')).toMatch(/interval/);
  });

  it('rejects contradictory directions', async () => {
    await watch('--pull-only', '--push-only');
    expect(process.exitCode).toBe(2);
    expect(vi.mocked(console.error).mock.calls.flat().join(' ')).toMatch(/cannot be combined/);
  });

  it('runs immediately, honors pull-only, and exits cleanly on SIGTERM', async () => {
    const db = new SqliteBackend();
    await db.init(dataDir);
    await db.insert({
      id: 1, projectId: 'example/project', entityName: 'example', type: 'decision',
      title: 'Local fixture', narrative: '', facts: [], concepts: [], filesModified: [],
      tokens: 0, createdAt: '2026-01-01T00:00:00.000Z', status: 'active', visibility: 'project',
    });
    const previousHandlers = process.listenerCount('SIGTERM');
    const output = vi.spyOn(console, 'log').mockImplementation(() => { process.emit('SIGTERM'); });
    await watch('--pull-only');
    expect(output).toHaveBeenCalledTimes(1);
    expect(JSON.parse(output.mock.calls[0][0])).toMatchObject({ pushed: 0, scope: 'user', remote: 'fs' });
    expect(process.exitCode).toBeUndefined();
    expect(process.listenerCount('SIGTERM')).toBe(previousHandlers);
  });

  it('does not start another sync while the store lock is held', async () => {
    const db = new SqliteBackend();
    await db.init(dataDir);
    const lock = path.join(dataDir, '.memorix-sync.lock');
    await acquireLock(lock);
    const controller = setTimeout(() => process.emit('SIGINT'), 75);
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await watch();
      expect(output).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    } finally {
      clearTimeout(controller);
      await releaseLock(lock);
    }
  });

  it('can stop after an adapter error without emitting a failed exit status', async () => {
    await writeFile(path.join(root, 'relay'), 'not a directory');
    vi.mocked(console.error).mockImplementation(() => { process.emit('SIGINT'); });
    await watch();
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBeUndefined();
  });
});
