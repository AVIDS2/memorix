import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  closeSemanticIndexes,
  createSemanticIndexProfile,
  deleteSemanticVector,
  ensureSemanticIndex,
  isSemanticIndexAvailable,
  optimizeSemanticIndexes,
  resetSemanticIndexRuntime,
  searchSemanticVectors,
  upsertSemanticVectors,
} from '../../src/search/semantic-index.js';

// LanceDB 0.40 ships a native macOS binary for arm64 only.
describe.skipIf(process.platform === 'darwin' && process.arch === 'x64')('refined semantic index', () => {
  let dataDir = '';

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeSemanticIndexes();
    resetSemanticIndexRuntime();
    vi.unstubAllEnvs();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    dataDir = '';
  });

  it('repairs a cosine index and preserves filtered results across mutations and reopening', async () => {
    expect(await isSemanticIndexAvailable()).toBe(true);
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-semantic-refined-'));
    const profile = createSemanticIndexProfile({ name: 'refined-contract', dimensions: 8 });
    vi.stubEnv('MEMORIX_SEMANTIC_INDEX', 'exact');
    vi.stubEnv('MEMORIX_SEMANTIC_INDEX_THRESHOLD', '10000');
    const records = Array.from({ length: 320 }, (_, i) => ({
      observationId: i + 10,
      projectId: 'other',
      status: 'active',
      vector: [0, 1 + i / 320, Math.sin(i), Math.cos(i), Math.sin(i * 0.7), Math.cos(i * 0.3), i / 320, 0.5],
    }));
    await upsertSemanticVectors(dataDir, profile, [
      ...records,
      { observationId: 1, projectId: 'alpha', status: 'active', vector: [10, 0, 0, 0, 0, 0, 0, 0] },
      { observationId: 2, projectId: 'alpha', status: 'active', vector: [2, 1, 0, 0, 0, 0, 0, 0] },
      { observationId: 1, projectId: 'beta', status: 'active', vector: [1, 0, 0, 0, 0, 0, 0, 0] },
    ]);
    await closeSemanticIndexes();
    vi.stubEnv('MEMORIX_SEMANTIC_INDEX_THRESHOLD', '1');
    expect(await ensureSemanticIndex(dataDir, profile)).toBe(false);

    // Read metadata through the optional native package without importing it at module load.
    const require = createRequire(path.join(process.cwd(), 'package.json'));
    const lance = require('@lancedb/lancedb');
    const listIndices = async (): Promise<Array<{ columns: string[]; indexType: string }>> => {
      const connection = await lance.connect(path.join(dataDir, 'semantic-index'));
      try {
        const names: string[] = await connection.tableNames();
        expect(names).toHaveLength(1);
        const table = await connection.openTable(names[0]);
        try {
          return await table.listIndices();
        } finally {
          table.close();
        }
      } finally {
        connection.close();
      }
    };
    expect(await listIndices()).toEqual([]);
    // Default repair must not opt into ANN even when the threshold is met.
    vi.stubEnv('MEMORIX_SEMANTIC_INDEX', undefined);
    expect(await optimizeSemanticIndexes(dataDir)).toHaveLength(1);
    expect(await listIndices()).toEqual([]);
    // Refined repair must still respect the threshold.
    vi.stubEnv('MEMORIX_SEMANTIC_INDEX', 'refined');
    vi.stubEnv('MEMORIX_SEMANTIC_INDEX_THRESHOLD', '10000');
    expect(await optimizeSemanticIndexes(dataDir)).toHaveLength(1);
    expect(await listIndices()).toEqual([]);
    vi.stubEnv('MEMORIX_SEMANTIC_INDEX_THRESHOLD', '1');
    expect(await optimizeSemanticIndexes(dataDir)).toHaveLength(1);
    const vectorIndex = (await listIndices()).find(index => index.columns.includes('vector'));
    expect(vectorIndex?.indexType.replace(/[^a-z]/gi, '').toLowerCase()).toContain('hnswsq');

    const search = async (mode: 'exact' | 'refined') => {
      vi.stubEnv('MEMORIX_SEMANTIC_INDEX', mode);
      const hits = await searchSemanticVectors({
        dataDir, profile, vector: [1, 0, 0, 0, 0, 0, 0, 0], projectId: 'alpha', limit: 3,
      });
      return hits?.map(hit => ({ id: hit.observationId, project: hit.projectId, distance: hit.distance }));
    };
    const compare = async (ids: number[]) => {
      const exact = await search('exact');
      const refined = await search('refined');
      expect(exact?.map(hit => hit.id)).toEqual(ids);
      expect(refined?.map(hit => hit.id)).toEqual(ids);
      expect(refined?.every(hit => hit.project === 'alpha')).toBe(true);
      for (let i = 0; i < ids.length; i++) {
        expect(refined![i].distance).toBeCloseTo(exact![i].distance, 4);
      }
    };
    await compare([1, 2]);
    // A failed ANN configuration must retry with cosine and bypass the index,
    // retaining the project predicate even when another project has a closer row.
    const ef = vi.spyOn(lance.VectorQuery.prototype, 'ef').mockImplementation(() => {
      throw new Error('synthetic ef failure');
    });
    const bypass = vi.spyOn(lance.VectorQuery.prototype, 'bypassVectorIndex');
    const distanceType = vi.spyOn(lance.VectorQuery.prototype, 'distanceType');
    try {
      const fallback = await search('refined');
      expect(ef).toHaveBeenCalled();
      expect(bypass).toHaveBeenCalled();
      expect(distanceType).toHaveBeenCalledWith('cosine');
      expect(fallback?.map(hit => hit.id)).toEqual([1, 2]);
      expect(fallback?.every(hit => hit.project === 'alpha')).toBe(true);
      expect(fallback?.[1].distance).toBeCloseTo(1 - 2 / Math.sqrt(5), 4);
    } finally {
      ef.mockRestore();
      bypass.mockRestore();
      distanceType.mockRestore();
    }
    await closeSemanticIndexes();
    await upsertSemanticVectors(dataDir, profile, [
      { observationId: 2, projectId: 'alpha', status: 'active', vector: [0, 1, 0, 0, 0, 0, 0, 0] },
      { observationId: 3, projectId: 'alpha', status: 'active', vector: [4, 1, 0, 0, 0, 0, 0, 0] },
    ]);
    await deleteSemanticVector(dataDir, profile, 1, 'alpha');
    await closeSemanticIndexes();
    await compare([3, 2]);
  }, 60_000);
});
