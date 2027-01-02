import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createMemorixRuntime } from '../../src/server/server-runtime.js';
import { initObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';
import { resetSessionStore } from '../../src/store/session-store.js';
import { resetMiniSkillStore } from '../../src/store/mini-skill-store.js';
import { resetTeamStore } from '../../src/team/team-store.js';
import { resetDb } from '../../src/store/orama-store.js';
import { getVectorMissingIds, resetObservationRuntime, waitForMissingVectorDetection } from '../../src/memory/observations.js';

vi.mock('../../src/embedding/provider.js', async original => ({
  ...await original<typeof import('../../src/embedding/provider.js')>(),
  isEmbeddingExplicitlyDisabled: () => false,
  getEmbeddingProvider: async () => ({ name: 'fixture', dimensions: 2 }),
}));

it.each(['legacy-http', 'stateless-http', 'stdio'] as const)(
  'separates HTTP binding from recovery on %s',
  async bindingTransport => {
    const root = await mkdtemp(join(tmpdir(), 'mx-http-recovery-'));
    const dir = join(root, 'data');
    vi.stubEnv('MEMORIX_DATA_DIR', dir);
    vi.stubEnv('MEMORIX_SEMANTIC_INDEX', 'off');
    vi.stubEnv('MEMORIX_ORAMA_HYDRATION_THRESHOLD', '1');
    vi.stubEnv('MEMORIX_LLM', 'off');
    let runtime: Awaited<ReturnType<typeof createMemorixRuntime>> | undefined;
    try {
      await mkdir(join(root, '.git'));
      await writeFile(join(root, '.git', 'config'), '[remote "origin"]\n url = https://github.com/org/fixture.git\n');
      await initObservationStore(dir);
      const db = getDatabase(dir);
      db.exec(`INSERT INTO observations(id, entityName, type, title, createdAt, projectId)
        VALUES (1,'test','decision','one','2026-01-01','org/fixture'),
               (2,'test','decision','two','2026-01-01','other/project')`);
      runtime = await createMemorixRuntime(root, undefined, {
        bindingTransport, dashboardMode: bindingTransport === 'stdio' ? 'standalone' : 'control-plane',
        deferProjectRuntimeInit: true, toolProfile: 'lite',
      });
      await runtime.context.ensureProjectRuntimeInitialized();
      await waitForMissingVectorDetection();
      await vi.dynamicImportSettled();
      const jobs = db.prepare("SELECT COUNT(*) AS n FROM maintenance_jobs WHERE kind='vector-backfill'").get().n;
      expect(getVectorMissingIds()).toHaveLength(2);
      expect(jobs).toBe(bindingTransport === 'stdio' ? 2 : 0);
    } finally {
      runtime?.handleTransportClose();
      resetObservationRuntime();
      resetObservationStore();
      resetSessionStore();
      resetMiniSkillStore();
      resetTeamStore();
      closeAllDatabases();
      await resetDb();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  },
);
