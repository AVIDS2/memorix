import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { getCliReadContext, getCliProjectContext } from '../../src/cli/commands/operator-shared.js';
import { getDatabase, closeAllDatabases } from '../../src/store/sqlite-db.js';
import { initObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { resetDb, searchObservations } from '../../src/store/orama-store.js';
import { getVectorMissingIds, prepareSearchIndex, resetObservationRuntime } from '../../src/memory/observations.js';
import { resetSessionStore } from '../../src/store/session-store.js';
import { resetTeamStore } from '../../src/team/team-store.js';

const fixture = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../src/project/detector.js', () => ({
  detectProjectWithDiagnostics: () => ({ project: { id: 'org/a', rootPath: fixture.dir, name: 'a' } }),
}));
vi.mock('../../src/project/launch-root.js', async original => ({
  ...await original<typeof import('../../src/project/launch-root.js')>(),
  writeLastProjectRoot: vi.fn(),
}));
vi.mock('../../src/store/persistence.js', async original => ({
  ...await original<typeof import('../../src/store/persistence.js')>(),
  getProjectDataDir: async () => fixture.dir,
}));
vi.mock('../../src/cli/identity.js', () => ({
  loadCliIdentity: async () => null, resolveCliIdentity: async () => ({ reader: {}, identity: null }),
}));
vi.mock('../../src/embedding/provider.js', () => ({
  isEmbeddingExplicitlyDisabled: () => false,
  getEmbeddingProvider: async () => ({ name: 'fixture', dimensions: 2, embed: vi.fn() }),
}));

it.each([['read', 10], ['write', 10], ['read', 10000], ['write', 10000]] as const)(
  'keeps %s startup out of historical vector recovery at threshold %i',
  async (mode, threshold) => {
    const dir = fixture.dir = await mkdtemp(join(tmpdir(), 'mx-interactive-'));
    vi.stubEnv('MEMORIX_DATA_DIR', dir);
    vi.stubEnv('MEMORIX_SEMANTIC_INDEX', 'off');
    vi.stubEnv('MEMORIX_ORAMA_HYDRATION_THRESHOLD', String(threshold));
    try {
      const store = await initObservationStore(dir);
      const db = getDatabase(dir);
      db.exec(`WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<120)
        INSERT INTO observations(id,entityName,type,title,narrative,createdAt,projectId)
        SELECT i,'fixture','decision','birchnote'||i,'detail','2026-01-01T00:00:00Z',
          CASE WHEN i <= 60 THEN 'org/a' ELSE 'org/b' END FROM ids`);
      const pages = vi.spyOn(store, 'projectIdPage');
      const init = mode === 'read' ? getCliReadContext : getCliProjectContext;
      await init({ projectRoot: dir, searchIndex: true });
      const hits = await searchObservations({ query: 'birchnote1', projectId: 'org/a', quality: 'fast', trackAccess: false });
      expect(hits.map(hit => hit.id)).toContain(1);
      await vi.dynamicImportSettled();
      const jobs = () => db.prepare("SELECT COUNT(*) AS n FROM maintenance_jobs WHERE kind='vector-backfill'").get().n;
      expect({ jobs: jobs(), missing: getVectorMissingIds().length, pages: pages.mock.calls.length })
        .toEqual({ jobs: 0, missing: 0, pages: 0 });
      await prepareSearchIndex({ awaitMissingVectors: true });
      await vi.waitFor(() => expect(jobs()).toBe(2));
      expect(getVectorMissingIds()).toHaveLength(120);
    } finally {
      vi.restoreAllMocks();
      resetObservationRuntime();
      resetObservationStore();
      resetSessionStore();
      resetTeamStore();
      closeAllDatabases();
      await resetDb();
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  },
);
