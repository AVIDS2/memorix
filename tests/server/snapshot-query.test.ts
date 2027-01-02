import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSnapshotQuery } from '../../src/server/snapshot-query.js';

const env = {
  MEMORIX_REMOTE_EMBED_URL: 'http://127.0.0.1:8080/v1/embeddings',
  MEMORIX_REMOTE_EMBED_MODEL: 'org/model',
  MEMORIX_REMOTE_EMBED_DIMENSIONS: '3',
};
const response = () => ({ ok: true, json: async () => ({ model: 'org/model', data: [{ embedding: [1, 2, 3] }] }) });

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('snapshot query embeddings', () => {
  it('is disabled by default and rejects partial or unsafe configuration', () => {
    expect(createSnapshotQuery({})).toBeUndefined();
    expect(() => createSnapshotQuery({ MEMORIX_REMOTE_EMBED_MODEL: 'x' })).toThrow();
    for (const url of ['http://localhost:8080/v1/embeddings', 'http://127.0.0.1:0/v1/embeddings', 'http://127.0.0.1:8080/v1/embeddings?x=1', 'https://127.0.0.1:8080/v1/embeddings']) {
      expect(() => createSnapshotQuery({ ...env, MEMORIX_REMOTE_EMBED_URL: url })).toThrow();
    }
    expect(() => createSnapshotQuery({ ...env, MEMORIX_REMOTE_EMBED_DIMENSIONS: '0' })).toThrow();
  });

  it('coalesces concurrent queries and caches them for 120 seconds', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => response());
    vi.stubGlobal('fetch', fetchMock);
    const query = createSnapshotQuery(env)!('account', 'project');
    expect(query.provider).toBe('api-org-model');
    expect(query.dimensions).toBe(3);
    expect(await Promise.all([query.embedQuery('hello'), query.embedQuery('hello')])).toEqual([[1, 2, 3], [1, 2, 3]]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'error', method: 'POST' });
    await vi.advanceTimersByTimeAsync(120_001);
    await query.embedQuery('hello');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('separates cache entries by account and project', async () => {
    const fetchMock = vi.fn(async () => response());
    vi.stubGlobal('fetch', fetchMock);
    const factory = createSnapshotQuery(env)!;
    await factory('a', 'p').embedQuery('same');
    await factory('a', 'q').embedQuery('same');
    await factory('b', 'p').embedQuery('same');
    await factory('a', 'p').embedQuery('same');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('removes failed entries and retries without exposing response details', async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new Error('secret')).mockResolvedValue(response());
    vi.stubGlobal('fetch', fetchMock);
    const query = createSnapshotQuery(env)!('a', 'p');
    await expect(query.embedQuery('x')).rejects.toThrow('Snapshot embedding request failed');
    await expect(query.embedQuery('x')).resolves.toEqual([1, 2, 3]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects invalid model, vector count, dimensions and non-finite values', async () => {
    for (const payload of [
      { model: 'wrong', data: [{ embedding: [1, 2, 3] }] },
      { model: 'org/model', data: [] },
      { model: 'org/model', data: [{ embedding: [1, 2] }] },
      { model: 'org/model', data: [{ embedding: [1, NaN, 3] }] },
    ]) {
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => payload })));
      await expect(createSnapshotQuery(env)!('a', 'p').embedQuery('x')).rejects.toThrow();
    }
  });
});
