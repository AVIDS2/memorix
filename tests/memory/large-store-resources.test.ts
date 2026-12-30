import { it, expect, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getDatabase, closeAllDatabases } from '../../src/store/sqlite-db.js';
import { initObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { searchObservations, resetDb } from '../../src/store/orama-store.js';
import {
  initObservations, getAllObservations, prepareSearchIndex, backfillVectorEmbeddings,
  resetObservationRuntime, getVectorMissingIds,
} from '../../src/memory/observations.js';

vi.mock('../../src/embedding/provider.js', () => ({
  isEmbeddingExplicitlyDisabled: () => false,
  getEmbeddingProvider: async () => ({
    name: 'fixture', dimensions: 2,
    embed: async () => { throw new Error('offline'); },
    embedBatch: async (texts: string[]) => texts.map(() => [1,0]),
  }),
}));

it('checks coverage and backfills by ID without reading the entire corpus', async () => {
  const dir = await mkdtemp(join(tmpdir(),'mx-coverage-'));
  const count = process.env.MX_LARGE_STORE === '1' ? 100000 : 2051;
  const projectId = 'synthetic/project';
  vi.stubEnv('MEMORIX_DATA_DIR',dir);
  vi.stubEnv('MEMORIX_ORAMA_HYDRATION_THRESHOLD','1000');
  vi.stubEnv('MEMORIX_SEMANTIC_INDEX','off');
  try {
    const store = await initObservationStore(dir);
    expect(store.hasLexicalIndex?.()).toBe(true);
    const db = getDatabase(dir);
    db.prepare(`WITH RECURSIVE ids(i) AS (
      VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i < ?
    ) INSERT INTO observations(id,entityName,type,title,narrative,createdAt,projectId)
      SELECT i,'fixture','decision','project notebook uniqueitem' || i,
        'record ' || i,'2026-01-01T00:00:00Z',? FROM ids`).run(count,projectId);
    const all = vi.spyOn(store,'loadAll');
    const project = vi.spyOn(store,'loadByProject');
    const get = vi.spyOn(store,'getById');
    const pages = vi.spyOn(store,'projectIdPage');
    const start = performance.now();
    const before = process.memoryUsage().heapUsed;
    await initObservations(dir);
    await prepareSearchIndex();
    const elapsed = performance.now() - start;
    const heapDelta = process.memoryUsage().heapUsed - before;
    expect(getAllObservations()).toHaveLength(0);
    expect(getVectorMissingIds(projectId)).toHaveLength(count);
    expect(pages.mock.calls.length).toBe(Math.floor(count / 1024)+1);
    expect(get).not.toHaveBeenCalled();
    const result = await backfillVectorEmbeddings({projectId,limit:7});
    expect(result.attempted).toBe(7);
    expect(result.succeeded).toBe(7);
    expect(result.failed).toBe(0);
    expect(get).toHaveBeenCalledTimes(7);
    for (const id of [1,1024,1025,Math.floor(count/2),count]) {
      const rows = await searchObservations({projectId, query:'uniqueitem'+id, limit:3});
      expect(rows[0]?.title).toBe('project notebook uniqueitem'+id);
    }
    expect(all).not.toHaveBeenCalled();
    expect(project).not.toHaveBeenCalled();
    console.log(JSON.stringify({count, pages:pages.mock.calls.length, coverageMs:Math.round(elapsed),
      heapDelta, result, exactLookups:5}));
  } finally {
    vi.restoreAllMocks();
    resetObservationRuntime();
    resetObservationStore();
    closeAllDatabases();
    await resetDb();
    vi.unstubAllEnvs();
    await rm(dir,{recursive:true,force:true,maxRetries:3});
  }
}, 180000);
