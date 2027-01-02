import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { Observation } from '../../src/types.js';
import { SqliteBackend } from '../../src/store/sqlite-store.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { createSqliteSyncStore } from '../../src/sync/store-port.js';
import { runSync } from '../../src/sync/engine.js';
import { FsRemote } from '../../src/sync/adapters/fs.js';
import { syncNamespace } from '../../src/sync/namespace.js';

// Switches the command line rules off to act as a device with the old filter.
const filter = vi.hoisted(() => ({ old: false }));
vi.mock('../../src/memory/command-credentials.js', async (load) => {
  const real = await load<typeof import('../../src/memory/command-credentials.js')>();
  return { redactCommandCredentials: (text: string) => (filter.old ? text : real.redactCommandCredentials(text)) };
});

const PROJECT = 'org/project';
const V = 'made-up-value';
const SECRET_TEXT = `mysql -u root -p${V} shop`;
const MASKED_TEXT = 'mysql -u root -p[REDACTED] shop';

const note = (id: number, narrative: string): Observation => ({
  id, entityName: 'sync-test', type: 'decision', title: `note ${id}`, narrative, facts: [], filesModified: [],
  concepts: [], tokens: 1, createdAt: '2026-01-01T00:00:00.000Z', projectId: PROJECT, status: 'active',
  source: 'manual', visibility: 'project', admissionState: 'qualified',
} as Observation);

describe('upgrading the credential filter with rows already on the relay', () => {
  const oldFingerprint = process.env.MEMORIX_SYNC_DEVICE_FINGERPRINT;
  let roots: string[] = [];
  let relay = '';

  beforeEach(async () => {
    relay = await tempDir();
  });
  afterEach(async () => {
    filter.old = false;
    closeAllDatabases();
    for (const root of roots) await rm(root, { recursive: true, force: true });
    roots = [];
    if (oldFingerprint === undefined) delete process.env.MEMORIX_SYNC_DEVICE_FINGERPRINT;
    else process.env.MEMORIX_SYNC_DEVICE_FINGERPRINT = oldFingerprint;
  });

  async function tempDir() {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'memorix-redaction-upgrade-'));
    roots.push(dir);
    return dir;
  }

  async function device(name: string, rows: Observation[] = []) {
    const dir = await tempDir();
    const store = new SqliteBackend();
    await store.init(dir);
    for (const row of rows) await store.insert(row);
    const remote = new FsRemote({ root: relay, namespace: syncNamespace(PROJECT) });
    return {
      store,
      async sync(version: 'old' | 'new') {
        filter.old = version === 'old';
        process.env.MEMORIX_SYNC_DEVICE_FINGERPRINT = name;
        const port = createSqliteSyncStore(dir, store, PROJECT);
        const report = await runSync(port, remote, { deviceId: port.deviceId(), push: true, pull: true, dryRun: false });
        filter.old = false;
        return report;
      },
      text: async (title: string) => (await store.loadAll()).find((row) => row.title === title)?.narrative,
    };
  }

  async function relayFiles() {
    const files: string[] = [];
    for (const entry of await readdir(relay, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) files.push(await readFile(path.join(entry.parentPath, entry.name), 'utf8'));
    }
    return files;
  }

  it('resends only affected rows, once, and leaves local text alone', async () => {
    const a = await device('a', [note(1, SECRET_TEXT), note(2, 'plain text')]);
    const b = await device('b');
    await a.sync('old');
    await b.sync('old');
    expect((await relayFiles()).join()).toContain(V);
    const before = (await relayFiles()).length;

    const upgraded = await a.sync('new');
    expect(upgraded.pushed).toBe(1);
    expect(upgraded.conflicts).toBe(0);
    const added = (await relayFiles()).length - before;
    expect(added).toBe(1);
    expect(await a.text('note 1')).toBe(SECRET_TEXT);
    expect((await a.sync('new')).pushed).toBe(0);
    // Batches are append-only: the copy sent earlier is still there.
    expect((await relayFiles()).join()).toContain(V);
  });

  it('an upgraded reader leaves the resend to the device that wrote the row', async () => {
    const a = await device('a', [note(1, SECRET_TEXT)]);
    const b = await device('b');
    await a.sync('old');
    await b.sync('old');
    expect((await b.sync('new')).pushed).toBe(0);
    expect(await b.text('note 1')).toBe(SECRET_TEXT);

    await a.sync('new');
    const report = await b.sync('new');
    expect(report.applied).toBe(1);
    expect(report.conflicts).toBe(0);
    // The reader had the clear text already and keeps it as its local original.
    expect(await b.text('note 1')).toBe(SECRET_TEXT);
    expect((await b.sync('new')).pushed).toBe(0);
    expect((await a.sync('new')).pushed).toBe(0);
  });

  it('devices with the old and the new filter settle without sending rows back and forth', async () => {
    const a = await device('a', [note(1, SECRET_TEXT)]);
    const b = await device('b');
    await a.sync('old');
    await b.sync('old');
    await a.sync('new');
    const report = await b.sync('old');
    expect(report.applied).toBe(1);
    expect(report.conflicts).toBe(0);
    expect(await b.text('note 1')).toBe(MASKED_TEXT);
    for (let round = 0; round < 3; round++) {
      expect((await b.sync('old')).pushed).toBe(0);
      expect((await a.sync('new')).pushed).toBe(0);
    }
    expect(await a.text('note 1')).toBe(SECRET_TEXT);
  });

  it('an edit from an upgraded device replaces the clear text on a device that was not upgraded', async () => {
    const a = await device('a', [note(1, SECRET_TEXT)]);
    const b = await device('b');
    await a.sync('old');
    await b.sync('old');
    const copy = (await b.store.loadAll())[0];
    await b.store.update({ ...copy, facts: ['added on b'] });
    expect((await b.sync('new')).pushed).toBe(1);
    // The old filter cannot tell that the masked text stands for its original.
    const report = await a.sync('old');
    expect(report.applied).toBe(1);
    expect(report.conflicts).toBe(0);
    expect(await a.text('note 1')).toBe(MASKED_TEXT);
  });

  it('the same edit keeps the original once both devices are upgraded', async () => {
    const a = await device('a', [note(1, SECRET_TEXT)]);
    const b = await device('b');
    await a.sync('old');
    await b.sync('old');
    await a.sync('new');
    await b.sync('new');
    const copy = (await b.store.loadAll())[0];
    await b.store.update({ ...copy, facts: ['added on b'] });
    expect((await b.sync('new')).pushed).toBe(1);
    const report = await a.sync('new');
    expect(report.applied).toBe(1);
    expect(report.conflicts).toBe(0);
    expect(await a.text('note 1')).toBe(SECRET_TEXT);
    expect((await a.store.loadAll())[0].facts).toEqual(['added on b']);
    expect((await a.sync('new')).pushed).toBe(0);
  });

  it('a new row never reaches the relay in clear text from an upgraded device', async () => {
    const a = await device('a', [note(1, SECRET_TEXT)]);
    const b = await device('b');
    expect((await a.sync('new')).redacted).toBe(1);
    await b.sync('old');
    expect(await b.text('note 1')).toBe(MASKED_TEXT);
    expect((await b.sync('old')).pushed).toBe(0);
    expect((await relayFiles()).join()).not.toContain(V);
  });
});
