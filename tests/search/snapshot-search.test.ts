import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { searchSnapshot } from '../../src/search/snapshot-search.js';
import {
  closeSemanticIndexes,
  createSemanticIndexProfile,
  getSemanticIndexStats,
  isSemanticIndexAvailable,
  resetSemanticIndexRuntime,
  upsertSemanticVectors,
} from '../../src/search/semantic-index.js';

const rows = [
  { id: 1, projectId: 'org/project', title: 'alpha guide', narrative: 'Keyword documentation' },
  { id: 2, projectId: 'org/project', title: 'Ocean', narrative: 'A semantic result without the search term' },
  { id: 1, projectId: 'other/project', title: 'Secret alpha', narrative: 'Unauthorized result' },
  { id: 3, projectId: 'org/project', title: '部署流程', narrative: '如何安全部署应用程序' },
];

describe.skipIf(process.platform === 'darwin' && process.arch === 'x64')('read-only snapshot search', () => {
  let dataDir = '';
  const profile = createSemanticIndexProfile({ name: 'snapshot-test', dimensions: 3 });
  const embedQuery = vi.fn(async (_text: string) => [1, 0, 0]);
  const documents = () => rows;
  const semantic = () => ({ dataDir, provider: 'snapshot-test', dimensions: 3, embedQuery });
  const options = () => ({ projectId: 'org/project', query: 'alpha', quality: 'balanced' as const, limit: 5, documents });

  async function makeIndex() {
    if (!(await isSemanticIndexAvailable())) throw new Error('LanceDB is unavailable in the supported Node test environment');
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-snapshot-search-'));
    await upsertSemanticVectors(dataDir, profile, [
      { observationId: 1, projectId: 'org/project', status: 'active', vector: [0, 1, 0] },
      { observationId: 2, projectId: 'org/project', status: 'active', vector: [1, 0, 0] },
      { observationId: 1, projectId: 'other/project', status: 'active', vector: [1, 0, 0] },
    ]);
  }

  afterEach(async () => {
    await closeSemanticIndexes();
    resetSemanticIndexRuntime();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    dataDir = '';
    embedQuery.mockClear();
  });

  it('uses keyword search without requesting an embedding and filters unauthorized rows', async () => {
    const result = await searchSnapshot({ ...options(), mode: 'keyword', semantic: semantic() });
    expect(result.retrieval).toMatchObject({ backend: 'keyword', vectorUsed: false });
    expect(typeof result.retrieval.intent).toBe('string');
    expect(result.entries).toContainEqual(rows[0]);
    expect(result.entries.every((row) => row.projectId === 'org/project')).toBe(true);
    expect(embedQuery).not.toHaveBeenCalled();
  });

  it('finds Chinese natural language using lexical search', async () => {
    const result = await searchSnapshot({ ...options(), query: '之前怎么做安全部署？', mode: 'keyword', quality: 'thorough' });
    expect(result.entries).toContainEqual(rows[3]);
    expect(result.entries.every((row) => row.projectId === 'org/project')).toBe(true);
  });

  it('reuses vectors and retains both retrieval lanes without changing the index', async () => {
    await makeIndex();
    const before = await getSemanticIndexStats(dataDir, profile);
    expect(before?.rowCount).toBe(3);
    const vector = await searchSnapshot({ ...options(), mode: 'vector', semantic: semantic() });
    expect(vector.retrieval).toMatchObject({ backend: 'vector', vectorUsed: true });
    expect(vector.entries[0]).toEqual(rows[1]);
    expect(vector.entries.every((row) => row.projectId === 'org/project')).toBe(true);
    const hybrid = await searchSnapshot({ ...options(), mode: 'hybrid', semantic: semantic() });
    expect(hybrid.retrieval).toMatchObject({ backend: 'hybrid', vectorUsed: true });
    expect(hybrid.entries).toContainEqual(rows[0]);
    expect(hybrid.entries).toContainEqual(rows[1]);
    expect(hybrid.entries.every((row) => row.projectId === 'org/project')).toBe(true);
    expect(embedQuery).toHaveBeenCalledTimes(2);
    expect(embedQuery.mock.calls.map(([text]) => text)).toEqual(['alpha', 'alpha']);
    const after = await getSemanticIndexStats(dataDir, profile);
    expect(after?.rowCount).toBe(before?.rowCount);
    expect(after?.version).toBe(before?.version);
  });

  it('does not pay for a vector when only other projects are indexed', async () => {
    await makeIndex();
    const result = await searchSnapshot({ ...options(), projectId: 'empty/books', mode: 'hybrid', semantic: semantic() });
    expect(result.entries).toEqual([]);
    expect(embedQuery).not.toHaveBeenCalled();
  });

  it('never resolves a shadow hit outside the supplied view', async () => {
    await makeIndex();
    const result = await searchSnapshot({ ...options(), mode: 'vector', semantic: semantic(),
      documents: () => [rows[0], rows[2]] });
    expect(result.entries).toEqual([rows[0]]);
  });

  it('rejects invalid query embeddings without a second attempt', async () => {
    await makeIndex();
    embedQuery.mockResolvedValueOnce([1, 2]);
    await expect(searchSnapshot({ ...options(), mode: 'hybrid', semantic: semantic() })).rejects.toThrow('Invalid query vector');
    expect(embedQuery).toHaveBeenCalledTimes(1);
  });

  it.each(['missing', 'wrong profile'] as const)('falls back to keyword without embedding for %s', async (reason) => {
    if (reason === 'wrong profile') await makeIndex();
    else dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-snapshot-empty-'));
    const config = reason === 'wrong profile' ? { ...semantic(), provider: 'different-provider' } : semantic();
    const before = reason === 'wrong profile' ? await getSemanticIndexStats(dataDir, profile) : null;
    const result = await searchSnapshot({ ...options(), mode: 'hybrid', semantic: config });
    expect(result.retrieval).toMatchObject({ backend: 'keyword', vectorUsed: false });
    expect(result.entries).toContainEqual(rows[0]);
    expect(embedQuery).not.toHaveBeenCalled();
    if (before) {
      const after = await getSemanticIndexStats(dataDir, profile);
      expect(after?.rowCount).toBe(before.rowCount);
      expect(after?.version).toBe(before.version);
    }
    await expect(searchSnapshot({ ...options(), mode: 'vector', semantic: config })).rejects.toThrow();
    expect(embedQuery).not.toHaveBeenCalled();
  });
});
