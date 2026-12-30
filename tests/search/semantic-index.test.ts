import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  closeSemanticIndexes,
  closeSemanticIndex,
  releaseIdleSemanticIndexes,
  createSemanticIndexProfile,
  deleteSemanticVector,
  ensureSemanticIndex,
  getSemanticIndexStats,
  optimizeSemanticIndexes,
  listSemanticVectorIds,
  listSemanticVectorKeys,
  semanticVectorKey,
  isSemanticIndexAvailable,
  resetSemanticIndexRuntime,
  searchSemanticVectors,
  upsertSemanticVector,
  upsertSemanticVectors,
} from '../../src/search/semantic-index.js';

// LanceDB 0.40 ships a native macOS binary for arm64 only.
describe.skipIf(process.platform === 'darwin' && process.arch === 'x64')('persistent semantic shadow index', () => {
  let dataDir = '';

  afterEach(async () => {
    await closeSemanticIndexes();
    resetSemanticIndexRuntime();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    dataDir = '';
  });

  it('skips active reads and queued writes and reopens the same vectors after standby', async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-semantic-idle-'));
    const profile = createSemanticIndexProfile({ name: 'idle', dimensions: 3 });
    const record = { observationId: 1, projectId: 'alpha', status: 'active', vector: [1, 0, 0] };
    await upsertSemanticVectors(dataDir, profile, [record]);
    await ensureSemanticIndex(dataDir, profile);
    const read = searchSemanticVectors({ dataDir, profile, vector: record.vector });
    expect(await releaseIdleSemanticIndexes()).toBe(0);
    expect((await read)?.[0].observationId).toBe(1);
    const pending = upsertSemanticVector(dataDir, profile, { ...record, observationId: 2 });
    expect(await releaseIdleSemanticIndexes()).toBe(0);
    await pending;
    await ensureSemanticIndex(dataDir, profile);
    expect(await releaseIdleSemanticIndexes()).toBe(1);
    expect(await releaseIdleSemanticIndexes()).toBe(0);
    expect(await listSemanticVectorKeys(dataDir, profile)).toEqual(new Set(['alpha:1', 'alpha:2']));
  });

  it('stores and searches vectors without exposing full documents', async () => {
    if (!(await isSemanticIndexAvailable())) {
      throw new Error('LanceDB is unavailable in the supported Node test environment');
    }
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-semantic-'));
    const profile = createSemanticIndexProfile({ name: 'test-embedding', dimensions: 3 });

    await upsertSemanticVectors(dataDir, profile, [
      { observationId: 1, projectId: 'project-alpha', status: 'active', vector: [1, 0, 0] },
      { observationId: 2, projectId: 'project-alpha', status: 'active', vector: [0, 1, 0] },
      { observationId: 3, projectId: 'project-beta', status: 'active', vector: [1, 0.1, 0] },
    ]);

    const results = await searchSemanticVectors({
      dataDir,
      profile,
      vector: [1, 0, 0],
      projectId: 'project-alpha',
      status: 'active',
      limit: 10,
    });

    expect(results?.map((result) => result.observationId)).toEqual([1, 2]);
    expect(results?.every((result) => !('title' in result))).toBe(true);

    await deleteSemanticVector(dataDir, profile, 1, 'project-alpha');
    const afterDelete = await searchSemanticVectors({
      dataDir,
      profile,
      vector: [1, 0, 0],
      projectId: 'project-alpha',
      limit: 10,
    });
    expect(afterDelete?.map((result) => result.observationId)).toEqual([2]);
  });

  it('builds a persistent HNSW/quantized index when the table crosses the threshold', async () => {
    if (!(await isSemanticIndexAvailable())) {
      throw new Error('LanceDB is unavailable in the supported Node test environment');
    }
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-semantic-indexed-'));
    const previousThreshold = process.env.MEMORIX_SEMANTIC_INDEX_THRESHOLD;
    process.env.MEMORIX_SEMANTIC_INDEX_THRESHOLD = '1';
    try {
      const profile = createSemanticIndexProfile({ name: 'indexed-embedding', dimensions: 3 });
      await upsertSemanticVectors(dataDir, profile, [
        { observationId: 1, projectId: 'project-alpha', status: 'active', vector: [1, 0, 0] },
        { observationId: 2, projectId: 'project-alpha', status: 'active', vector: [0, 1, 0] },
      ]);
      await expect(ensureSemanticIndex(dataDir, profile)).resolves.toBe(true);
      const result = await searchSemanticVectors({ dataDir, profile, vector: [1, 0, 0], limit: 1 });
      expect(result?.[0]?.observationId).toBe(1);
    } finally {
      if (previousThreshold === undefined) delete process.env.MEMORIX_SEMANTIC_INDEX_THRESHOLD;
      else process.env.MEMORIX_SEMANTIC_INDEX_THRESHOLD = previousThreshold;
    }
  });

  it('keeps two projects when they share an observation id', async () => {
    if (!(await isSemanticIndexAvailable())) {
      throw new Error('LanceDB is unavailable in the supported Node test environment');
    }
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-semantic-projects-'));
    const profile = createSemanticIndexProfile({ name: 'project-identity', dimensions: 3 });

    await upsertSemanticVectors(dataDir, profile, [
      { observationId: 6468, projectId: 'ruan-cat/common', status: 'active', vector: [0, 1, 0] },
    ]);
    await upsertSemanticVectors(dataDir, profile, [
      { observationId: 6468, projectId: 'ruan-cat/monorepo', status: 'active', vector: [1, 0, 0] },
    ]);

    const monorepo = await searchSemanticVectors({
      dataDir,
      profile,
      vector: [1, 0, 0],
      projectId: 'ruan-cat/monorepo',
      limit: 5,
    });
    const common = await searchSemanticVectors({
      dataDir,
      profile,
      vector: [0, 1, 0],
      projectId: 'ruan-cat/common',
      limit: 5,
    });
    const keys = await listSemanticVectorKeys(dataDir, profile);

    expect(monorepo?.map((result) => result.observationId)).toEqual([6468]);
    expect(monorepo?.[0]?.projectId).toBe('ruan-cat/monorepo');
    expect(common?.map((result) => result.observationId)).toEqual([6468]);
    expect(common?.[0]?.projectId).toBe('ruan-cat/common');
    expect(keys?.has(semanticVectorKey('ruan-cat/monorepo', 6468))).toBe(true);
    expect(keys?.has(semanticVectorKey('ruan-cat/common', 6468))).toBe(true);

    await deleteSemanticVector(dataDir, profile, 6468, 'ruan-cat/monorepo');
    expect((await listSemanticVectorKeys(dataDir, profile))?.has(semanticVectorKey('ruan-cat/common', 6468))).toBe(true);
    expect((await listSemanticVectorKeys(dataDir, profile))?.has(semanticVectorKey('ruan-cat/monorepo', 6468))).toBe(false);
  });

  it('returns null when the derived table has not been built', async () => {
    if (!(await isSemanticIndexAvailable())) {
      throw new Error('LanceDB is unavailable in the supported Node test environment');
    }
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-semantic-empty-'));
    const profile = createSemanticIndexProfile({ name: 'empty-embedding', dimensions: 3 });

    await expect(searchSemanticVectors({
      dataDir,
      profile,
      vector: [1, 0, 0],
      limit: 5,
    })).resolves.toBeNull();
  });

  it('coalesces single-vector writes into bounded Lance commits', async () => {
    if (!(await isSemanticIndexAvailable())) {
      throw new Error('LanceDB is unavailable in the supported Node test environment');
    }
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-semantic-batch-'));
    const profile = createSemanticIndexProfile({ name: 'batched-embedding', dimensions: 3 });
    await Promise.all(Array.from({ length: 25 }, (_, observationId) => upsertSemanticVector(dataDir, profile, {
      observationId: observationId + 1,
      projectId: 'project-alpha',
      status: 'active',
      vector: [1, 0, 0],
    })));

    const stats = await getSemanticIndexStats(dataDir, profile);
    expect(stats?.rowCount).toBe(25);
    expect(stats?.version ?? 99).toBeLessThan(10);
    expect((await listSemanticVectorIds(dataDir, profile))?.size).toBe(25);
  });

  it.each([true, false])('observes backfill by a separate connection (existing table: %s)', async (preload) => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-semantic-reader-'));
    const profile = createSemanticIndexProfile({ name: 'external-writer', dimensions: 3 });
    const record = { observationId: 1, projectId: 'project-alpha', status: 'active', vector: [1, 0, 0] };
    if (preload) await upsertSemanticVectors(dataDir, profile, [record]);
    expect((await listSemanticVectorKeys(dataDir, profile))?.size ?? 0).toBe(preload ? 1 : 0);

    // Load the same module with its own connection cache, like the detached worker.
    vi.resetModules();
    const writer = await import('../../src/search/semantic-index.js');
    try {
      await writer.upsertSemanticVectors(dataDir, profile, [{ ...record, observationId: 2 }]);
      const after = await listSemanticVectorKeys(dataDir, profile);
      expect(after?.has(semanticVectorKey(record.projectId, 2))).toBe(true);
    } finally {
      await writer.closeSemanticIndexes();
    }
  });

  it('repairs persisted tables without an embedding provider', async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-semantic-repair-'));
    const profile = createSemanticIndexProfile({ name: 'repair-embedding', dimensions: 3 });
    await upsertSemanticVectors(dataDir, profile, [
      { observationId: 1, projectId: 'project-alpha', status: 'active', vector: [1, 0, 0] },
    ]);
    await closeSemanticIndexes();

    await expect(optimizeSemanticIndexes(dataDir)).resolves.toHaveLength(1);
    expect((await getSemanticIndexStats(dataDir, profile))?.rowCount).toBe(1);
  });

  it('flushes pending writes before closing one data directory', async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-semantic-close-'));
    const profile = createSemanticIndexProfile({ name: 'close-embedding', dimensions: 3 });
    const write = upsertSemanticVector(dataDir, profile, {
      observationId: 1, projectId: 'project-alpha', status: 'active', vector: [1, 0, 0],
    });
    await closeSemanticIndex(dataDir);
    await write;
    expect((await getSemanticIndexStats(dataDir, profile))?.rowCount).toBe(1);
  });
});
