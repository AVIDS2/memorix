import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCommand } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import syncCommand from '../../src/cli/commands/sync.js';
import { resetObservationStore } from '../../src/store/obs-store.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { SqliteBackend } from '../../src/store/sqlite-store.js';
import { startWorker, WRITE_TOKEN } from '../sync/worker-loopback.js';

let root: string;
let exitCode: typeof process.exitCode;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'memorix-cleanup-cli-'));
  exitCode = process.exitCode;
  process.exitCode = undefined;
  vi.stubEnv('MEMORIX_SYNC_PROVIDER', 'fs');
  vi.stubEnv('MEMORIX_SYNC_USER_NAMESPACE', 'cleanup-test');
  vi.stubEnv('MEMORIX_SYNC_FS_ROOT', path.join(root, 'relay'));
  vi.stubEnv('MEMORIX_SYNC_CLEANUP', '');
});

afterEach(async () => {
  resetObservationStore();
  closeAllDatabases();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = exitCode;
  await rm(root, { recursive: true, force: true });
});

/** Runs one command as the named device and returns its JSON output. */
async function run(device: string, ...args: string[]): Promise<any> {
  resetObservationStore();
  closeAllDatabases();
  vi.stubEnv('MEMORIX_DATA_DIR', path.join(root, device));
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  await runCommand(syncCommand, { rawArgs: ['store', ...args, '--scope', 'user', '--json'] });
  const text = [...output.mock.calls, ...errors.mock.calls].flat().join('\n');
  output.mockRestore();
  errors.mockRestore();
  return JSON.parse(text);
}

async function addNote(device: string, id = 1): Promise<void> {
  const db = new SqliteBackend();
  await db.init(path.join(root, device));
  await db.insert({
    id, projectId: 'example/project', entityName: 'example', type: 'decision',
    title: 'Fixture', narrative: '', facts: [], concepts: [], filesModified: [],
    tokens: 0, createdAt: '2026-01-01T00:00:00.000Z', status: 'active', visibility: 'project',
  });
}

describe('sync store acknowledged cleanup', () => {
  it('changes nothing by default', async () => {
    await addNote('a');
    for (const device of ['a', 'b', 'a', 'b']) expect(await run(device, 'push')).not.toHaveProperty('cleanup');
    expect((await run('a', 'device', 'list')).devices).toEqual([]);
  });

  it('previews, explains what blocks it, retires a device and cleans up', async () => {
    vi.stubEnv('MEMORIX_SYNC_CLEANUP', 'acknowledge');
    await addNote('a');
    for (const device of ['a', 'b', 'c', 'a', 'b']) await run(device, 'push');
    const preview = await run('a', 'compact', '--acknowledged', '--dry');
    expect(preview).toMatchObject({ candidates: 0, dryRun: true, blockers: [{ reason: 'behind' }] });
    const listed = await run('a', 'device', 'list');
    expect(listed.devices).toHaveLength(3);

    await run('a', 'device', 'retire', preview.blockers[0].deviceId);
    expect(await run('a', 'compact', '--acknowledged', '--dry')).toMatchObject({ candidates: 1, deleted: 0, blockers: [] });
    await run('a', 'compact', '--acknowledged');
    expect(process.exitCode).toBe(2); // needs --yes
    process.exitCode = undefined;
    expect(await run('a', 'compact', '--acknowledged', '--yes')).toMatchObject({ candidates: 1, deleted: 1 });
  });

  it('cleans up on its own only in auto mode', async () => {
    vi.stubEnv('MEMORIX_SYNC_CLEANUP', 'acknowledge');
    await addNote('a');
    for (const device of ['a', 'b', 'a']) await run(device, 'push');
    vi.stubEnv('MEMORIX_SYNC_CLEANUP', 'auto');
    expect(await run('b', 'push')).toMatchObject({ cleanup: { deleted: 1 } });
    expect(await run('b', 'push')).not.toHaveProperty('cleanup');
  });

  it('recovers a full Cloudflare relay without losing the waiting note', async () => {
    const worker = await startWorker('user-cleanup-test');
    try {
      vi.stubEnv('MEMORIX_SYNC_PROVIDER', 'cloudflare');
      vi.stubEnv('MEMORIX_SYNC_CLOUDFLARE_URL', worker.origin);
      vi.stubEnv('MEMORIX_SYNC_CLOUDFLARE_TOKEN', WRITE_TOKEN);
      vi.stubEnv('MEMORIX_SYNC_CLEANUP', 'auto');
      await run('b', 'push');
      await addNote('a');
      await run('a', 'push');
      worker.db.exec('UPDATE sync_storage SET batches = 4096');
      await addNote('a', 2);
      const failed = await run('a', 'push');
      expect(JSON.stringify(failed)).toContain('507');
      const stored = () => worker.db.prepare('SELECT COUNT(*) AS count FROM sync_batches').get().count;
      expect(stored()).toBe(1);

      process.exitCode = undefined;
      for (const device of ['b', 'b', 'a']) await run(device, 'push');
      expect(stored()).toBe(0);
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      expect(await run('a', 'push')).toMatchObject({ pushed: 1 });
      expect(await run('b', 'push')).toMatchObject({ applied: 1 });
      expect(process.exitCode).toBeUndefined();
    } finally {
      await worker.close();
    }
  });

  it('rejects an unknown mode', async () => {
    vi.stubEnv('MEMORIX_SYNC_CLEANUP', 'sometimes');
    await run('a', 'push');
    expect(process.exitCode).toBe(2);
  });
});
