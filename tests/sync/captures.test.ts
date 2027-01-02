import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { Observation } from '../../src/types.js';
import { SqliteBackend } from '../../src/store/sqlite-store.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { createSqliteSyncStore } from '../../src/sync/store-port.js';
import { runSync } from '../../src/sync/engine.js';
import { isHookCapture } from '../../src/memory/hook-captures.js';
import { captureSharing } from '../../src/sync/policy.js';
import { FsRemote } from '../../src/sync/adapters/fs.js';
import { userSyncNamespace, USER_SYNC_SCOPE_ID } from '../../src/sync/namespace.js';
import type { ChangeBatch } from '../../src/sync/types.js';

const HOOK_ACTOR = `hook:${'a1'.repeat(12)}`;
const DAY = 86_400_000;
const ENV = ['MEMORIX_SYNC_USER_NAMESPACE', 'MEMORIX_SYNC_CAPTURES', 'MEMORIX_SYNC_CAPTURE_DAYS'];

function note(id: number, title: string, extra: Partial<Observation> = {}): Observation {
  return {
    id, entityName: 'sync-test', type: 'what-changed', title, narrative: title, facts: [], filesModified: [],
    concepts: [], tokens: 1, createdAt: new Date().toISOString(), projectId: 'org/app', status: 'active',
    visibility: 'project', admissionState: 'qualified', ...extra,
  } as Observation;
}

function capture(id: number, title: string, extra: Partial<Observation> = {}): Observation {
  return note(id, title, {
    visibility: 'personal', sourceDetail: 'hook', createdByAgentId: HOOK_ACTOR,
    admissionState: 'candidate', valueCategory: 'contextual', ...extra,
  });
}

const trace = (id: number, title: string) => capture(id, title, { admissionState: 'ephemeral', valueCategory: 'ephemeral' });

describe('automatic capture sync', () => {
  let roots: string[] = [];
  let relay = '';
  const saved = { ...process.env };

  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'memorix-sync-captures-'));
    roots.push(dir);
    return dir;
  }

  async function device(rows: Observation[] = []) {
    const dataDir = await tempDir();
    const store = new SqliteBackend();
    await store.init(dataDir);
    for (const row of rows) await store.insert(row);
    const find = async (title: string) => (await store.loadAll()).find((row) => row.title === title);
    return {
      store,
      find,
      titles: async () => (await store.loadAll()).map((row) => row.title).sort(),
      archive: async (title: string) => {
        const { id } = (await find(title))!;
        await store.atomic(async (tx) => { await tx.setStatus(id, 'archived', 'active'); });
      },
      sync: async (level?: string, remote = new FsRemote({ root: relay, namespace: userSyncNamespace() })) => {
        if (level === undefined) delete process.env.MEMORIX_SYNC_CAPTURES;
        else process.env.MEMORIX_SYNC_CAPTURES = level;
        const port = createSqliteSyncStore(dataDir, store, USER_SYNC_SCOPE_ID, { scope: 'user' });
        return runSync(port, remote, { deviceId: port.deviceId(), dryRun: false, push: true, pull: true });
      },
    };
  }

  async function relayText(): Promise<string> {
    const files = (await readdir(relay, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
    return (await Promise.all(files.map((file) => readFile(path.join(file.parentPath, file.name), 'utf8')))).join('\n');
  }

  beforeEach(async () => {
    process.env.MEMORIX_SYNC_USER_NAMESPACE = 'test-user';
    delete process.env.MEMORIX_SYNC_CAPTURE_DAYS;
    relay = await tempDir();
  });

  afterEach(async () => {
    closeAllDatabases();
    for (const name of ENV) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    for (const root of roots) await rm(root, { recursive: true, force: true });
    roots = [];
  });

  it('sends no capture unless the setting is on', async () => {
    const a = await device([note(1, 'shared'), capture(2, 'edit'), trace(3, 'command')]);
    for (const level of [undefined, 'off']) {
      const report = await a.sync(level);
      expect(report.excluded).toBe(2);
    }
    const text = await relayText();
    expect(text).toContain('shared');
    expect(text).not.toContain(HOOK_ACTOR);
  });

  it('exchanges captures between three devices without changing them', async () => {
    const a = await device([capture(1, 'edit on a'), trace(2, 'command on a')]);
    const b = await device([capture(1, 'edit on b')]);
    const c = await device([note(1, 'note on c')]);
    for (let round = 0; round < 2; round++) for (const each of [a, b, c]) await each.sync('all');
    for (const each of [a, b, c]) {
      expect(await each.titles()).toEqual(['command on a', 'edit on a', 'edit on b', 'note on c']);
      expect(await each.find('command on a')).toMatchObject({
        visibility: 'personal', admissionState: 'ephemeral', valueCategory: 'ephemeral', createdByAgentId: HOOK_ACTOR,
      });
      expect(await each.find('edit on b')).toMatchObject({ visibility: 'personal', admissionState: 'candidate' });
      expect(await each.sync('all')).toMatchObject({ pushed: 0, conflicts: 0 });
    }
  });

  it('carries only candidates at the candidates level', async () => {
    const a = await device([capture(1, 'edit'), trace(2, 'command')]);
    const b = await device();
    await a.sync('candidates');
    await b.sync('all');
    expect(await b.titles()).toEqual(['edit']);
  });

  it('keeps private, team, targeted and orchestration records local', async () => {
    const a = await device([
      capture(1, 'private note', { sourceDetail: 'explicit', createdByAgentId: 'agent-1', admissionState: undefined }),
      capture(2, 'private draft', { sourceDetail: 'explicit' }),
      capture(3, 'unknown writer', { createdByAgentId: undefined }),
      capture(4, 'orchestration', { createdByAgentId: `orchestrator:${'a1'.repeat(12)}` }),
      capture(5, 'targeted', { sharedWithAgentIds: ['agent-2'] }),
      capture(6, 'team note', { visibility: 'team' }),
      capture(7, 'named topic', { topicKey: 'topic' }),
      capture(8, 'edit'),
    ]);
    expect((await a.sync('all')).pushed).toBe(1);
    const b = await device();
    await b.sync('all');
    expect(await b.titles()).toEqual(['edit']);
  });

  it('redacts recognized credentials in every shared field of a capture', async () => {
    const value = 'synthetic-value-1';
    const a = await device([capture(1, `Ran: deploy token=${value}`, {
      narrative: `export AWS_SECRET_ACCESS_KEY=${value}\ncurl -H "Authorization: Bearer ${value}${value}"`,
      facts: [`Command: login password=${value}`], concepts: [`api_key=${value}`], entityName: `secret=${value}`,
    })]);
    expect((await a.sync('all')).redacted).toBe(1);
    const text = await relayText();
    expect(text).toContain('[REDACTED]');
    expect(text).not.toContain(value);
    expect((await a.store.getById(1))!.concepts).toEqual([`api_key=${value}`]);
  });

  it('keeps a capture local when it holds the cut start of a token', async () => {
    const token = `gh${'p_'}${'Synthetic0'.repeat(4)}`;
    const a = await device([
      capture(1, `Ran: curl -H "X-Auth: ${token.slice(0, 12)}`),
      capture(2, 'edit', { narrative: `X-Auth: ${token}` }),
    ]);
    expect((await a.sync('all')).pushed).toBe(1);
    expect(await relayText()).not.toContain(token.slice(0, 12));
  });

  it('keeps a capture local when it holds the cut start of a prefixed key', async () => {
    const a = await device([
      capture(1, 'project key', { narrative: `use ${'sk-'}proj-Ab1` }),
      capture(2, 'vendor key', { narrative: `use ${'sk-'}ant-api03-Ab1` }),
      capture(3, 'edit'),
    ]);
    expect((await a.sync('all')).pushed).toBe(1);
    expect(await relayText()).not.toMatch(/sk-(?:proj|ant)/);
  });

  it('skips and counts captures on a device with the setting off, and fetches them later', async () => {
    const a = await device([note(1, 'shared'), capture(2, 'edit'), trace(3, 'command')]);
    const b = await device();
    await a.sync('all');
    expect(await b.sync()).toMatchObject({ applied: 1, capturesSkipped: 2 });
    expect(await b.titles()).toEqual(['shared']);
    expect((await b.sync()).pulledBatches).toBe(0);
    expect(await b.sync('candidates')).toMatchObject({ applied: 1, capturesSkipped: 1 });
    expect(await b.titles()).toEqual(['edit', 'shared']);
    await b.sync('all');
    expect(await b.titles()).toEqual(['command', 'edit', 'shared']);
  });

  it('deletes nothing elsewhere when the setting is lowered or switched off', async () => {
    const a = await device([capture(1, 'edit'), trace(2, 'command')]);
    const b = await device();
    await a.sync('all');
    await b.sync('all');
    expect((await a.sync('candidates')).pushed).toBe(0);
    expect((await a.sync()).pushed).toBe(0);
    await b.sync('all');
    expect(await b.titles()).toEqual(['command', 'edit']);
    expect(await a.titles()).toEqual(['command', 'edit']);
  });

  it('still shares the deletion of an exchanged capture while the setting is off', async () => {
    const a = await device([capture(1, 'edit'), capture(2, 'unwanted')]);
    const b = await device();
    await a.sync('all');
    await b.sync('all');
    await a.store.remove(2);
    expect((await a.sync()).pushed).toBe(1);
    await b.sync();
    expect(await b.titles()).toEqual(['edit']);
  });

  it('does not send a queued capture after the setting is switched off', async () => {
    class Offline extends FsRemote {
      override async push(_batch: ChangeBatch): Promise<void> { throw new Error('connection lost'); }
    }
    const a = await device([note(1, 'shared'), capture(2, 'edit')]);
    await expect(a.sync('all', new Offline({ root: relay, namespace: userSyncNamespace() }))).rejects.toThrow('connection lost');
    await a.sync();
    const text = await relayText();
    expect(text).toContain('shared');
    expect(text).not.toContain(HOOK_ACTOR);
  });

  it('sends only recent captures and does not delete them elsewhere when they age', async () => {
    const old = new Date(Date.now() - 8 * DAY).toISOString();
    const a = await device([capture(1, 'recent'), capture(2, 'old', { createdAt: old })]);
    const b = await device();
    process.env.MEMORIX_SYNC_CAPTURE_DAYS = '30';
    await a.sync('all');
    await b.sync('all');
    delete process.env.MEMORIX_SYNC_CAPTURE_DAYS;
    expect((await a.sync('all')).pushed).toBe(0);
    await b.sync('all');
    expect(await b.titles()).toEqual(['old', 'recent']);

    const c = await device([capture(1, 'c recent'), capture(2, 'c old', { createdAt: old })]);
    await c.sync('all');
    expect(await relayText()).not.toContain('c old');
  });

  it('leaves retention to each device but shares a deletion', async () => {
    const a = await device([capture(1, 'edit'), capture(2, 'unwanted')]);
    const b = await device();
    await a.sync('all');
    await b.sync('all');
    await a.archive('edit');
    await b.archive('unwanted');
    expect((await a.sync('all')).pushed).toBe(0);
    expect((await b.sync('all')).pushed).toBe(0);
    expect((await b.find('edit'))!.status).toBe('active');
    await a.store.remove(2);
    await a.sync('all');
    await b.sync('all');
    expect(await b.titles()).toEqual(['edit']);
  });

  it('keeps automatic qualification private and ships only the separate reviewed decision', async () => {
    const a = await device([capture(1, 'edit')]);
    const b = await device();
    const c = await device();
    await a.sync('all');
    await b.sync('all');
    await c.sync();
    await b.archive('edit');
    await a.store.update(note(1, 'edit', { sourceDetail: 'hook', createdByAgentId: HOOK_ACTOR }));
    await a.sync('all');
    await b.sync('all');
    await c.sync();
    expect(await b.find('edit')).toMatchObject({ visibility: 'personal', status: 'archived' });
    expect(await c.find('edit')).toBeUndefined();
    await a.store.insert(note(2, 'reviewed edit'));
    await a.sync('all');
    for (const each of [b, c]) {
      await each.sync();
      expect(await each.find('reviewed edit')).toMatchObject({ visibility: 'project', admissionState: 'qualified', status: 'active' });
    }
    expect(await b.titles()).toEqual(['edit', 'reviewed edit']);
    expect(await c.titles()).toEqual(['reviewed edit']);
  });

  it('refuses unknown values', () => {
    expect(captureSharing({})).toEqual({ level: 'off', maxAgeDays: 7 });
    expect(captureSharing({ MEMORIX_SYNC_CAPTURES: ' All ', MEMORIX_SYNC_CAPTURE_DAYS: '30' })).toEqual({ level: 'all', maxAgeDays: 30 });
    for (const value of ['', 'on', 'true', '1', 'candidate']) {
      expect(() => captureSharing({ MEMORIX_SYNC_CAPTURES: value })).toThrow('MEMORIX_SYNC_CAPTURES');
    }
    for (const value of ['', '0', '-1', '1.5', '366', 'week']) {
      expect(() => captureSharing({ MEMORIX_SYNC_CAPTURE_DAYS: value })).toThrow('MEMORIX_SYNC_CAPTURE_DAYS');
    }
  });

  it('does not treat a promoted capture as a capture', () => {
    expect(isHookCapture(capture(1, 'edit'))).toBe(true);
    expect(isHookCapture(capture(1, 'edit', { visibility: 'project', admissionState: 'qualified' }))).toBe(false);
  });
});
