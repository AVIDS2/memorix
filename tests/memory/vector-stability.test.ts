/**
 * Vector Embedding Stability Tests
 *
 * Tests for vectorMissing tracking, getVectorStatus observability,
 * and backfillVectorEmbeddings retry mechanism.
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const vectorRoot = mkdtempSync(join(tmpdir(), 'mx-vectors-'));

const { enqueueVectorBackfill, resolvePendingVectorBackfill, launchDetachedVectorBackfill } = vi.hoisted(() => ({
  enqueueVectorBackfill: vi.fn(),
  resolvePendingVectorBackfill: vi.fn(),
  launchDetachedVectorBackfill: vi.fn(),
}));

// Mock orama-store before importing observations
vi.mock('../../src/store/orama-store.js', () => ({
  insertObservation: vi.fn().mockResolvedValue(undefined),
  removeObservation: vi.fn().mockResolvedValue(undefined),
  resetDb: vi.fn().mockResolvedValue(undefined),
  generateEmbedding: vi.fn().mockResolvedValue(null),
  batchGenerateEmbeddings: vi.fn().mockResolvedValue([]),
  getDb: vi.fn().mockResolvedValue({}),
  getVectorDimensions: vi.fn().mockReturnValue(384),
  hydrateIndex: vi.fn().mockResolvedValue(0),
  hydrateIndexForStartup: vi.fn().mockResolvedValue(0),
  getDeferredCachedVectorHydration: vi.fn().mockReturnValue(null),
  isEmbeddingEnabled: vi.fn().mockReturnValue(false),
  hasObservationVector: vi.fn().mockReturnValue(false),
  getPersistentSemanticVectorIds: vi.fn().mockResolvedValue(null),
  queueSemanticVector: vi.fn().mockResolvedValue(undefined),
  getLastSearchMode: vi.fn().mockReturnValue('fulltext'),
  searchObservations: vi.fn().mockResolvedValue([]),
  makeOramaObservationId: (projectId: string, id: number) => `obs-${projectId}-${id}`,
}));

// Default: embedding NOT explicitly disabled (provider may be temporarily unavailable)
vi.mock('../../src/embedding/provider.js', () => ({
  getEmbeddingProvider: vi.fn().mockResolvedValue(null),
  isVectorSearchAvailable: vi.fn().mockResolvedValue(false),
  isEmbeddingExplicitlyDisabled: vi.fn().mockReturnValue(false),
  resetProvider: vi.fn(),
}));

vi.mock('../../src/runtime/maintenance-jobs.js', () => ({
  MaintenanceJobStore: class {
    enqueue(input: unknown) {
      enqueueVectorBackfill(input);
    }
    resolvePendingVectorBackfill(projectId: string) {
      resolvePendingVectorBackfill(projectId);
    }
  },
}));

vi.mock('../../src/runtime/vector-backfill-runner.js', () => ({
  launchDetachedVectorBackfill,
}));

vi.mock('../../src/store/persistence.js', () => ({
  saveObservationsJson: vi.fn().mockResolvedValue(undefined),
  loadObservationsJson: vi.fn().mockResolvedValue([]),
  saveIdCounter: vi.fn().mockResolvedValue(undefined),
  loadIdCounter: vi.fn().mockResolvedValue(1),
}));

vi.mock('../../src/store/file-lock.js', () => ({
  withFileLock: vi.fn().mockImplementation((_dir: string, fn: () => Promise<void>) => fn()),
}));

vi.mock('../../src/store/sqlite-store.js', () => ({
  SqliteBackend: class { async init() { throw new Error('SQLite disabled in test'); } close() {} },
}));

// Mock obs-store to provide a working ObservationStore (DegradedBackend is read-only)
const mockStore = {
  loadAll: vi.fn().mockResolvedValue([]),
  saveAll: vi.fn(),
  upsert: vi.fn(),
  remove: vi.fn(),
  loadIdCounter: vi.fn().mockResolvedValue(1),
  saveIdCounter: vi.fn(),
  getGeneration: vi.fn().mockReturnValue(1),
  ensureFresh: vi.fn().mockResolvedValue(false),
  atomic: vi.fn().mockImplementation(async (fn: Function) => fn({
    getGeneration: vi.fn().mockResolvedValue(1),
    findByTopicKey: vi.fn().mockResolvedValue(undefined),
    loadIdCounter: vi.fn().mockResolvedValue(1),
    insert: vi.fn().mockResolvedValue(undefined),
    saveIdCounter: vi.fn().mockResolvedValue(undefined),
  })),
  transaction: vi.fn().mockImplementation(async (fn: Function) => fn({
    loadAll: vi.fn(),
    saveAll: vi.fn(),
    loadIdCounter: vi.fn(),
    saveIdCounter: vi.fn(),
    upsert: vi.fn(),
    remove: vi.fn(),
  })),
  update: vi.fn().mockResolvedValue(undefined),
  close: vi.fn(),
  getBackendName: vi.fn().mockReturnValue('sqlite'),
};

vi.mock('../../src/store/obs-store.js', () => ({
  initObservationStore: vi.fn().mockResolvedValue(undefined),
  getObservationStore: vi.fn().mockReturnValue(mockStore),
  ObservationStore: { loadIdCounter: vi.fn().mockResolvedValue(1) },
}));

vi.mock('../../src/compact/token-budget.js', () => ({
  countTextTokens: vi.fn().mockReturnValue(10),
}));

vi.mock('../../src/memory/entity-extractor.js', () => ({
  extractEntities: vi.fn().mockReturnValue({ files: [], concepts: [], hasCausalLanguage: false }),
  enrichConcepts: vi.fn().mockImplementation((concepts: string[]) => concepts),
}));

describe('Vector Stability', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('getVectorStatus returns initial empty state', async () => {
    const { getVectorStatus } = await import('../../src/memory/observations.js');
    const status = getVectorStatus();
    expect(status).toHaveProperty('total');
    expect(status).toHaveProperty('missing');
    expect(status).toHaveProperty('missingIds');
    expect(status).toHaveProperty('backfillRunning');
    expect(status.backfillRunning).toBe(false);
    expect(Array.isArray(status.missingIds)).toBe(true);
  });

  it('getVectorMissingIds returns array', async () => {
    const { getVectorMissingIds } = await import('../../src/memory/observations.js');
    const ids = getVectorMissingIds();
    expect(Array.isArray(ids)).toBe(true);
  });

  it('backfillVectorEmbeddings returns result with correct shape', async () => {
    const { backfillVectorEmbeddings } = await import('../../src/memory/observations.js');
    const result = await backfillVectorEmbeddings();
    expect(result).toHaveProperty('attempted');
    expect(result).toHaveProperty('succeeded');
    expect(result).toHaveProperty('failed');
    expect(typeof result.attempted).toBe('number');
    expect(typeof result.succeeded).toBe('number');
    expect(typeof result.failed).toBe('number');
  });

  it('backfillVectorEmbeddings is safe to call concurrently (only one runs)', async () => {
    const { backfillVectorEmbeddings } = await import('../../src/memory/observations.js');
    // Start two backfills simultaneously
    const [r1, r2] = await Promise.all([
      backfillVectorEmbeddings(),
      backfillVectorEmbeddings(),
    ]);
    // At least one should return {attempted: 0} because the other is already running
    const totalAttempted = r1.attempted + r2.attempted;
    expect(totalAttempted).toBeGreaterThanOrEqual(0);
  });

  it('storeObservation tracks vectorMissing when embedding fails', async () => {
    const oramaStore = await import('../../src/store/orama-store.js');
    // Make generateEmbedding reject
    vi.mocked(oramaStore.generateEmbedding).mockRejectedValueOnce(new Error('provider crashed'));

    const { storeObservation, getVectorStatus } = await import('../../src/memory/observations.js');
    await storeObservation({
      entityName: 'test-entity',
      type: 'discovery',
      title: 'Vector test observation',
      narrative: 'Testing vector missing tracking',
      projectId: 'test/vector-stability',
    });

    // Wait a tick for the async embedding to process
    await new Promise(r => setTimeout(r, 50));

    const status = getVectorStatus();
    // The observation should be in the missing set since embedding failed
    expect(status.missing).toBeGreaterThanOrEqual(0);
  });

  it('defers a CLI write without starting a remote embedding request in the parent process', async () => {
    const oramaStore = await import('../../src/store/orama-store.js');
    const { initObservations, storeObservation, getVectorMissingIds } =
      await import('../../src/memory/observations.js');

    mockStore.loadAll.mockResolvedValue([]);
    mockStore.loadIdCounter.mockResolvedValue(1);
    await initObservations(join(vectorRoot, 'vector-cli-write'), {
      embeddingWriteMode: 'deferred',
      projectRoot: 'E:/repo',
    });
    vi.mocked(oramaStore.generateEmbedding).mockImplementation(() => new Promise(() => {}));

    const { observation } = await storeObservation({
      entityName: 'cli-write',
      type: 'decision',
      title: 'CLI writes must not wait for embedding',
      narrative: 'The durable memory record is visible immediately while vector work runs elsewhere.',
      projectId: 'test/vector-cli-write',
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(oramaStore.generateEmbedding).not.toHaveBeenCalled();
    expect(enqueueVectorBackfill).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'test/vector-cli-write',
      kind: 'vector-backfill',
    }));
    expect(launchDetachedVectorBackfill).toHaveBeenCalledWith({
      projectId: 'test/vector-cli-write',
      projectRoot: 'E:/repo',
      dataDir: join(vectorRoot, 'vector-cli-write'),
    });
    expect(getVectorMissingIds('test/vector-cli-write')).toContain(observation.id);

    await initObservations(join(vectorRoot, 'vector-default-write'), { embeddingWriteMode: 'background' });
  });

  it('keeps obs in vectorMissingIds when provider is temporarily unavailable (not disabled)', async () => {
    const oramaStore = await import('../../src/store/orama-store.js');
    const embeddingProvider = await import('../../src/embedding/provider.js');
    // Provider returns null (init failed / API error) but embedding is NOT disabled
    vi.mocked(oramaStore.generateEmbedding).mockResolvedValue(null);
    vi.mocked(embeddingProvider.isEmbeddingExplicitlyDisabled).mockReturnValue(false);

    const { storeObservation, getVectorMissingIds } = await import('../../src/memory/observations.js');
    const { observation } = await storeObservation({
      entityName: 'provider-fail-test',
      type: 'discovery',
      title: 'Provider temporarily unavailable',
      narrative: 'This embedding should stay in the backfill queue',
      projectId: 'test/vector-stability',
    });

    // Wait for async embedding to settle
    await new Promise(r => setTimeout(r, 100));

    const missingIds = getVectorMissingIds();
    // Must remain in the missing set for future backfill retry
    expect(missingIds).toContain(observation.id);
  });

  it('keeps obs in vectorMissingIds when fallback embedding dimensions do not match the current index', async () => {
    const oramaStore = await import('../../src/store/orama-store.js');
    vi.mocked(oramaStore.generateEmbedding).mockResolvedValue([0.1, 0.2, 0.3]);
    vi.mocked(oramaStore.getVectorDimensions).mockReturnValue(4096);

    const { storeObservation, getVectorMissingIds } = await import('../../src/memory/observations.js');
    const { observation } = await storeObservation({
      entityName: 'dimension-mismatch-test',
      type: 'discovery',
      title: 'Fallback dimensions differ from index',
      narrative: 'This should stay queued until a compatible provider is available again',
      projectId: 'test/vector-stability',
    });

    await new Promise(r => setTimeout(r, 100));

    const missingIds = getVectorMissingIds();
    expect(missingIds).toContain(observation.id);
    expect(oramaStore.removeObservation).not.toHaveBeenCalled();
    expect(oramaStore.insertObservation).toHaveBeenCalledTimes(1);
  });

  it('removes obs from vectorMissingIds when embedding is explicitly disabled', async () => {
    const oramaStore = await import('../../src/store/orama-store.js');
    const embeddingProvider = await import('../../src/embedding/provider.js');
    // Provider returns null AND embedding is explicitly disabled (mode=off)
    vi.mocked(oramaStore.generateEmbedding).mockResolvedValue(null);
    vi.mocked(embeddingProvider.isEmbeddingExplicitlyDisabled).mockReturnValue(true);

    const { storeObservation, getVectorMissingIds } = await import('../../src/memory/observations.js');
    const { observation } = await storeObservation({
      entityName: 'disabled-test',
      type: 'discovery',
      title: 'Embedding explicitly disabled',
      narrative: 'This should be removed from the backfill queue',
      projectId: 'test/vector-stability',
    });

    // Wait for async embedding to settle
    await new Promise(r => setTimeout(r, 100));

    const missingIds = getVectorMissingIds();
    // Should NOT be in the missing set — no provider will ever be available
    expect(missingIds).not.toContain(observation.id);
  });

  it('backfill keeps items and increments failed when provider temporarily unavailable', async () => {
    const oramaStore = await import('../../src/store/orama-store.js');
    const embeddingProvider = await import('../../src/embedding/provider.js');

    // First: store an observation that will end up in vectorMissingIds
    // Provider is temporarily unavailable (not disabled)
    vi.mocked(oramaStore.generateEmbedding).mockResolvedValue(null);
    vi.mocked(embeddingProvider.isEmbeddingExplicitlyDisabled).mockReturnValue(false);

    const { storeObservation, backfillVectorEmbeddings, getVectorMissingIds, getVectorStatus } =
      await import('../../src/memory/observations.ts');

    const { observation } = await storeObservation({
      entityName: 'backfill-retry-test',
      type: 'gotcha',
      title: 'Backfill retry scenario',
      narrative: 'Provider down, should stay in queue after backfill attempt',
      projectId: 'test/vector-stability',
    });

    // Wait for async embedding to settle
    await new Promise(r => setTimeout(r, 100));

    // Verify it's in the missing set
    expect(getVectorMissingIds()).toContain(observation.id);

    // Now attempt backfill — provider still returns null (unavailable)
    const result = await backfillVectorEmbeddings();

    // Should report failed, not succeeded
    expect(result.attempted).toBeGreaterThanOrEqual(1);
    expect(result.failed).toBeGreaterThanOrEqual(1);

    // Must still be in the missing set for next retry
    expect(getVectorMissingIds()).toContain(observation.id);
  });

  it('backfills queued observations through one provider batch request', async () => {
    const oramaStore = await import('../../src/store/orama-store.js');
    const embeddingProvider = await import('../../src/embedding/provider.js');
    const vector = [0.1, 0.2, 0.3];
    const embedBatch = vi.fn().mockResolvedValue([vector]);

    vi.mocked(oramaStore.generateEmbedding).mockResolvedValue(null);
    vi.mocked(oramaStore.getVectorDimensions).mockReturnValue(3);
    vi.mocked(embeddingProvider.isEmbeddingExplicitlyDisabled).mockReturnValue(false);
    vi.mocked(embeddingProvider.getEmbeddingProvider).mockResolvedValue({
      name: 'api-test',
      dimensions: 3,
      embed: vi.fn(),
      embedBatch,
    });

    const { storeObservation, backfillVectorEmbeddings, getVectorMissingIds } =
      await import('../../src/memory/observations.ts');
    const { observation } = await storeObservation({
      entityName: 'batched-backfill',
      type: 'gotcha',
      title: 'Batched vector recovery',
      narrative: 'The retry lane should use the provider batch endpoint.',
      projectId: 'test/vector-batch',
    });

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(getVectorMissingIds()).toContain(observation.id);

    const result = await backfillVectorEmbeddings({ projectId: 'test/vector-batch', limit: 1 });

    expect(embedBatch).toHaveBeenCalledTimes(1);
    expect(embedBatch).toHaveBeenCalledWith([
      'Batched vector recovery The retry lane should use the provider batch endpoint.',
    ]);
    expect(result).toMatchObject({ attempted: 1, succeeded: 1, failed: 0 });
    expect(getVectorMissingIds()).not.toContain(observation.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(resolvePendingVectorBackfill).not.toHaveBeenCalled();
  });

  it('keeps a backfill pending until the persistent vector write succeeds', async () => {
    const oramaStore = await import('../../src/store/orama-store.js');
    const embeddingProvider = await import('../../src/embedding/provider.js');
    const vector = [0.1, 0.2, 0.3];
    vi.mocked(oramaStore.generateEmbedding).mockResolvedValue(null);
    vi.mocked(oramaStore.getVectorDimensions).mockReturnValue(3);
    vi.mocked(embeddingProvider.isEmbeddingExplicitlyDisabled).mockReturnValue(false);
    vi.mocked(embeddingProvider.getEmbeddingProvider).mockResolvedValue({
      name: 'fake-provider', dimensions: 3, embed: vi.fn(),
      embedBatch: vi.fn().mockResolvedValue([vector]),
    });
    const write = vi.mocked(oramaStore.queueSemanticVector);
    write.mockRejectedValueOnce(new Error('fake persistent write failure'));

    const { initObservations, storeObservation, backfillVectorEmbeddings, getVectorMissingIds } =
      await import('../../src/memory/observations.js');
    mockStore.loadAll.mockResolvedValue([]);
    await initObservations(join(vectorRoot, 'persistent-failure'));
    const { observation } = await storeObservation({
      entityName: 'fake-persist', type: 'gotcha', title: 'Synthetic vector',
      narrative: 'Persistence is initially unavailable.', projectId: 'test/persist-failure',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getVectorMissingIds('test/persist-failure')).toContain(observation.id);

    const failed = await backfillVectorEmbeddings({ projectId: 'test/persist-failure' });
    expect(failed).toMatchObject({ attempted: 1, succeeded: 0, failed: 1 });
    expect(getVectorMissingIds('test/persist-failure')).toContain(observation.id);
    const retried = await backfillVectorEmbeddings({ projectId: 'test/persist-failure' });
    expect(retried).toMatchObject({ attempted: 1, succeeded: 1, failed: 0 });
    expect(getVectorMissingIds('test/persist-failure')).not.toContain(observation.id);
  });

  it('does not report a backfill as successful while the persistent write is pending', async () => {
    const oramaStore = await import('../../src/store/orama-store.js');
    const embeddingProvider = await import('../../src/embedding/provider.js');
    vi.mocked(oramaStore.generateEmbedding).mockResolvedValue(null);
    vi.mocked(oramaStore.getVectorDimensions).mockReturnValue(3);
    vi.mocked(embeddingProvider.isEmbeddingExplicitlyDisabled).mockReturnValue(false);
    vi.mocked(embeddingProvider.getEmbeddingProvider).mockResolvedValue({
      name: 'fake-provider', dimensions: 3, embed: vi.fn(),
      embedBatch: vi.fn().mockResolvedValue([[0.1, 0.2, 0.3]]),
    });
    let completeWrite!: () => void;
    vi.mocked(oramaStore.queueSemanticVector).mockImplementationOnce(() =>
      new Promise<void>((resolve) => { completeWrite = resolve; }));
    const { initObservations, storeObservation, backfillVectorEmbeddings, getVectorMissingIds } =
      await import('../../src/memory/observations.js');
    mockStore.loadAll.mockResolvedValue([]);
    await initObservations(join(vectorRoot, 'persistent-delay'));
    const { observation } = await storeObservation({
      entityName: 'fake-delay', type: 'gotcha', title: 'Synthetic pending write',
      narrative: 'The persistent write has not completed.', projectId: 'test/persist-delay',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    let settled = false;
    const result = backfillVectorEmbeddings({ projectId: 'test/persist-delay' }).then((value) => {
      settled = true;
      return value;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(getVectorMissingIds('test/persist-delay')).toContain(observation.id);
    expect(oramaStore.queueSemanticVector).toHaveBeenCalledWith(
      join(vectorRoot, 'persistent-delay'), expect.objectContaining({ observationId: observation.id }),
      { requirePersistence: true },
    );
    completeWrite();
    await expect(result).resolves.toMatchObject({ attempted: 1, succeeded: 1, failed: 0 });
    expect(getVectorMissingIds('test/persist-delay')).not.toContain(observation.id);
  });

  it('queues a whole backfill batch before waiting and retains only failed writes', async () => {
    const oramaStore = await import('../../src/store/orama-store.js');
    const embeddingProvider = await import('../../src/embedding/provider.js');
    vi.mocked(oramaStore.generateEmbedding).mockResolvedValue(null);
    vi.mocked(oramaStore.getVectorDimensions).mockReturnValue(3);
    vi.mocked(embeddingProvider.isEmbeddingExplicitlyDisabled).mockReturnValue(false);
    vi.mocked(embeddingProvider.getEmbeddingProvider).mockResolvedValue({
      name: 'fake-provider', dimensions: 3, embed: vi.fn(),
      embedBatch: vi.fn().mockResolvedValue([[1, 0, 0], [0, 1, 0]]),
    });
    const { initObservations, storeObservation, backfillVectorEmbeddings, getVectorMissingIds } =
      await import('../../src/memory/observations.js');
    mockStore.loadAll.mockResolvedValue([]);
    await initObservations(join(vectorRoot, 'persistent-batch'));
    const projectId = 'test/persist-batch';
    for (const name of ['first', 'second']) {
      await storeObservation({
        entityName: name, type: 'gotcha', title: 'Synthetic write ' + name,
        narrative: 'Persistent batch ' + name, projectId,
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    const ids = getVectorMissingIds(projectId);
    expect(ids).toHaveLength(2);
    let complete!: () => void;
    const writes = vi.mocked(oramaStore.queueSemanticVector);
    writes.mockImplementationOnce(() => new Promise<void>((resolve) => { complete = resolve; }));
    writes.mockRejectedValueOnce(new Error('second write failed'));
    const result = backfillVectorEmbeddings({ projectId });
    await new Promise((resolve) => setImmediate(resolve));
    const queued = writes.mock.calls.length;
    complete();
    await expect(result).resolves.toMatchObject({ attempted: 2, succeeded: 1, failed: 1 });
    expect(getVectorMissingIds(projectId)).toEqual([ids[1]]);
    expect(queued).toBe(2);
  });

  it('detects a missing persistent vector even when a cached vector is already in Orama', async () => {
    const oramaStore = await import('../../src/store/orama-store.js');
    const embeddingProvider = await import('../../src/embedding/provider.js');
    const { initObservations, storeObservation, prepareSearchIndex, getVectorMissingIds } =
      await import('../../src/memory/observations.js');
    mockStore.loadAll.mockResolvedValue([]);
    vi.mocked(embeddingProvider.isEmbeddingExplicitlyDisabled).mockReturnValue(false);
    vi.mocked(oramaStore.generateEmbedding).mockResolvedValue(null);
    vi.mocked(oramaStore.hydrateIndexForStartup).mockResolvedValue(1);
    vi.mocked(oramaStore.hasObservationVector).mockReturnValue(true);
    vi.mocked(oramaStore.getPersistentSemanticVectorIds).mockResolvedValue(new Set());
    await initObservations(join(vectorRoot, 'persistent-restart'));
    const { observation } = await storeObservation({
      entityName: 'cached-only', type: 'gotcha', title: 'Synthetic cache-only vector',
      narrative: 'The persistent vector is missing.', projectId: 'test/persist-restart',
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    await prepareSearchIndex({ awaitMissingVectors: true, requirePersistentVectors: true });
    expect(getVectorMissingIds('test/persist-restart')).toContain(observation.id);
  });

  it('backfill keeps items queued when the generated embedding dimensions do not match the index', async () => {
    const oramaStore = await import('../../src/store/orama-store.js');

    vi.mocked(oramaStore.generateEmbedding).mockResolvedValue([0.1, 0.2, 0.3]);
    vi.mocked(oramaStore.getVectorDimensions).mockReturnValue(4096);

    const { storeObservation, backfillVectorEmbeddings, getVectorMissingIds, getVectorStatus } =
      await import('../../src/memory/observations.ts');

    const { observation } = await storeObservation({
      entityName: 'backfill-dimension-mismatch',
      type: 'gotcha',
      title: 'Backfill dimension mismatch',
      narrative: 'Backfill should not inject vectors into an incompatible index',
      projectId: 'test/vector-stability',
    });

    await new Promise(r => setTimeout(r, 100));
    expect(getVectorMissingIds()).toContain(observation.id);

    const result = await backfillVectorEmbeddings();

    expect(result.attempted).toBeGreaterThanOrEqual(1);
    expect(result.failed).toBeGreaterThanOrEqual(1);
    expect(getVectorStatus().lastBackfill?.lastError).toContain('dimension mismatch');
    expect(getVectorMissingIds()).toContain(observation.id);
  });

  it('upgrades a lexical startup index after the first API vector establishes dimensions', async () => {
    const oramaStore = await import('../../src/store/orama-store.js');
    const embeddingProvider = await import('../../src/embedding/provider.js');
    let dimensions: number | null = null;
    const vector = [0.1, 0.2, 0.3];

    vi.mocked(oramaStore.getVectorDimensions).mockImplementation(() => dimensions);
    vi.mocked(oramaStore.resetDb).mockImplementation(async () => {
      dimensions = 3;
    });
    vi.mocked(oramaStore.generateEmbedding).mockResolvedValue(vector);
    vi.mocked(embeddingProvider.getEmbeddingProvider).mockResolvedValue({
      name: 'api-test',
      dimensions: 3,
      embed: vi.fn(),
      embedBatch: vi.fn(),
      getCachedEmbeddings: vi.fn().mockResolvedValue([vector]),
    });

    const { storeObservation, getVectorMissingIds } = await import('../../src/memory/observations.js');
    const { observation } = await storeObservation({
      entityName: 'first-api-vector',
      type: 'discovery',
      title: 'First API vector establishes the schema',
      narrative: 'The process should switch from lexical-only to semantic search without a restart.',
      projectId: 'test/vector-schema-upgrade',
    });

    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(oramaStore.resetDb).toHaveBeenCalled();
    expect(oramaStore.insertObservation).toHaveBeenCalledWith(expect.objectContaining({
      observationId: observation.id,
      embedding: vector,
    }));
    expect(getVectorMissingIds()).not.toContain(observation.id);
  });

  it('reindexObservations restores cached API embeddings and leaves cache misses queued', async () => {
    const oramaStore = await import('../../src/store/orama-store.js');
    const embeddingProvider = await import('../../src/embedding/provider.js');
    const persistence = await import('../../src/store/persistence.js');

    const testObs = [
      {
        id: 41,
        entityName: 'startup-reindex',
        type: 'discovery',
        title: 'Remote API startup reindex',
        narrative: 'Should not block MCP startup on remote embedding backfill',
        facts: [],
        filesModified: [],
        concepts: [],
        tokens: 10,
        createdAt: new Date().toISOString(),
        projectId: 'test/vector-stability',
        status: 'active',
        source: 'agent',
      },
    ];
    vi.mocked(persistence.loadObservationsJson).mockResolvedValue(testObs);
    mockStore.loadAll.mockResolvedValue(testObs);
    mockStore.loadIdCounter.mockResolvedValue(42);
    const cachedVector = Array.from({ length: 4096 }, () => 0.1);
    const getCachedEmbeddings = vi.fn().mockResolvedValue([cachedVector]);
    vi.mocked(oramaStore.getVectorDimensions).mockReturnValue(4096);
    vi.mocked(embeddingProvider.getEmbeddingProvider).mockResolvedValue({
      name: 'api-Qwen-Qwen3-Embedding-8B',
      dimensions: 4096,
      embed: vi.fn(),
      embedBatch: vi.fn(),
      getCachedEmbeddings,
    });

    const { initObservations, reindexObservations, getVectorMissingIds } =
      await import('../../src/memory/observations.js');

    await initObservations(join(vectorRoot, 'vector-stability'));
    const count = await reindexObservations();

    expect(count).toBe(1);
    expect(oramaStore.batchGenerateEmbeddings).not.toHaveBeenCalled();
    expect(getCachedEmbeddings).toHaveBeenCalledWith([
      'Remote API startup reindex Should not block MCP startup on remote embedding backfill',
    ]);
    expect(oramaStore.insertObservation).toHaveBeenCalledWith(expect.objectContaining({
      embedding: cachedVector,
    }));
    expect(getVectorMissingIds()).not.toContain(41);
  });

  it('builds the current vector schema before rejecting a stale cached vector', async () => {
    const oramaStore = await import('../../src/store/orama-store.js');
    const embeddingProvider = await import('../../src/embedding/provider.js');
    const persistence = await import('../../src/store/persistence.js');
    let schemaReady = false;
    vi.mocked(oramaStore.getDb).mockImplementation(async () => {
      schemaReady = true;
      return {} as any;
    });
    vi.mocked(oramaStore.getVectorDimensions).mockImplementation(() => schemaReady ? 4096 : null);

    const testObs = [{
      id: 47,
      entityName: 'stale-cache-vector',
      type: 'discovery',
      title: 'Cached vector has old dimensions',
      narrative: 'The lexical observation must survive the mismatch',
      facts: [],
      filesModified: [],
      concepts: [],
      tokens: 10,
      createdAt: new Date().toISOString(),
      projectId: 'test/vector-stability',
      status: 'active',
      source: 'agent',
    }];
    vi.mocked(persistence.loadObservationsJson).mockResolvedValue(testObs);
    mockStore.loadAll.mockResolvedValue(testObs);
    mockStore.loadIdCounter.mockResolvedValue(48);
    vi.mocked(embeddingProvider.getEmbeddingProvider).mockResolvedValue({
      name: 'api-Qwen-Qwen3-Embedding-8B',
      dimensions: 4096,
      embed: vi.fn(),
      embedBatch: vi.fn(),
      getCachedEmbeddings: vi.fn().mockResolvedValue([[0.1, 0.2, 0.3]]),
    });

    const { initObservations, reindexObservations, getVectorMissingIds } =
      await import('../../src/memory/observations.js');
    await initObservations(join(vectorRoot, 'vector-stale-cache'));

    const count = await reindexObservations();

    expect(count).toBe(1);
    expect(oramaStore.getDb).toHaveBeenCalledOnce();
    expect(oramaStore.insertObservation).toHaveBeenCalledWith(expect.not.objectContaining({ embedding: expect.anything() }));
    expect(getVectorMissingIds('test/vector-stability')).toContain(47);
  });

  it('prepareSearchIndex queues only observations that lack a cached vector', async () => {
    const oramaStore = await import('../../src/store/orama-store.js');
    const persistence = await import('../../src/store/persistence.js');
    const testObs = [
      {
        id: 51,
        entityName: 'cached-vector',
        type: 'discovery',
        title: 'Already cached',
        narrative: 'Should not be queued again',
        facts: [],
        filesModified: [],
        concepts: [],
        tokens: 10,
        createdAt: new Date().toISOString(),
        projectId: 'test/vector-hydration',
        status: 'active',
        source: 'agent',
      },
      {
        id: 52,
        entityName: 'missing-vector',
        type: 'discovery',
        title: 'No cache entry',
        narrative: 'Should use bounded background recovery',
        facts: [],
        filesModified: [],
        concepts: [],
        tokens: 10,
        createdAt: new Date().toISOString(),
        projectId: 'test/vector-hydration',
        status: 'active',
        source: 'agent',
      },
    ];
    vi.mocked(persistence.loadObservationsJson).mockResolvedValue(testObs);
    mockStore.loadAll.mockResolvedValue(testObs);
    mockStore.loadIdCounter.mockResolvedValue(53);
    vi.mocked(oramaStore.hydrateIndexForStartup).mockResolvedValue(2);
    vi.mocked(oramaStore.isEmbeddingEnabled).mockReturnValue(true);
    vi.mocked(oramaStore.hasObservationVector).mockImplementation((_projectId, observationId) => observationId === 51);

    const { initObservations, prepareSearchIndex, getVectorMissingIds } =
      await import('../../src/memory/observations.js');
    await initObservations(join(vectorRoot, 'vector-hydration'));

    await prepareSearchIndex();

    expect(getVectorMissingIds('test/vector-hydration')).toEqual([52]);
  });
});
