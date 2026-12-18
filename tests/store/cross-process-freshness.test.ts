/**
 * Cross-Process Freshness Integration Test
 *
 * Proves the Phase 1 blocker is resolved:
 *   - Instance A writes to SQLite (bumps storage_generation)
 *   - Instance B's real read path (ensureFreshObservations) detects staleness,
 *     reloads observations[], rebuilds Orama, and sees the new data
 *
 * This test simulates two independent SqliteBackend instances sharing the same
 * DB file, which is exactly what happens when two MCP server processes (or
 * MCP + CLI / MCP + hooks) operate on the same project data directory.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

vi.mock('../../src/embedding/provider.js', () => ({
  getEmbeddingProvider: async () => null,
  isVectorSearchAvailable: async () => false,
  isEmbeddingExplicitlyDisabled: () => true,
  resetProvider: () => {},
}));

import {
  initObservationStore,
  getObservationStore,
  resetObservationStore,
} from '../../src/store/obs-store.js';
import {
  initObservations,
  getAllObservations,
  getObservation,
  getObservationCount,
  ensureFreshObservations,
  prepareSearchIndex,
  refreshObservationsFromStore,
  resetObservationRuntime,
  storeObservation,
} from '../../src/memory/observations.js';
import {
  countIndexedDocuments,
  getDb,
  resetDb,
  searchObservations,
  getTimeline,
} from '../../src/store/orama-store.js';
import { closeAllDatabases, loadBetterSqlite3 } from '../../src/store/sqlite-db.js';
import type { Observation } from '../../src/types.js';

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memorix-freshness-'));
  await resetDb();
});

afterEach(async () => {
  resetObservationStore();
  closeAllDatabases();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

// ── Helper: directly insert into SQLite via a separate backend instance ──
// Simulates "Process A" writing to the shared DB.
function makeObs(id: number, title: string): Observation {
  return {
    id,
    entityName: `entity-${id}`,
    type: 'discovery',
    title,
    narrative: `Narrative for ${title}`,
    facts: [`fact-${id}`],
    filesModified: [],
    concepts: ['freshness-test'],
    tokens: 10,
    createdAt: new Date().toISOString(),
    projectId: 'test/freshness',
    status: 'active',
    source: 'agent',
  } as Observation;
}

describe('Cross-process freshness', () => {
  it('Instance B detects Instance A write via ensureFreshObservations and reloads', async () => {
    // ── Instance B: initialize observations (simulates MCP server startup)
    await initObservations(tmpDir);
    expect(getAllObservations()).toHaveLength(0);
    expect(getObservationCount()).toBe(0);

    // ── Instance A: open a raw connection (simulates a truly separate process)
    const DB = loadBetterSqlite3();
    const rawA = new DB(path.join(tmpDir, 'memorix.db'));
    rawA.prepare(`INSERT OR REPLACE INTO observations (id, entityName, type, title, narrative, facts, filesModified, concepts, tokens, createdAt, projectId, status, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(1, 'entity-1', 'discovery', 'Written by Process A', 'Narrative', '[]', '[]', '["freshness-test"]', 10, new Date().toISOString(), 'test/freshness', 'active', 'agent');
    rawA.prepare(`UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'storage_generation'`).run();
    rawA.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('next_id', '2')`).run();
    rawA.close();

    // ── Instance B: WITHOUT freshness check, still sees stale empty array
    expect(getAllObservations()).toHaveLength(0);
    expect(getObservation(1)).toBeUndefined();

    // ── Instance B: WITH freshness check, detects generation change and reloads
    const wasStale = await ensureFreshObservations();
    expect(wasStale).toBe(true);

    // Now the real read APIs return fresh data
    expect(getAllObservations()).toHaveLength(1);
    expect(getObservation(1)).toBeDefined();
    expect(getObservation(1)!.title).toBe('Written by Process A');
    expect(getObservationCount()).toBe(1);
  });

  it('ensureFreshObservations returns false when no external writes happened', async () => {
    await initObservations(tmpDir);
    const wasStale = await ensureFreshObservations();
    expect(wasStale).toBe(false);
  });

  it('Orama search index is rebuilt after freshness reload', async () => {
    // ── Instance B: start with empty state
    await initObservations(tmpDir);

    // ── Instance A: write 2 observations via raw connection
    const DB = loadBetterSqlite3();
    const rawA = new DB(path.join(tmpDir, 'memorix.db'));
    const stmt = rawA.prepare(`INSERT OR REPLACE INTO observations (id, entityName, type, title, narrative, facts, filesModified, concepts, tokens, createdAt, projectId, status, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    stmt.run(1, 'entity-1', 'discovery', 'Authentication module setup', 'Narrative', '[]', '[]', '["freshness-test"]', 10, new Date().toISOString(), 'test/freshness', 'active', 'agent');
    stmt.run(2, 'entity-2', 'discovery', 'Database schema migration', 'Narrative', '[]', '[]', '["freshness-test"]', 10, new Date().toISOString(), 'test/freshness', 'active', 'agent');
    rawA.prepare(`UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'storage_generation'`).run();
    rawA.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('next_id', '3')`).run();
    rawA.close();

    // ── Instance B: freshness check triggers reload + Orama reindex
    await ensureFreshObservations();

    // Verify Orama search finds the new observations
    const results = await searchObservations({
      query: 'Authentication module',
      projectId: 'test/freshness',
    });
    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results.some(r => r.title.includes('Authentication'))).toBe(true);
  });

  it('timeline read path triggers freshness before reading in-memory observations', async () => {
    await initObservations(tmpDir);

    const DB = loadBetterSqlite3();
    const rawA = new DB(path.join(tmpDir, 'memorix.db'));
    rawA.prepare(`INSERT OR REPLACE INTO observations (id, entityName, type, title, narrative, facts, filesModified, concepts, tokens, createdAt, projectId, status, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(1, 'entity-1', 'discovery', 'Timeline anchor from Process A', 'Narrative', '[]', '[]', '["freshness-test"]', 10, new Date().toISOString(), 'test/freshness', 'active', 'agent');
    rawA.prepare(`UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'storage_generation'`).run();
    rawA.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('next_id', '2')`).run();
    rawA.close();

    const timeline = await getTimeline(1, 'test/freshness');
    expect(timeline.anchor).not.toBeNull();
    expect(timeline.anchor?.title).toBe('Timeline anchor from Process A');

    // A timeline lookup must also leave small indexes consistent after an external write.
    expect(getObservation(1)?.title).toBe('Timeline anchor from Process A');
  });

  it('multiple rounds of A-write → B-refresh work correctly', async () => {
    await initObservations(tmpDir);

    // Round 1: A writes obs #1
    const DB = loadBetterSqlite3();
    let rawA = new DB(path.join(tmpDir, 'memorix.db'));
    rawA.prepare(`INSERT OR REPLACE INTO observations (id, entityName, type, title, narrative, facts, filesModified, concepts, tokens, createdAt, projectId, status, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(1, 'entity-1', 'discovery', 'Round 1 observation', 'Narrative', '[]', '[]', '["freshness-test"]', 10, new Date().toISOString(), 'test/freshness', 'active', 'agent');
    rawA.prepare(`UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'storage_generation'`).run();
    rawA.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('next_id', '2')`).run();
    rawA.close();

    await ensureFreshObservations();
    expect(getAllObservations()).toHaveLength(1);

    // Round 2: A writes obs #2
    rawA = new DB(path.join(tmpDir, 'memorix.db'));
    rawA.prepare(`INSERT OR REPLACE INTO observations (id, entityName, type, title, narrative, facts, filesModified, concepts, tokens, createdAt, projectId, status, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(2, 'entity-2', 'discovery', 'Round 2 observation', 'Narrative', '[]', '[]', '["freshness-test"]', 10, new Date().toISOString(), 'test/freshness', 'active', 'agent');
    rawA.prepare(`UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'storage_generation'`).run();
    rawA.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('next_id', '3')`).run();
    rawA.close();

    await ensureFreshObservations();
    expect(getAllObservations()).toHaveLength(2);
    expect(getObservation(2)!.title).toBe('Round 2 observation');
  });

  it('B can write via storeObservation, then A writes, then B sees both after refresh', async () => {
    // B writes first
    await initObservations(tmpDir);
    await storeObservation({
      entityName: 'entity-b',
      type: 'decision',
      title: 'Written by B',
      narrative: 'B narrative',
      projectId: 'test/freshness',
    });
    expect(getAllObservations()).toHaveLength(1);

    // A writes directly to SQLite via raw connection
    const DB = loadBetterSqlite3();
    const rawA = new DB(path.join(tmpDir, 'memorix.db'));
    const existingCount = rawA.prepare(`SELECT COUNT(*) AS cnt FROM observations`).get().cnt;
    const newId = existingCount + 1;
    rawA.prepare(`INSERT OR REPLACE INTO observations (id, entityName, type, title, narrative, facts, filesModified, concepts, tokens, createdAt, projectId, status, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(newId, `entity-${newId}`, 'discovery', 'Written by A', 'Narrative', '[]', '[]', '["freshness-test"]', 10, new Date().toISOString(), 'test/freshness', 'active', 'agent');
    rawA.prepare(`UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'storage_generation'`).run();
    rawA.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('next_id', '${newId + 1}')`).run();
    rawA.close();

    // B still sees only its own write
    expect(getAllObservations()).toHaveLength(1);

    // After freshness check, B sees both
    await ensureFreshObservations();
    expect(getAllObservations()).toHaveLength(2);
    const titles = getAllObservations().map(o => o.title);
    expect(titles).toContain('Written by B');
    expect(titles).toContain('Written by A');
  });
});

describe('Large-corpus lazy mode cross-process freshness (#443)', () => {
  const originalThreshold = process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD;

  function insertRawObservation(dbPath: string, id: number, title: string): void {
    const DB = loadBetterSqlite3();
    const raw = new DB(dbPath);
    try {
      raw
        .prepare(
          `INSERT OR REPLACE INTO observations (id, entityName, type, title, narrative, facts, filesModified, concepts, tokens, createdAt, projectId, status, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          `entity-${id}`,
          'discovery',
          title,
          `Narrative for ${title}`,
          '[]',
          '[]',
          '["freshness-test"]',
          10,
          new Date().toISOString(),
          'test/freshness',
          'active',
          'agent',
        );
      raw
        .prepare(`UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'storage_generation'`)
        .run();
      raw.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('next_id', ?)`).run(String(id + 1));
    } finally {
      raw.close();
    }
  }

  beforeEach(() => {
    process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD = '3';
  });

  afterEach(async () => {
    resetObservationRuntime();
    await resetDb();
    if (originalThreshold === undefined) delete process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD;
    else process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD = originalThreshold;
  });

  it('authorizes cold resolve and IPC by canonical ID without opening other projects or private records', async () => {
    const store = await initObservationStore(tmpDir);
    const projectId = 'test/freshness';
    await store.insert(makeObs(1, 'Visible'));
    await store.insert({ ...makeObs(2, 'Foreign'), projectId: 'other/repo' });
    await store.insert({ ...makeObs(3, 'Personal'), visibility: 'personal', createdByAgentId: 'someone' });
    await store.insert(makeObs(4, 'Last'));
    await initObservations(tmpDir);
    const { dispatchMemoryIpcOperation } = await import('../../src/runtime/memory-ipc.js');
    const { registerCoreMemoryTools } = await import('../../src/server/tools/core-memory.js');
    const handlers: Record<string, Function> = {};
    registerCoreMemoryTools({ registerTool(name: string, _: unknown, fn: Function) { handlers[name] = fn; } } as any,
      { project: { id: projectId }, getObservationReader: () => ({ projectId }) } as any);
    const load = vi.spyOn(store, 'loadAll');
    const { compactDetail } = await import('../../src/compact/engine.js');
    const detail = await compactDetail([{ id: 1, projectId }], { reader: { projectId } });
    expect(detail.documents[0]?.title).toBe('Visible');
    const get = (id: number) => dispatchMemoryIpcOperation(tmpDir, { v: 1, op: 'get', projectId, params: { id } });
    expect(await get(1)).toMatchObject({ observation: { title: 'Visible' } });
    expect(await get(2)).toEqual({ observation: null });
    expect(await get(3)).toEqual({ observation: null });
    await handlers.memorix_resolve({ ids: [1, 2, 3] });
    expect((await store.getById(1))?.status).toBe('resolved');
    const inv = await dispatchMemoryIpcOperation(tmpDir, { v: 1, op: 'invalidate', projectId, params: { ids: [2, 3, 4] } });
    expect(inv).toMatchObject({ resolved: [4], notFound: [2, 3] });
    for (const id of [2, 3]) expect((await store.getById(id))?.status).toBe('active');
    expect(load).not.toHaveBeenCalled();
    expect(getAllObservations()).toHaveLength(0);
  });

  it('reads bounded timeline pages with a stable tie break and visibility filtering', async () => {
    const store = await initObservationStore(tmpDir);
    const projectId = 'test/freshness';
    for (let id = 1; id <= 70; id++) {
      await store.insert({ ...makeObs(id, 'Same time'), createdAt: '2026-01-01T00:00:00Z',
        ...(id > 2 && id < 69 ? { visibility: 'personal' as const, createdByAgentId: 'other' } : {}) });
    }
    await initObservations(tmpDir);
    const load = vi.spyOn(store, 'loadAll');
    const timeline = await getTimeline(69, projectId, 2, 1, { projectId });
    expect(timeline.before.map(e => e.id)).toEqual([1, 2]);
    expect(timeline.after.map(e => e.id)).toEqual([70]);
    expect((await getTimeline(40, projectId, 3, 3, { projectId })).anchor).toBeNull();
    expect(load).not.toHaveBeenCalled();
  });

  it('returns to lazy mode without rebuilding Orama on search after timeline + external write', async () => {
    const store = await initObservationStore(tmpDir);
    for (let id = 1; id <= 4; id++) {
      await store.insert(makeObs(id, `Initial note ${id}`));
    }
    await store.saveIdCounter(5);

    await initObservations(tmpDir);
    await prepareSearchIndex();
    expect(getAllObservations()).toHaveLength(0);
    expect(await countIndexedDocuments(await getDb({ allowNetworkProbe: false }))).toBe(0);

    // A bounded timeline must not hydrate the corpus or Orama.
    const timeline = await getTimeline(1, 'test/freshness');
    expect(timeline.anchor?.id).toBe(1);
    expect(getAllObservations()).toHaveLength(0);
    expect(await countIndexedDocuments(await getDb({ allowNetworkProbe: false }))).toBe(0);

    // Even a subsequent prepareSearchIndex() call must stay in lazy mode.
    await prepareSearchIndex();
    expect(await countIndexedDocuments(await getDb({ allowNetworkProbe: false }))).toBe(0);

    // Another process writes observation #5.
    insertRawObservation(path.join(tmpDir, 'memorix.db'), 5, 'External Process Note');

    // Search path uses loadCorpus: false — must drop loaded notes and skip Orama rebuild.
    const wasStale = await ensureFreshObservations({ loadCorpus: false });
    expect(wasStale).toBe(true);
    expect(getAllObservations()).toHaveLength(0);
    expect(await countIndexedDocuments(await getDb({ allowNetworkProbe: false }))).toBe(0);

    // SQLite FTS5 still finds the external write immediately.
    const hits = await searchObservations({
      query: 'External Process Note',
      projectId: 'test/freshness',
    });
    expect(hits.some((h) => h.id === 5 && h.title === 'External Process Note')).toBe(true);
  });

  it('releases a previously hydrated corpus on timeline after external write', async () => {
    const store = await initObservationStore(tmpDir);
    for (let id = 1; id <= 4; id++) {
      await store.insert(makeObs(id, `Initial note ${id}`));
    }
    await store.saveIdCounter(5);

    await initObservations(tmpDir);
    await ensureFreshObservations({ loadCorpus: true });
    expect(getAllObservations()).toHaveLength(4);

    insertRawObservation(path.join(tmpDir, 'memorix.db'), 5, 'External Timeline Anchor');

    const updatedTimeline = await getTimeline(5, 'test/freshness');
    expect(updatedTimeline.anchor?.title).toBe('External Timeline Anchor');
    expect(getAllObservations()).toHaveLength(0);
    expect(await countIndexedDocuments(await getDb({ allowNetworkProbe: false }))).toBe(0);
  });

  it('drops Orama and enters lazy mode when external writes push a small store over threshold', async () => {
    const store = await initObservationStore(tmpDir);
    await store.insert(makeObs(1, 'Small store note 1'));
    await store.insert(makeObs(2, 'Small store note 2'));
    await store.saveIdCounter(3);

    await initObservations(tmpDir);
    await prepareSearchIndex();
    expect(getAllObservations()).toHaveLength(2);
    expect(await countIndexedDocuments(await getDb({ allowNetworkProbe: false }))).toBe(2);

    insertRawObservation(path.join(tmpDir, 'memorix.db'), 3, 'External Cross Threshold A');
    insertRawObservation(path.join(tmpDir, 'memorix.db'), 4, 'External Cross Threshold B');

    const wasStale = await ensureFreshObservations({ loadCorpus: false });
    expect(wasStale).toBe(true);
    expect(getAllObservations()).toHaveLength(0);
    expect(await countIndexedDocuments(await getDb({ allowNetworkProbe: false }))).toBe(0);

    const hits = await searchObservations({
      query: 'External Cross Threshold B',
      projectId: 'test/freshness',
    });
    expect(hits.some((h) => h.id === 4 && h.title === 'External Cross Threshold B')).toBe(true);
  });

  it('drops to lazy mode in refreshObservationsFromStore when store crosses threshold', async () => {
    const store = await initObservationStore(tmpDir);
    await store.insert(makeObs(1, 'Imported base 1'));
    await store.insert(makeObs(2, 'Imported base 2'));
    await store.saveIdCounter(3);

    await initObservations(tmpDir);
    await prepareSearchIndex();
    expect(await countIndexedDocuments(await getDb({ allowNetworkProbe: false }))).toBe(2);

    await store.insert(makeObs(3, 'Imported bulk 3'));
    await store.insert(makeObs(4, 'Imported bulk 4'));
    await store.saveIdCounter(5);

    await refreshObservationsFromStore();
    expect(getAllObservations()).toHaveLength(0);
    expect(await countIndexedDocuments(await getDb({ allowNetworkProbe: false }))).toBe(0);
  });
});
