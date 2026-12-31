import { createTestDir } from '../utils/temp-dir.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockResetDb = vi.fn();
const mockBatchGenerateEmbeddings = vi.fn();
const mockHydrateIndexForStartup = vi.fn();
const mockInsertObservation = vi.fn();
const mockLoadObservationsJson = vi.fn();
const mockLoadByProject = vi.fn();
const mockLoadIdCounter = vi.fn();
const mockIsEmbeddingEnabled = vi.fn();
const mockHasObservationVector = vi.fn();
const mockDeferredCachedVectorHydration = vi.fn();
const mockGetPersistentSemanticVectorIds = vi.fn();
const mockIsEmbeddingExplicitlyDisabled = vi.fn();

vi.mock('../../src/store/orama-store.js', () => ({
  insertObservation: mockInsertObservation,
  removeObservation: vi.fn(),
  resetDb: mockResetDb,
  generateEmbedding: vi.fn(),
  batchGenerateEmbeddings: mockBatchGenerateEmbeddings,
  getDb: vi.fn(),
  hydrateIndex: vi.fn(),
  hydrateIndexForStartup: mockHydrateIndexForStartup,
  getDeferredCachedVectorHydration: mockDeferredCachedVectorHydration,
  isEmbeddingEnabled: mockIsEmbeddingEnabled,
  hasObservationVector: mockHasObservationVector,
  getPersistentSemanticVectorIds: mockGetPersistentSemanticVectorIds,
  makeOramaObservationId: (projectId: string, observationId: number) => `${projectId}:${observationId}`,
  getLastSearchMode: vi.fn(() => 'fulltext'),
  searchObservations: vi.fn(),
}));

vi.mock('../../src/store/persistence.js', () => ({
  saveObservationsJson: vi.fn(),
  loadObservationsJson: mockLoadObservationsJson,
  saveIdCounter: vi.fn(),
  loadIdCounter: mockLoadIdCounter,
}));

vi.mock('../../src/store/obs-store.js', () => {
  const store = {
    loadAll: mockLoadObservationsJson,
    loadByProject: mockLoadByProject,
    loadIdCounter: mockLoadIdCounter,
    ensureFresh: vi.fn().mockResolvedValue(false),
    close: vi.fn(),
    getBackendName: () => 'json',
    getGeneration: () => 0,
  };
  return {
    initObservationStore: vi.fn().mockResolvedValue(undefined),
    getObservationStore: () => store,
  };
});

vi.mock('../../src/store/file-lock.js', () => ({
  withFileLock: async (_dir: string, fn: () => Promise<unknown>) => fn(),
}));

vi.mock('../../src/compact/token-budget.js', () => ({
  countTextTokens: () => 0,
}));

vi.mock('../../src/memory/entity-extractor.js', () => ({
  extractEntities: () => [],
  enrichConcepts: (concepts: string[]) => concepts,
}));

vi.mock('../../src/embedding/provider.js', () => ({
  getEmbeddingProvider: vi.fn(),
  isEmbeddingExplicitlyDisabled: mockIsEmbeddingExplicitlyDisabled,
}));

describe('prepareSearchIndex', () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = createTestDir();
    vi.resetModules();
    mockResetDb.mockReset();
    mockBatchGenerateEmbeddings.mockReset();
    mockHydrateIndexForStartup.mockReset();
    mockInsertObservation.mockReset();
    mockLoadObservationsJson.mockReset();
    mockLoadByProject.mockReset();
    mockLoadIdCounter.mockReset();
    mockIsEmbeddingEnabled.mockReset();
    mockHasObservationVector.mockReset();
    mockHasObservationVector.mockReturnValue(false);
    mockDeferredCachedVectorHydration.mockReset();
    mockDeferredCachedVectorHydration.mockReturnValue(null);
    mockGetPersistentSemanticVectorIds.mockReset();
    mockGetPersistentSemanticVectorIds.mockResolvedValue(null);
    mockIsEmbeddingExplicitlyDisabled.mockReset();
    mockIsEmbeddingExplicitlyDisabled.mockReturnValue(false);
  });

  it.each(['absent', 'due', 'single'])('isolates detached startup with B %s', async scenario => {
    const a = { id: 1, projectId: 'A', status: 'resolved' };
    const b = { id: 2, projectId: 'B', status: 'active' };
    mockLoadObservationsJson.mockResolvedValue(scenario === 'single' ? [a] : [a, b]);
    mockLoadByProject.mockResolvedValue([a]);
    mockLoadIdCounter.mockResolvedValue(3);
    mockHydrateIndexForStartup.mockResolvedValue(1);
    const { initObservations, prepareSearchIndex, getVectorMissingIds } = await import('../../src/memory/observations.js');
    const { MaintenanceJobStore, MaintenanceJobWorker } = await import('../../src/runtime/maintenance-jobs.js');
    const { closeAllDatabases } = await import('../../src/store/sqlite-db.js');
    const queue = new MaintenanceJobStore(dataDir);
    const now = Date.now();
    try {
      if (scenario === 'due') {
        queue.enqueue({ projectId: 'B', kind: 'vector-backfill', dedupeKey: 'vector-backfill', now: now - 1000 });
      }
      const before = queue.list({ projectId: 'B' });
      await initObservations(dataDir, { backfillProjectId: 'A' });
      await prepareSearchIndex({ awaitMissingVectors: true });
      expect(mockLoadByProject).toHaveBeenCalledWith('A');
      expect(mockLoadObservationsJson).not.toHaveBeenCalled();
      expect(getVectorMissingIds()).toEqual([1]);
      await vi.waitFor(() => expect(queue.list({ projectId: 'A' })).toHaveLength(1));
      const handled: string[] = [];
      const handle = async (job: { projectId: string }) => {
        handled.push(job.projectId);
        return { action: 'complete' as const };
      };
      const scoped = new MaintenanceJobWorker(queue, handle, { projectId: 'A', kinds: ['vector-backfill'] });
      expect((await scoped.runOnce(now + 5000)).state).toBe('completed');
      expect((await scoped.runOnce(now + 5000)).state).toBe('idle');
      expect(handled).toEqual(['A']);
      expect(queue.list({ projectId: 'B' })).toEqual(before);
      if (scenario === 'due') {
        await new MaintenanceJobWorker(queue, handle, { kinds: ['vector-backfill'] }).runOnce(now + 5000);
        expect(handled).toEqual(['A', 'B']);
      }
    } finally {
      closeAllDatabases();
    }
  });

  it('hydrates the lexical index without triggering batch embeddings and queues active docs for backfill', async () => {
    mockLoadObservationsJson.mockResolvedValue([
      {
        id: 1,
        projectId: 'AVIDS2/memorix',
        entityName: 'search-layer',
        type: 'what-changed',
        title: 'Prepared startup index',
        narrative: 'Build lexical index first, defer vectors.',
        facts: ['Startup should not block on embeddings'],
        filesModified: ['src/server.ts'],
        concepts: ['startup-index'],
        tokens: 42,
        createdAt: '2026-03-18T00:00:00.000Z',
        status: 'active',
        source: 'agent',
      },
      {
        id: 2,
        projectId: 'AVIDS2/memorix',
        entityName: 'history',
        type: 'decision',
        title: 'Resolved old note',
        narrative: 'Should stay out of the backfill queue.',
        facts: [],
        filesModified: [],
        concepts: ['resolved'],
        tokens: 12,
        createdAt: '2026-03-18T00:00:01.000Z',
        status: 'resolved',
        source: 'agent',
      },
    ]);
    mockLoadIdCounter.mockResolvedValue(3);
    mockHydrateIndexForStartup.mockResolvedValue(2);
    mockIsEmbeddingEnabled.mockReturnValue(true);

    const { initObservations, prepareSearchIndex, getVectorMissingIds } = await import('../../src/memory/observations.ts');

    await initObservations(dataDir);
    const count = await prepareSearchIndex();

    expect(count).toBe(2);
    expect(mockResetDb).not.toHaveBeenCalled();
    expect(mockHydrateIndexForStartup).toHaveBeenCalledOnce();
    expect(mockHydrateIndexForStartup).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ id: 1, title: 'Prepared startup index' }),
        expect.objectContaining({ id: 2, title: 'Resolved old note' }),
      ]),
      { skipCachedVectors: undefined },
    );
    expect(mockBatchGenerateEmbeddings).not.toHaveBeenCalled();
    expect(getVectorMissingIds()).toEqual([1, 2]);
  });

  it('leaves the backfill queue empty when vector search is not enabled', async () => {
    mockLoadObservationsJson.mockResolvedValue([
      {
        id: 7,
        projectId: 'AVIDS2/memorix',
        entityName: 'fallback',
        type: 'discovery',
        title: 'Fulltext only startup',
        narrative: 'Embedding provider disabled.',
        facts: [],
        filesModified: [],
        concepts: ['bm25'],
        tokens: 9,
        createdAt: '2026-03-18T00:00:00.000Z',
        status: 'active',
        source: 'agent',
      },
    ]);
    mockLoadIdCounter.mockResolvedValue(8);
    mockHydrateIndexForStartup.mockResolvedValue(1);
    mockIsEmbeddingEnabled.mockReturnValue(false);
    mockIsEmbeddingExplicitlyDisabled.mockReturnValue(true);

    const { initObservations, prepareSearchIndex, getVectorMissingIds } = await import('../../src/memory/observations.ts');

    await initObservations(dataDir);
    await prepareSearchIndex();

    expect(mockBatchGenerateEmbeddings).not.toHaveBeenCalled();
    expect(getVectorMissingIds()).toEqual([]);
  });

  it('does not re-embed vectors already persisted in Lance after a cold cache start', async () => {
    mockLoadObservationsJson.mockResolvedValue([
      { id: 21, projectId: 'AVIDS2/memorix', title: 'Persisted vector', facts: [], filesModified: [], concepts: [] },
      { id: 22, projectId: 'AVIDS2/memorix', title: 'Missing vector', facts: [], filesModified: [], concepts: [] },
    ]);
    mockLoadIdCounter.mockResolvedValue(23);
    mockHydrateIndexForStartup.mockResolvedValue(2);
    mockGetPersistentSemanticVectorIds.mockResolvedValue(new Set(['AVIDS2/memorix:21']));

    const { initObservations, prepareSearchIndex, getVectorMissingIds } = await import('../../src/memory/observations.ts');
    await initObservations(dataDir);
    await prepareSearchIndex();

    expect(mockGetPersistentSemanticVectorIds).toHaveBeenCalledWith(dataDir);
    expect(getVectorMissingIds()).toEqual([22]);
  });

  it('does not reset an already prepared search index during status refreshes', async () => {
    mockLoadObservationsJson.mockResolvedValue([
      {
        id: 9,
        projectId: 'AVIDS2/memorix',
        entityName: 'footer-status',
        type: 'discovery',
        title: 'Status should be idempotent',
        narrative: 'Repeated status checks should not rebuild the index.',
        facts: [],
        filesModified: [],
        concepts: ['status'],
        tokens: 9,
        createdAt: '2026-03-18T00:00:00.000Z',
        status: 'active',
        source: 'agent',
      },
    ]);
    mockLoadIdCounter.mockResolvedValue(10);
    mockHydrateIndexForStartup.mockResolvedValue(1);
    mockIsEmbeddingEnabled.mockReturnValue(true);

    const { initObservations, prepareSearchIndex, getVectorMissingIds } = await import('../../src/memory/observations.ts');

    await initObservations(dataDir);
    const first = await prepareSearchIndex();
    const second = await prepareSearchIndex();

    expect(first).toBe(1);
    expect(second).toBe(0);
    expect(mockResetDb).not.toHaveBeenCalled();
    expect(mockHydrateIndexForStartup).toHaveBeenCalledOnce();
    expect(getVectorMissingIds()).toEqual([9]);
  });

  it('does not mark a prepared index stale when initObservations is called again for the same data dir', async () => {
    mockLoadObservationsJson.mockResolvedValue([
      {
        id: 11,
        projectId: 'AVIDS2/memorix',
        entityName: 'runtime-status',
        type: 'discovery',
        title: 'Runtime status is stable',
        narrative: 'Repeated status reads should reuse the prepared index.',
        facts: [],
        filesModified: [],
        concepts: ['status'],
        tokens: 9,
        createdAt: '2026-03-18T00:00:00.000Z',
        status: 'active',
        source: 'agent',
      },
    ]);
    mockLoadIdCounter.mockResolvedValue(12);
    mockHydrateIndexForStartup.mockResolvedValue(1);
    mockIsEmbeddingEnabled.mockReturnValue(true);

    const { initObservations, prepareSearchIndex } = await import('../../src/memory/observations.ts');

    await initObservations(dataDir);
    await prepareSearchIndex();
    await initObservations(dataDir);
    await prepareSearchIndex();

    expect(mockResetDb).not.toHaveBeenCalled();
    expect(mockHydrateIndexForStartup).toHaveBeenCalledOnce();
  });

  it('does not reset vectors or queue backfill when an index is already hydrated elsewhere', async () => {
    mockLoadObservationsJson.mockResolvedValue([
      {
        id: 13,
        projectId: 'AVIDS2/memorix',
        entityName: 'split-module-graph',
        type: 'discovery',
        title: 'Hydrated index remains ready',
        narrative: 'A second module graph should not force vectors back to zero.',
        facts: [],
        filesModified: [],
        concepts: ['module-graph'],
        tokens: 9,
        createdAt: '2026-03-18T00:00:00.000Z',
        status: 'active',
        source: 'agent',
      },
    ]);
    mockLoadIdCounter.mockResolvedValue(14);
    mockHydrateIndexForStartup.mockResolvedValue(0);
    mockIsEmbeddingEnabled.mockReturnValue(true);

    const { initObservations, prepareSearchIndex, getVectorMissingIds } = await import('../../src/memory/observations.ts');

    await initObservations(dataDir);
    const count = await prepareSearchIndex();

    expect(count).toBe(0);
    expect(mockResetDb).not.toHaveBeenCalled();
    expect(mockHydrateIndexForStartup).toHaveBeenCalledOnce();
    expect(getVectorMissingIds()).toEqual([]);
  });

  it('keeps default prepareSearchIndex non-blocking while exposing deferred missing-vector detection', async () => {
    let resolveHydration!: () => void;
    const hydrationPromise = new Promise<void>((resolve) => {
      resolveHydration = resolve;
    });
    let resolvePersistedIds!: (ids: Set<string> | null) => void;
    const persistedIdsPromise = new Promise<Set<string> | null>((resolve) => {
      resolvePersistedIds = resolve;
    });

    mockLoadObservationsJson.mockResolvedValue([
      { id: 31, projectId: 'AVIDS2/memorix', title: 'Persisted vector', facts: [], filesModified: [], concepts: [] },
      { id: 32, projectId: 'AVIDS2/memorix', title: 'Missing vector', facts: [], filesModified: [], concepts: [] },
    ]);
    mockLoadIdCounter.mockResolvedValue(33);
    mockHydrateIndexForStartup.mockResolvedValue(2);
    mockDeferredCachedVectorHydration.mockReturnValue(hydrationPromise);
    mockGetPersistentSemanticVectorIds.mockReturnValue(persistedIdsPromise);

    const {
      initObservations,
      prepareSearchIndex,
      getDeferredMissingVectorDetection,
      waitForMissingVectorDetection,
      getVectorMissingIds,
    } = await import('../../src/memory/observations.ts');

    await initObservations(dataDir);
    const count = await prepareSearchIndex();

    expect(count).toBe(2);
    expect(getVectorMissingIds()).toEqual([]);
    expect(getDeferredMissingVectorDetection()).not.toBeNull();

    // Resolving cached-vector hydration alone is not enough while async missing-vector
    // detection is still checking persisted semantic IDs.
    resolveHydration();
    await hydrationPromise;
    await Promise.resolve();
    expect(getDeferredMissingVectorDetection()).not.toBeNull();
    expect(getVectorMissingIds()).toEqual([]);

    let detectionFinished = false;
    const waiting = waitForMissingVectorDetection().then(() => {
      detectionFinished = true;
    });
    await Promise.resolve();
    expect(detectionFinished).toBe(false);

    resolvePersistedIds(new Set(['AVIDS2/memorix:31']));
    await waiting;

    expect(detectionFinished).toBe(true);
    expect(getDeferredMissingVectorDetection()).toBeNull();
    expect(getVectorMissingIds()).toEqual([32]);
  });

  it('awaits cached vector hydration and missing-vector detection when awaitMissingVectors is true', async () => {
    let resolveHydration!: () => void;
    const hydrationPromise = new Promise<void>((resolve) => {
      resolveHydration = resolve;
    });
    let resolvePersistedIds!: (ids: Set<string> | null) => void;
    const persistedIdsPromise = new Promise<Set<string> | null>((resolve) => {
      resolvePersistedIds = resolve;
    });

    mockLoadObservationsJson.mockResolvedValue([
      { id: 41, projectId: 'AVIDS2/memorix', title: 'Persisted vector', facts: [], filesModified: [], concepts: [] },
      { id: 42, projectId: 'AVIDS2/memorix', title: 'Missing vector', facts: [], filesModified: [], concepts: [] },
    ]);
    mockLoadIdCounter.mockResolvedValue(43);
    mockHydrateIndexForStartup.mockResolvedValue(2);
    mockDeferredCachedVectorHydration.mockReturnValue(hydrationPromise);
    mockGetPersistentSemanticVectorIds.mockReturnValue(persistedIdsPromise);

    const {
      initObservations,
      prepareSearchIndex,
      getDeferredMissingVectorDetection,
      getVectorMissingIds,
    } = await import('../../src/memory/observations.ts');

    await initObservations(dataDir);
    let settled = false;
    const preparePromise = prepareSearchIndex({ awaitMissingVectors: true }).then((count) => {
      settled = true;
      return count;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    resolveHydration();
    await hydrationPromise;
    await Promise.resolve();
    expect(settled).toBe(false);

    resolvePersistedIds(new Set(['AVIDS2/memorix:41']));
    const count = await preparePromise;

    expect(settled).toBe(true);
    expect(count).toBe(2);
    expect(getDeferredMissingVectorDetection()).toBeNull();
    expect(getVectorMissingIds()).toEqual([42]);
  });

  it('still completes missing-vector detection when deferred hydration rejects', async () => {
    let rejectHydration!: (err: Error) => void;
    const hydrationPromise = new Promise<void>((_resolve, reject) => {
      rejectHydration = reject;
    });
    // Prevent unhandled rejection noise before prepareSearchIndex attaches handlers.
    void hydrationPromise.catch(() => {});

    mockLoadObservationsJson.mockResolvedValue([
      { id: 51, projectId: 'AVIDS2/memorix', title: 'Needs embedding after cache error', facts: [], filesModified: [], concepts: [] },
    ]);
    mockLoadIdCounter.mockResolvedValue(52);
    mockHydrateIndexForStartup.mockResolvedValue(1);
    mockDeferredCachedVectorHydration.mockReturnValue(hydrationPromise);

    const {
      initObservations,
      prepareSearchIndex,
      getDeferredMissingVectorDetection,
      getVectorMissingIds,
    } = await import('../../src/memory/observations.ts');

    await initObservations(dataDir);
    const preparePromise = prepareSearchIndex({ awaitMissingVectors: true });
    rejectHydration(new Error('corrupt disk cache'));

    await expect(preparePromise).resolves.toBe(1);
    expect(getDeferredMissingVectorDetection()).toBeNull();
    expect(getVectorMissingIds()).toEqual([51]);
  });

  it('waits for in-flight detection when a follow-up call passes awaitMissingVectors: true', async () => {
    let resolveHydration!: () => void;
    const hydrationPromise = new Promise<void>((resolve) => {
      resolveHydration = resolve;
    });

    mockLoadObservationsJson.mockResolvedValue([
      { id: 61, projectId: 'AVIDS2/memorix', title: 'Queued by initial call', facts: [], filesModified: [], concepts: [] },
    ]);
    mockLoadIdCounter.mockResolvedValue(62);
    mockHydrateIndexForStartup.mockResolvedValue(1);
    mockDeferredCachedVectorHydration.mockReturnValue(hydrationPromise);

    const {
      initObservations,
      prepareSearchIndex,
      getVectorMissingIds,
    } = await import('../../src/memory/observations.ts');

    await initObservations(dataDir);
    expect(await prepareSearchIndex()).toBe(1);
    expect(getVectorMissingIds()).toEqual([]);

    let secondDone = false;
    const secondPromise = prepareSearchIndex({ awaitMissingVectors: true }).then((count) => {
      secondDone = true;
      return count;
    });

    await Promise.resolve();
    expect(secondDone).toBe(false);

    resolveHydration();
    await expect(secondPromise).resolves.toBe(0);
    expect(secondDone).toBe(true);
    expect(getVectorMissingIds()).toEqual([61]);
  });

  it('ignores stale deferred missing-vector detection after resetObservationRuntime', async () => {
    let resolveHydration!: () => void;
    const hydrationPromise = new Promise<void>((resolve) => {
      resolveHydration = resolve;
    });

    mockLoadObservationsJson.mockResolvedValue([
      { id: 71, projectId: 'AVIDS2/memorix', title: 'Stale observation', facts: [], filesModified: [], concepts: [] },
    ]);
    mockLoadIdCounter.mockResolvedValue(72);
    mockHydrateIndexForStartup.mockResolvedValue(1);
    mockDeferredCachedVectorHydration.mockReturnValue(hydrationPromise);

    const {
      initObservations,
      prepareSearchIndex,
      resetObservationRuntime,
      getDeferredMissingVectorDetection,
      getVectorMissingIds,
    } = await import('../../src/memory/observations.ts');

    await initObservations(dataDir);
    await prepareSearchIndex();
    const pending = getDeferredMissingVectorDetection();
    expect(pending).not.toBeNull();

    resetObservationRuntime();
    expect(getDeferredMissingVectorDetection()).toBeNull();

    resolveHydration();
    await pending;

    expect(mockGetPersistentSemanticVectorIds).not.toHaveBeenCalled();
    expect(getVectorMissingIds()).toEqual([]);
  });
});
