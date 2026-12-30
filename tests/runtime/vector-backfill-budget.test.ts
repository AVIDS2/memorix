import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { MaintenanceJobStore } from '../../src/runtime/maintenance-jobs.js';
import { executeVectorBackfill } from '../../src/runtime/vector-backfill-runner.js';

const state = vi.hoisted(() => ({ missing: 0, limits: [] as number[] }));
vi.mock('../../src/config/yaml-loader.js', () => ({ initProjectRoot: vi.fn() }));
vi.mock('../../src/config/dotenv-loader.js', () => ({ loadDotenv: vi.fn() }));
vi.mock('../../src/store/obs-store.js', () => ({ initObservationStore: vi.fn() }));
vi.mock('../../src/search/semantic-index.js', () => ({ semanticIndexEnabled: () => false }));
vi.mock('../../src/embedding/provider.js', () => ({ isEmbeddingExplicitlyDisabled: () => false }));
vi.mock('../../src/memory/observations.js', () => ({
  initObservations: vi.fn(),
  prepareSearchIndex: vi.fn(),
  waitForMissingVectorDetection: vi.fn(),
  getVectorStatus: () => ({ missing: state.missing }),
  backfillVectorEmbeddings: async ({ limit }: { limit: number }) => {
    state.limits.push(limit);
    const attempted = Math.min(limit, state.missing);
    state.missing -= attempted;
    return { attempted, succeeded: attempted, failed: 0 };
  },
}));

it.each([120, 13])('bounds a detached wake and resumes %i missing vectors', async missing => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mx-wake-'));
  const projectId = 'org/fixture';
  const request = { projectId, dataDir, projectRoot: dataDir };
  try {
    state.missing = missing;
    state.limits = [];
    const queue = new MaintenanceJobStore(dataDir);
    const job = queue.enqueue({ projectId, kind: 'vector-backfill', dedupeKey: 'vector-backfill', payload: { limit: 12 } });
    await executeVectorBackfill(request);
    expect(state.limits.length).toBe(Math.min(4, Math.ceil(missing / 12)));
    expect(state.missing).toBe(Math.max(0, missing - 48));
    if (missing > 48) {
      expect(queue.get(job.id)?.status).toBe('pending');
      await executeVectorBackfill(request);
      expect(state.missing).toBe(24);
      await executeVectorBackfill(request);
    }
    expect(state.missing).toBe(0);
    expect(queue.get(job.id)?.status).toBe('completed');
  } finally {
    closeAllDatabases();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }
});
