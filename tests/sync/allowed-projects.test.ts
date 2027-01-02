import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { Observation } from '../../src/types.js';
import { SqliteBackend } from '../../src/store/sqlite-store.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { createSqliteSyncStore } from '../../src/sync/store-port.js';
import { runSync } from '../../src/sync/engine.js';
import { FsRemote } from '../../src/sync/adapters/fs.js';
import { userSyncNamespace, USER_SYNC_SCOPE_ID } from '../../src/sync/namespace.js';
import type { ChangeBatch } from '../../src/sync/types.js';

const OPEN = 'org/open';
const CLOSED = 'org/closed';

function observation(id: number, title: string, projectId: string): Observation {
  return {
    id, entityName: 'sync-test', type: 'decision', title, narrative: title, facts: [], filesModified: [],
    concepts: [], tokens: 1, createdAt: '2026-01-01T00:00:00.000Z', projectId, status: 'active',
    source: 'manual', visibility: 'project', admissionState: 'qualified',
  } as Observation;
}

/** Fails a push before or after the batch reached the relay. */
class FlakyRemote extends FsRemote {
  constructor(options: { root: string; namespace: string }, private readonly delivered: boolean) { super(options); }
  override async push(batch: ChangeBatch): Promise<void> {
    if (this.delivered) await super.push(batch);
    throw new Error('connection lost');
  }
}

describe('allowed sync projects', () => {
  let roots: string[] = [];
  let relay = '';
  const saved = { ...process.env };

  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'memorix-sync-projects-'));
    roots.push(dir);
    return dir;
  }

  async function device(rows: Observation[] = []) {
    const dataDir = await tempDir();
    const store = new SqliteBackend();
    await store.init(dataDir);
    for (const row of rows) await store.insert(row);
    return {
      store,
      titles: async () => (await store.loadAll()).map((row) => row.title).sort(),
      sync: async (projects?: string, remote = new FsRemote({ root: relay, namespace: userSyncNamespace() }), only?: 'push' | 'pull') => {
        if (projects === undefined) delete process.env.MEMORIX_SYNC_PROJECTS;
        else process.env.MEMORIX_SYNC_PROJECTS = projects;
        const port = createSqliteSyncStore(dataDir, store, USER_SYNC_SCOPE_ID, { scope: 'user' });
        return runSync(port, remote, { deviceId: port.deviceId(), dryRun: false, push: only !== 'pull', pull: only !== 'push' });
      },
    };
  }

  async function relayText(): Promise<string> {
    const files = (await readdir(relay, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
    return (await Promise.all(files.map((file) => readFile(path.join(file.parentPath, file.name), 'utf8')))).join('\n');
  }

  const flaky = (delivered: boolean) => new FlakyRemote({ root: relay, namespace: userSyncNamespace() }, delivered);

  beforeEach(async () => {
    process.env.MEMORIX_SYNC_USER_NAMESPACE = 'test-user';
    relay = await tempDir();
  });

  afterEach(async () => {
    closeAllDatabases();
    for (const name of ['MEMORIX_SYNC_USER_NAMESPACE', 'MEMORIX_SYNC_PROJECTS']) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    for (const root of roots) await rm(root, { recursive: true, force: true });
    roots = [];
  });

  it('sends only notes of allowed projects', async () => {
    const a = await device([observation(1, 'open note', OPEN), observation(2, 'closed note', CLOSED)]);
    const report = await a.sync(` ${OPEN} , org/other`);
    expect(report.pushed).toBe(1);
    expect(report.excluded).toBe(1);
    const text = await relayText();
    expect(text).toContain('open note');
    expect(text).not.toContain('closed');
  });

  it('stores only notes of allowed projects', async () => {
    const a = await device([observation(1, 'open note', OPEN), observation(2, 'closed note', CLOSED)]);
    const b = await device();
    await a.sync();
    const report = await b.sync(OPEN);
    expect(await b.titles()).toEqual(['open note']);
    expect(report.applied).toBe(1);
    expect(report.withheld).toBe(1);
  });

  it('does not delete a project elsewhere when it is removed from the list', async () => {
    const a = await device([observation(1, 'open note', OPEN), observation(2, 'closed note', CLOSED)]);
    const b = await device();
    await a.sync();
    await b.sync();
    expect((await a.sync(OPEN)).pushed).toBe(0);
    await b.sync();
    expect(await b.titles()).toEqual(['closed note', 'open note']);
  });

  it('keeps local notes of a removed project when another device deletes them', async () => {
    const a = await device([observation(1, 'open note', OPEN), observation(2, 'closed note', CLOSED)]);
    const b = await device();
    await a.sync();
    await b.sync();
    await a.store.remove(2);
    await a.sync();
    await b.sync(OPEN);
    expect(await b.titles()).toEqual(['closed note', 'open note']);
    await b.sync();
    expect(await b.titles()).toEqual(['open note']);
  });

  it('fetches earlier notes when a project is allowed later', async () => {
    const a = await device([observation(1, 'open note', OPEN), observation(2, 'closed note', CLOSED)]);
    const b = await device();
    await a.sync();
    await b.sync(OPEN);
    await b.sync(`${OPEN},${CLOSED}`);
    expect(await b.titles()).toEqual(['closed note', 'open note']);
    expect((await b.sync(`${OPEN},${CLOSED}`)).pulledBatches).toBe(0);
  });

  it('does not send a queued batch with a project that is no longer allowed', async () => {
    const a = await device([observation(1, 'open note', OPEN), observation(2, 'closed note', CLOSED)]);
    await expect(a.sync(undefined, flaky(false))).rejects.toThrow('connection lost');
    await a.sync(OPEN);
    const text = await relayText();
    expect(text).toContain('open note');
    expect(text).not.toContain('closed');
    await a.sync();
    expect(await relayText()).toContain('closed note');
  });

  it('does not send a queued note that moved to a project that is not allowed', async () => {
    const a = await device([observation(1, 'moved note', OPEN), observation(2, 'open note', OPEN)]);
    await expect(a.sync(OPEN, flaky(false))).rejects.toThrow('connection lost');
    await a.store.update(observation(1, 'moved note', CLOSED));
    await a.sync(OPEN);
    const text = await relayText();
    expect(text).toContain('open note');
    expect(text).not.toContain('moved note');
  });

  it('converges when a withdrawn batch had already reached the relay', async () => {
    const a = await device([observation(1, 'open note', OPEN), observation(2, 'closed note', CLOSED)]);
    const b = await device();
    await expect(a.sync(undefined, flaky(true))).rejects.toThrow('connection lost');
    await b.sync();
    await a.store.update({ ...observation(1, 'open edited', OPEN) });
    await a.store.update({ ...observation(2, 'closed edited', CLOSED) });
    await a.sync(OPEN);
    await b.sync();
    expect(await b.titles()).toEqual(['closed note', 'open edited']);
    await a.sync();
    await b.sync();
    expect(await b.titles()).toEqual(['closed edited', 'open edited']);
  });

  it('does not delete a note elsewhere when it moves to a project that is not allowed', async () => {
    const a = await device([observation(1, 'open note', OPEN)]);
    const b = await device();
    await a.sync(OPEN);
    await b.sync(OPEN);
    await a.store.update(observation(1, 'open note', CLOSED));
    expect((await a.sync(OPEN)).pushed).toBe(0);
    await b.sync(OPEN);
    expect(await b.titles()).toEqual(['open note']);
  });

  it('still ships a deletion whose queued batch was withdrawn', async () => {
    const a = await device([observation(1, 'open note', OPEN), observation(2, 'closed note', CLOSED)]);
    const b = await device();
    await a.sync();
    await b.sync();
    await a.store.remove(1);
    await a.store.remove(2);
    await expect(a.sync(undefined, flaky(false))).rejects.toThrow('connection lost');
    await a.sync(OPEN);
    await b.sync();
    expect(await b.titles()).toEqual(['closed note']);
    await a.sync();
    await b.sync();
    expect(await b.titles()).toEqual([]);
  });

  it('refuses a list without any project', async () => {
    const a = await device([observation(1, 'open note', OPEN)]);
    await expect(a.sync(' , ')).rejects.toThrow('MEMORIX_SYNC_PROJECTS');
  });
});
