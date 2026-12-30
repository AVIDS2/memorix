import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { initObservations, prepareSearchIndex, resetObservationRuntime, getObservationCount, usesLazyObservationIndex } from '../../src/memory/observations.js';
import { initObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';
import { promoteToMiniSkill } from '../../src/skills/mini-skills.js';
import { initMiniSkillStore, resetMiniSkillStore } from '../../src/store/mini-skill-store.js';
import { reindexMiniSkills, resetMiniSkillFreshness } from '../../src/memory/freshness.js';
import { resetDb, searchObservations } from '../../src/store/orama-store.js';

it('searches a small project without hydrating a large shared SQLite store', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mx-lazy-project-'));
  vi.stubEnv('MEMORIX_DATA_DIR', dir);
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  vi.stubEnv('MEMORIX_ORAMA_HYDRATION_THRESHOLD', '10000');
  try {
    const store = await initObservationStore(dir);
    const db = getDatabase(dir);
    db.prepare(`WITH RECURSIVE ids(i) AS (
      VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i < 10001
    ) INSERT INTO observations(id,entityName,type,title,narrative,createdAt,projectId)
      SELECT i,'fixture','decision','note ' || i,
        CASE WHEN i <= 2 THEN 'shared birchmarker' ELSE 'other' END,
        '2026-01-01T00:00:00Z',CASE WHEN i=1 THEN 'team/small' ELSE 'team/large' END FROM ids`).run();
    const all = vi.spyOn(store, 'loadAll');
    const project = vi.spyOn(store, 'loadByProject');
    await initObservations(dir);
    await prepareSearchIndex();
    expect(getObservationCount()).toBe(0);
    const counts = vi.spyOn(store, 'countByProject');
    const total = vi.spyOn(store, 'countAll');
    const hits = await searchObservations({ projectId: 'team/small', query: 'birchmarker', quality: 'fast' });
    const other = await searchObservations({ projectId: 'team/large', query: 'birchmarker', quality: 'fast' });
    expect(other.map(hit => hit.title)).toEqual(['note 2']);
    expect(hits.map(hit => hit.title)).toEqual(['note 1']);
    expect(counts).not.toHaveBeenCalled();
    expect(total).not.toHaveBeenCalled();
    expect(all).not.toHaveBeenCalled();
    expect(project).not.toHaveBeenCalled();
    expect(usesLazyObservationIndex(store)).toBe(true);

    await initMiniSkillStore(dir);
    await promoteToMiniSkill(dir, 'team/small', [(await store.getById(1))!], {
      instruction: 'Follow the mapleworkflow checklist',
    });
    expect(await reindexMiniSkills()).toBe(1);
    const bySkill = (projectId: string) => searchObservations({ projectId, query: 'mapleworkflow', quality: 'fast' });
    expect(await bySkill('team/large')).toEqual([]);
    expect(await bySkill('team/small')).toMatchObject([{ title: 'note 1' }]);

    // Rebinding a lightweight session must not inherit another store's mode.
    const otherDir = join(dir, 'next');
    await initObservations(otherDir, { skipCorpusLoad: true });
    expect(usesLazyObservationIndex(store)).toBe(false);
    expect(usesLazyObservationIndex(await initObservationStore(otherDir))).toBe(false);
  } finally {
    vi.restoreAllMocks();
    resetMiniSkillFreshness();
    resetMiniSkillStore();
    resetObservationRuntime();
    resetObservationStore();
    closeAllDatabases();
    await resetDb();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}, 30_000);
