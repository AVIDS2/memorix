/**
 * API Embedding Provider Tests
 *
 * Tests the remote API embedding provider with mocked fetch calls.
 * Covers: initialization, single embed, batch embed, caching, retry, errors.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFile } from 'node:fs/promises';

// Mock fetch globally
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

/** Queued embedding API responses (`mockResolvedValueOnce` feeds this queue). */
const pendingFetchResponses: unknown[] = [];

const mockDiskFiles = new Map<string, string>();
let cacheMetadataPayload: string | undefined;

// Mock Headers for consistent behavior
function mockHeaders(entries: [string, string][] = []): { get: (key: string) => string | null } {
  const map = new Map(entries);
  return { get: (key: string) => map.get(key) ?? null };
}

// Mock fs for disk cache
vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(async (path: string) => {
    if (cacheMetadataPayload && path.endsWith('.embedding-api-cache-meta.json')) return cacheMetadataPayload;
    if (!mockDiskFiles.has(path)) throw new Error('no cache');
    return mockDiskFiles.get(path);
  }),
  writeFile: vi.fn(async (path: string, content: string) => {
    mockDiskFiles.set(path, content);
  }),
  mkdir: vi.fn().mockResolvedValue(undefined),
}));

import { APIEmbeddingProvider } from '../../src/embedding/api-provider.ts';
import { clearOllamaOriginCache } from '../../src/embedding/ollama-embed.js';

// Helper: create a mock embedding response
function mockEmbeddingResponse(embeddings: number[][], model = 'text-embedding-3-small') {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve({
      object: 'list',
      data: embeddings.map((embedding, index) => ({
        object: 'embedding',
        index,
        embedding,
      })),
      model,
      usage: {
        prompt_tokens: 10 * embeddings.length,
        total_tokens: 10 * embeddings.length,
      },
    }),
    headers: mockHeaders(),
  };
}

// Helper: create a fixed-size embedding vector
function makeVector(dims: number, seed = 0.1): number[] {
  return Array.from({ length: dims }, (_, i) => Math.sin(seed * (i + 1)));
}

function resolveFetchUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function mockOllamaVersionNotFound() {
  return {
    ok: false,
    status: 404,
    json: async () => ({}),
    headers: mockHeaders(),
  };
}

function mockOllamaVersionResponse(version = '0.6.5') {
  return {
    ok: true,
    status: 200,
    json: async () => ({ version }),
    headers: mockHeaders(),
  };
}

function embeddingPostCalls() {
  return mockFetch.mock.calls.filter(([url]) => {
    const href = resolveFetchUrl(url);
    return href.endsWith('/embeddings') || href.endsWith('/api/embed');
  });
}

describe('API Embedding Provider', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('fetch', mockFetch);
    clearOllamaOriginCache();
    pendingFetchResponses.length = 0;
    mockDiskFiles.clear();
    cacheMetadataPayload = undefined;
    mockFetch.mockResolvedValueOnce = ((value: unknown) => {
      pendingFetchResponses.push(value);
      return mockFetch;
    }) as typeof mockFetch.mockResolvedValueOnce;
    mockFetch.mockImplementation(async (input: RequestInfo | URL) => {
      const href = resolveFetchUrl(input);
      if (href.endsWith('/api/version')) return mockOllamaVersionNotFound();
      const next = pendingFetchResponses.shift();
      if (next === undefined) {
        throw new Error(`No mock fetch response queued for ${href}`);
      }
      return next;
    });
    process.env = {
      ...originalEnv,
      MEMORIX_EMBEDDING: 'api',
      MEMORIX_EMBEDDING_API_KEY: 'test-key-123',
      MEMORIX_EMBEDDING_BASE_URL: 'https://api.test.com/v1',
      MEMORIX_EMBEDDING_MODEL: 'text-embedding-3-small',
    };
    // Remove dimension override and non-embedding lane keys by default
    delete process.env.MEMORIX_EMBEDDING_DIMENSIONS;
    delete process.env.MEMORIX_API_KEY;
    delete process.env.MEMORIX_LLM_API_KEY;
    delete process.env.MEMORIX_LLM_BASE_URL;
    delete process.env.OPENAI_API_KEY;
    delete process.env.DASHSCOPE_API_KEY;
    delete process.env.ALIYUN_API_KEY;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe('initialization', () => {
    it('does not probe remotely when cache-only initialization has no cached dimensions', async () => {
      const provider = await APIEmbeddingProvider.create({ allowNetworkProbe: false });

      expect(provider).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
      const readPaths = vi.mocked(readFile).mock.calls.map(([path]) => String(path));
      expect(readPaths.some((path) => path.endsWith('.embedding-api-cache.json'))).toBe(false);
    });

    it('restores cache-only dimensions from matching vector-cache metadata when dims metadata is missing', async () => {
      const namespace = 'v2|https://api.test.com/v1|text-embedding-3-small|native';
      cacheMetadataPayload = JSON.stringify({
        version: 1,
        entries: [{ namespace, dimensions: 3, ts: Date.now() }],
      });

      const provider = await APIEmbeddingProvider.create({ allowNetworkProbe: false });

      expect(provider).not.toBeNull();
      expect(provider?.dimensions).toBe(3);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should probe API and detect dimensions', async () => {
      const vec1536 = makeVector(1536);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([vec1536]));

      const provider = await APIEmbeddingProvider.create();

      expect(provider.dimensions).toBe(1536);
      expect(provider.name).toBe('api-text-embedding-3-small');
      expect(mockFetch).toHaveBeenCalledTimes(2);

      // Verify probe request (after Ollama origin detection)
      const [url, options] = embeddingPostCalls()[0];
      expect(url).toBe('https://api.test.com/v1/embeddings');
      const body = JSON.parse(options.body);
      expect(body.model).toBe('text-embedding-3-small');
      expect(body.input).toBe('dimension probe');
    });

    it('should support custom dimensions (shortening)', async () => {
      process.env.MEMORIX_EMBEDDING_DIMENSIONS = '512';
      const vec512 = makeVector(512);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([vec512]));

      const provider = await APIEmbeddingProvider.create();

      expect(provider.dimensions).toBe(512);
      const body = JSON.parse(embeddingPostCalls()[0][1].body);
      expect(body.dimensions).toBe(512);
    });

    it('rewrites Ollama OpenAI-compatible embedding calls to /api/embed with keep_alive', async () => {
      process.env.MEMORIX_EMBEDDING_BASE_URL = 'https://ollama.local:19999/v1';

      const dimVec = makeVector(768);
      mockFetch.mockImplementation(async (input: RequestInfo | URL) => {
        const href = resolveFetchUrl(input);
        if (href === 'https://ollama.local:19999/api/version') return mockOllamaVersionResponse('0.6.5');
        if (href.endsWith('/api/version')) return mockOllamaVersionNotFound();
        const next = pendingFetchResponses.shift();
        if (next === undefined) throw new Error(`No mock fetch response queued for ${href}`);
        return next;
      });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ model: 'nomic-embed-text', embeddings: [dimVec] }),
        headers: mockHeaders(),
      });

      const provider = await APIEmbeddingProvider.create();
      expect(provider.dimensions).toBe(768);

      const embedCall = embeddingPostCalls().find(([url]) => String(url).endsWith('/api/embed'));
      expect(embedCall).toBeDefined();
      const embedBody = JSON.parse(embedCall![1].body);
      expect(embedBody.keep_alive).toBe('5m');
      expect(embedBody.input).toBe('dimension probe');
    });

    it('should not reuse cached probe dimensions across requested dimension changes', async () => {
      process.env.MEMORIX_EMBEDDING_DIMENSIONS = '512';
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([makeVector(512)]));

      const shortenedProvider = await APIEmbeddingProvider.create();
      expect(shortenedProvider.dimensions).toBe(512);

      delete process.env.MEMORIX_EMBEDDING_DIMENSIONS;
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([makeVector(1536)]));

      const nativeProvider = await APIEmbeddingProvider.create();

      expect(nativeProvider.dimensions).toBe(1536);
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('should not fall back to memory LLM API key when embedding key is not set', async () => {
      delete process.env.MEMORIX_EMBEDDING_API_KEY;
      process.env.MEMORIX_LLM_API_KEY = 'llm-key-456';

      await expect(APIEmbeddingProvider.create()).rejects.toThrow('No API key');
    });

    it('should not fall back to memory LLM MEMORIX_API_KEY when embedding key is not set', async () => {
      delete process.env.MEMORIX_EMBEDDING_API_KEY;
      process.env.MEMORIX_API_KEY = 'legacy-unified-key';

      await expect(APIEmbeddingProvider.create()).rejects.toThrow('No API key');
    });

    it('should not fall back to provider OPENAI_API_KEY when embedding key is not set', async () => {
      delete process.env.MEMORIX_EMBEDDING_API_KEY;
      delete process.env.MEMORIX_LLM_API_KEY;
      process.env.OPENAI_API_KEY = 'openai-key-789';

      await expect(APIEmbeddingProvider.create()).rejects.toThrow('No API key');
    });

    it('embeds through a LiteLLM proxy without a key, at the local proxy by default', async () => {
      process.env.MEMORIX_EMBEDDING = 'litellm';
      process.env.MEMORIX_EMBEDDING_MODEL = 'emb-small';
      delete process.env.MEMORIX_EMBEDDING_API_KEY;
      delete process.env.MEMORIX_EMBEDDING_BASE_URL;
      delete process.env.LITELLM_API_KEY;
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([makeVector(1536)], 'emb-small'));

      const provider = await APIEmbeddingProvider.create();

      expect(provider.dimensions).toBe(1536);
      const [url, options] = embeddingPostCalls()[0];
      expect(url).toBe('http://localhost:4000/v1/embeddings');
      expect(options.headers).toEqual({ 'Content-Type': 'application/json' });
      expect(JSON.parse(options.body).model).toBe('emb-small');
    });

    it('sends LITELLM_API_KEY to a LiteLLM proxy embedding lane', async () => {
      process.env.MEMORIX_EMBEDDING = 'litellm';
      process.env.MEMORIX_EMBEDDING_MODEL = 'emb-small';
      process.env.MEMORIX_EMBEDDING_BASE_URL = 'https://litellm.internal.test/v1';
      delete process.env.MEMORIX_EMBEDDING_API_KEY;
      process.env.LITELLM_API_KEY = 'sk-litellm-test';
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([makeVector(8)], 'emb-small'));

      await APIEmbeddingProvider.create();

      const [url, options] = embeddingPostCalls()[0];
      expect(url).toBe('https://litellm.internal.test/v1/embeddings');
      expect(options.headers.Authorization).toBe('Bearer sk-litellm-test');
    });

    it('should throw if no API key available', async () => {
      delete process.env.MEMORIX_EMBEDDING_API_KEY;
      delete process.env.MEMORIX_LLM_API_KEY;
      delete process.env.OPENAI_API_KEY;

      await expect(APIEmbeddingProvider.create()).rejects.toThrow('No API key');
    });

    it('should throw if probe returns empty data', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ data: [] }),
        headers: mockHeaders(),
      });

      await expect(APIEmbeddingProvider.create()).rejects.toThrow('probe returned no embeddings');
    });
  });

  describe('single embed', () => {
    it('should embed a single text', async () => {
      const vec = makeVector(1536);
      // Probe call
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([vec]));

      const provider = await APIEmbeddingProvider.create();

      // Embed call
      const embedVec = makeVector(1536, 0.5);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([embedVec]));

      const result = await provider.embed('hello world');

      expect(result).toEqual(embedVec);
      expect(result.length).toBe(1536);
    });

    it('should return cached result on second call', async () => {
      const vec = makeVector(1536);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([vec]));
      const provider = await APIEmbeddingProvider.create();

      const embedVec = makeVector(1536, 0.5);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([embedVec]));

      const result1 = await provider.embed('cache-single-test');
      const result2 = await provider.embed('cache-single-test');

      // Second call should not trigger a new fetch
      expect(mockFetch).toHaveBeenCalledTimes(3); // ollama version + probe + 1 embed only
      expect(result1).toEqual(result2);
    });

    it('should namespace cache entries by model config to avoid stale dimension reuse', async () => {
      const smallVec = makeVector(1536);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([smallVec]));
      const smallProvider = await APIEmbeddingProvider.create();

      const cachedSmallEmbed = makeVector(1536, 0.5);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([cachedSmallEmbed]));
      const firstResult = await smallProvider.embed('shared-text');
      expect(firstResult.length).toBe(1536);

      process.env.MEMORIX_EMBEDDING_MODEL = 'text-embedding-3-large';
      const largeProbe = makeVector(3072, 0.2);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([largeProbe], 'text-embedding-3-large'));
      const largeProvider = await APIEmbeddingProvider.create();

      const largeEmbed = makeVector(3072, 0.7);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([largeEmbed], 'text-embedding-3-large'));

      const secondResult = await largeProvider.embed('shared-text');

      expect(secondResult).toEqual(largeEmbed);
      expect(secondResult.length).toBe(3072);
      expect(mockFetch).toHaveBeenCalledTimes(5);
    });
  });

  describe('batch embed', () => {
    it('should batch embed multiple texts', async () => {
      const probeVec = makeVector(1536);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([probeVec]));
      const provider = await APIEmbeddingProvider.create();

      const vecs = [makeVector(1536, 0.1), makeVector(1536, 0.2), makeVector(1536, 0.3)];
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse(vecs));

      const results = await provider.embedBatch(['text1', 'text2', 'text3']);

      expect(results).toHaveLength(3);
      expect(results[0]).toEqual(vecs[0]);
      expect(results[1]).toEqual(vecs[1]);
      expect(results[2]).toEqual(vecs[2]);
    });

    it('should skip cached texts in batch', async () => {
      const probeVec = makeVector(1536);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([probeVec]));
      const provider = await APIEmbeddingProvider.create();

      // First: embed one text
      const vec1 = makeVector(1536, 0.1);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([vec1]));
      await provider.embed('batch-cached-text-unique');

      // Batch with one cached and one new
      const vec2 = makeVector(1536, 0.2);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([vec2]));
      const results = await provider.embedBatch(['batch-cached-text-unique', 'batch-new-text-unique']);

      expect(results).toHaveLength(2);
      expect(results[0]).toEqual(vec1); // from cache
      // The API call should only contain 1 text (the new one)
      const lastBody = JSON.parse(mockFetch.mock.calls[mockFetch.mock.calls.length - 1][1].body);
      expect(lastBody.input).toEqual(['batch-new-text-unique']);
    });

    it('should return all from cache if nothing to embed', async () => {
      const probeVec = makeVector(1536);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([probeVec]));
      const provider = await APIEmbeddingProvider.create();

      // Embed two texts
      const vec1 = makeVector(1536, 0.1);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([vec1]));
      await provider.embed('allcache-text-a');

      const vec2 = makeVector(1536, 0.2);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([vec2]));
      await provider.embed('allcache-text-b');

      const callCount = mockFetch.mock.calls.length;
      const results = await provider.embedBatch(['allcache-text-a', 'allcache-text-b']);

      expect(results).toHaveLength(2);
      expect(mockFetch).toHaveBeenCalledTimes(callCount); // No new calls
    });

    it('should respect DashScope batch size limits', async () => {
      process.env.MEMORIX_EMBEDDING_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
      process.env.MEMORIX_EMBEDDING_MODEL = 'text-embedding-v4';

      const probeVec = makeVector(1024);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([probeVec], 'text-embedding-v4'));
      const provider = await APIEmbeddingProvider.create();

      const inputs = Array.from({ length: 12 }, (_, i) => `dashscope-batch-${i}`);
      const chunk1 = Array.from({ length: 10 }, (_, i) => makeVector(1024, 0.01 * (i + 1)));
      const chunk2 = Array.from({ length: 2 }, (_, i) => makeVector(1024, 0.2 + 0.01 * i));

      mockFetch
        .mockResolvedValueOnce(mockEmbeddingResponse(chunk1, 'text-embedding-v4'))
        .mockResolvedValueOnce(mockEmbeddingResponse(chunk2, 'text-embedding-v4'));

      const results = await provider.embedBatch(inputs);

      expect(results).toHaveLength(12);
      expect(results[0]).toEqual(chunk1[0]);
      expect(results[9]).toEqual(chunk1[9]);
      expect(results[10]).toEqual(chunk2[0]);
      expect(results[11]).toEqual(chunk2[1]);

      const posts = embeddingPostCalls();
      const firstBatchBody = JSON.parse(posts[1][1].body);
      const secondBatchBody = JSON.parse(posts[2][1].body);
      expect(firstBatchBody.input).toHaveLength(10);
      expect(secondBatchBody.input).toHaveLength(2);
    });

    it('should split and retry when provider rejects an oversized batch', async () => {
      const probeVec = makeVector(1536);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([probeVec]));
      const provider = await APIEmbeddingProvider.create();

      const oversizeError = {
        ok: false,
        status: 400,
        headers: mockHeaders(),
        text: () => Promise.resolve('batch size is invalid, it should not be larger than 2'),
      };

      mockFetch
        .mockResolvedValueOnce(oversizeError)
        .mockResolvedValueOnce(mockEmbeddingResponse([makeVector(1536, 0.11), makeVector(1536, 0.12)]))
        .mockResolvedValueOnce(mockEmbeddingResponse([makeVector(1536, 0.21), makeVector(1536, 0.22)]));

      const results = await provider.embedBatch(['split-a', 'split-b', 'split-c', 'split-d']);

      expect(results).toHaveLength(4);
      expect(results.every((item) => Array.isArray(item) && item.length === 1536)).toBe(true);

      const posts = embeddingPostCalls();
      const firstRetryBody = JSON.parse(posts[2][1].body);
      const secondRetryBody = JSON.parse(posts[3][1].body);
      expect(firstRetryBody.input).toEqual(['split-a', 'split-b']);
      expect(secondRetryBody.input).toEqual(['split-c', 'split-d']);
    });

    it('does not split a billing error even when its message mentions batch size', async () => {
      const probeVec = makeVector(1536);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([probeVec]));
      const provider = await APIEmbeddingProvider.create();

      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 402,
        headers: mockHeaders(),
        text: () => Promise.resolve('subscription rejected; batch size was not processed'),
      });

      await expect(provider.embedBatch(['billing-a', 'billing-b', 'billing-c']))
        .rejects.toThrow('402');
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });
  });

  describe('error handling & retry', () => {
    it('allows a bounded caller to disable API retries', async () => {
      const probeVec = makeVector(1536);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([probeVec]));
      const provider = await APIEmbeddingProvider.create();

      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: mockHeaders([['retry-after', '0']]),
        text: () => Promise.resolve('rate limited'),
      });

      await expect(provider.embed('no-retry test', { timeoutMs: 100, retry: false })).rejects.toThrow('429');
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('should retry on 429 rate limit', async () => {
      const probeVec = makeVector(1536);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([probeVec]));
      const provider = await APIEmbeddingProvider.create();

      const embedVec = makeVector(1536, 0.5);
      mockFetch
        .mockResolvedValueOnce({
          ok: false,
          status: 429,
          headers: mockHeaders([['retry-after', '0']]),
          text: () => Promise.resolve('rate limited'),
        })
        .mockResolvedValueOnce(mockEmbeddingResponse([embedVec]));

      const result = await provider.embed('retry test');
      expect(result).toEqual(embedVec);
      // version + probe + 429 + retry success = 4
      expect(mockFetch).toHaveBeenCalledTimes(4);
    });

    it('should retry on 500 server error', async () => {
      const probeVec = makeVector(1536);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([probeVec]));
      const provider = await APIEmbeddingProvider.create();

      const embedVec = makeVector(1536, 0.5);
      mockFetch
        .mockResolvedValueOnce({
          ok: false,
          status: 500,
          headers: mockHeaders(),
          text: () => Promise.resolve('server error'),
        })
        .mockResolvedValueOnce(mockEmbeddingResponse([embedVec]));

      const result = await provider.embed('server error test');
      expect(result).toEqual(embedVec);
    });

    it('should retry transport failures such as stale keep-alive sockets', async () => {
      const probeVec = makeVector(1536);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([probeVec]));
      const provider = await APIEmbeddingProvider.create();

      const embedVec = makeVector(1536, 0.7);
      mockFetch
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockResolvedValueOnce(mockEmbeddingResponse([embedVec]));

      await expect(provider.embed('transport retry')).resolves.toEqual(embedVec);
      // version probe + dimension probe + transport failure + fresh-connection retry
      expect(mockFetch).toHaveBeenCalledTimes(4);
    });

    it('does not retry transport failures when retry is disabled', async () => {
      const probeVec = makeVector(1536);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([probeVec]));
      const provider = await APIEmbeddingProvider.create();

      mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'));

      await expect(provider.embed('transport no retry', { retry: false }))
        .rejects.toThrow('fetch failed');
      // version probe + dimension probe + embedding failure
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('should throw on 401 unauthorized (no retry)', async () => {
      const probeVec = makeVector(1536);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([probeVec]));
      const provider = await APIEmbeddingProvider.create();

      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 401,
        headers: mockHeaders(),
        text: () => Promise.resolve('unauthorized'),
      });

      await expect(provider.embed('auth fail')).rejects.toThrow('401');
    });

    it('applies the request timeout while reading a response body', async () => {
      const probeVec = makeVector(1536);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([probeVec]));
      const provider = await APIEmbeddingProvider.create();

      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: mockHeaders(),
        json: () => new Promise(() => {}),
      });

      await expect(provider.embed('body timeout', { timeoutMs: 100, retry: false }))
        .rejects.toThrow(/Embedding API timeout after 100ms/);
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('aborts response parsing when the caller signal is cancelled', async () => {
      const probeVec = makeVector(1536);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([probeVec]));
      const provider = await APIEmbeddingProvider.create();
      const controller = new AbortController();

      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: mockHeaders(),
        json: () => new Promise(() => {}),
      });

      const pending = provider.embed('caller abort', {
        timeoutMs: 500,
        retry: false,
        signal: controller.signal,
      });
      controller.abort();

      await expect(pending).rejects.toThrow(/Embedding API timeout after 500ms/);
    });

    it('should detect dimension mismatch', async () => {
      const probeVec = makeVector(1536);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([probeVec]));
      const provider = await APIEmbeddingProvider.create();

      // Return wrong dimensions
      const wrongVec = makeVector(768);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([wrongVec]));

      await expect(provider.embed('dim mismatch')).rejects.toThrow('dimension mismatch');
    });
  });

  describe('usage tracking', () => {
    it('should track API call stats', async () => {
      const probeVec = makeVector(1536);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([probeVec]));
      const provider = await APIEmbeddingProvider.create();

      const embedVec = makeVector(1536, 0.5);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([embedVec]));
      await provider.embed('stats test');

      const stats = provider.getStats();
      expect(stats.totalApiCalls).toBe(1);
      expect(stats.totalTokens).toBe(10);
      expect(stats.cacheSize).toBeGreaterThan(0);
    });
  });

  describe('Qwen model compatibility', () => {
    it('should work with Qwen text-embedding-v3 (1024d)', async () => {
      process.env.MEMORIX_EMBEDDING_MODEL = 'text-embedding-v3';
      process.env.MEMORIX_EMBEDDING_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';

      const vec1024 = makeVector(1024);
      mockFetch.mockResolvedValueOnce(mockEmbeddingResponse([vec1024], 'text-embedding-v3'));

      const provider = await APIEmbeddingProvider.create();

      expect(provider.dimensions).toBe(1024);
      expect(provider.name).toBe('api-text-embedding-v3');
    });
  });
});
