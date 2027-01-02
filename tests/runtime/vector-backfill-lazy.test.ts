import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';
import { initObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { resetDb } from '../../src/store/orama-store.js';
import { getObservationCount, resetObservationRuntime } from '../../src/memory/observations.js';
import { executeVectorBackfill } from '../../src/runtime/vector-backfill-runner.js';
import { MaintenanceJobStore } from '../../src/runtime/maintenance-jobs.js';

const fixture = vi.hoisted(() => ({ covered: new Set<string>(), sent: 0, saved: [] as number[] }));
vi.mock('../../src/search/semantic-index.js', async original => ({
  ...await original<typeof import('../../src/search/semantic-index.js')>(),
  semanticIndexEnabled: () => true,
  isSemanticIndexAvailable: async () => true,
  semanticVectorKey: (p: string, id: number) => p + ':' + id,
  listSemanticVectorKeys: async () => fixture.covered,
}));
vi.mock('../../src/search/semantic-view.js', () => ({
  createSemanticDerivedView: () => ({ refresh: async (rows: { observationId: number }[]) => {
    fixture.saved.push(...rows.map(r => r.observationId));
  } }),
}));
vi.mock('../../src/embedding/provider.js', () => ({
  isEmbeddingExplicitlyDisabled: () => false,
  getEmbeddingProvider: async () => ({
    name: 'fixture', dimensions: 2,
    embedBatch: async (texts: string[]) => {
      fixture.sent += texts.length;
      return texts.map(() => [1, 0]);
    },
  }),
}));

it('fills only the three uncovered rows without loading every observation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mx-worker-lazy-'));
  const projectId = 'fixture/large';
  const size = 2051;
  vi.stubEnv('MEMORIX_ORAMA_HYDRATION_THRESHOLD', '1000');
  vi.stubEnv('MEMORIX_DATA_DIR', dir);
  try {
    const store = await initObservationStore(dir);
    const db = getDatabase(dir);
    db.prepare(`WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<?)
      INSERT INTO observations(id,entityName,type,title,narrative,createdAt,projectId)
      SELECT i,'fixture','decision','note '||i,'body','2026-01-01T00:00:00Z',? FROM ids`).run(size, projectId);
    for (let i = 1; i <= size - 3; i++) fixture.covered.add(projectId + ':' + i);
    db.prepare(`INSERT INTO observations(id,entityName,type,title,narrative,createdAt,projectId)
      VALUES (2052,'other','decision','unrelated','body','2026-01-01T00:00:00Z','fixture/other')`).run();
    const all = vi.spyOn(store, 'loadAll');
    const pages = vi.spyOn(store, 'projectIdPage');
    const queue = new MaintenanceJobStore(dir);
    queue.enqueue({ projectId, kind: 'vector-backfill', dedupeKey: 'vector-backfill', payload: { limit: 12 } });
    await executeVectorBackfill({ projectId, dataDir: dir, projectRoot: dir });
    expect(fixture.sent).toBe(3);
    expect(fixture.saved.sort()).toEqual([2049, 2050, 2051]);
    expect({ fullLoads: all.mock.calls.length, rows: getObservationCount(), pages: pages.mock.calls.length })
      .toEqual({ fullLoads: 0, rows: 0, pages: 3 });
  } finally {
    vi.restoreAllMocks();
    resetObservationRuntime();
    resetObservationStore();
    closeAllDatabases();
    await resetDb();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}, 30000);
