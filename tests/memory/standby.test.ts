import { expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';
import { initObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { getObservationAccessStats, resetDb, searchObservations } from '../../src/store/orama-store.js';
import {
  getAllObservations, initObservations, parkObservationIndex, parkedRowCount,
  prepareSearchIndex, resetObservationRuntime, wakeObservationIndex,
} from '../../src/memory/observations.js';

it('rehydrates updated SQLite rows on wake and retains access history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mx-standby-'));
  const projectId = 'synthetic/standby';
  vi.stubEnv('MEMORIX_DATA_DIR', dir);
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  vi.stubEnv('MEMORIX_SEMANTIC_INDEX', 'off');
  try {
    await initObservationStore(dir);
    const db = getDatabase(dir);
    db.prepare(`WITH RECURSIVE ids(i) AS (
      VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i < 2048
    ) INSERT INTO observations(id,entityName,type,title,narrative,createdAt,projectId)
      SELECT i,'fixture','decision','notebookitem' || i,
        'record ' || i,'2026-01-01T00:00:00Z',? FROM ids`).run(projectId);
    await initObservations(dir);
    await prepareSearchIndex();
    const lookup = (query: string) => searchObservations({ projectId, query, limit: 1 });
    expect((await lookup('notebookitem401'))[0]?.title).toBe('notebookitem401');
    await vi.waitFor(() => expect(getObservationAccessStats().get(401)?.accessCount).toBe(1));
    expect(await parkObservationIndex()).toBe(true);
    expect(parkedRowCount()).toBe(2048);
    expect(getAllObservations()).toHaveLength(0);
    expect(await parkObservationIndex()).toBe(false);
    db.prepare("UPDATE observations SET title='revisednotebook' WHERE id=401").run();
    await wakeObservationIndex();
    expect(parkedRowCount()).toBeUndefined();
    expect(getObservationAccessStats().get(401)?.accessCount).toBe(1);
    expect((await lookup('revisednotebook'))[0]?.title).toBe('revisednotebook');
    await vi.waitFor(() => expect(getObservationAccessStats().get(401)?.accessCount).toBe(2));
    expect(getAllObservations()).toHaveLength(2048);
  } finally {
    resetObservationRuntime();
    resetObservationStore();
    closeAllDatabases();
    await resetDb();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}, 30000);
