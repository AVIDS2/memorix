import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { acquireLock, releaseLock } from '../../src/store/file-lock.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as policyModule from '../../src/config/resources.js';
import {
  APIEmbeddingProvider,
  ensureDiskCacheLoaded,
  flushPendingApiEmbeddingCache,
  getApiEmbeddingCachePayloadBytesForTests,
  getApiEmbeddingDiskCacheLoadCountForTests,
  getApiEmbeddingJsonlLineCountCallsForTests,
  getApiEmbeddingMaxEntriesForDimensionsForTests,
  migrateJsonArrayCacheToJsonl,
  resetApiEmbeddingCacheForTests,
  saveDiskCacheNow,
  seedApiEmbeddingCacheForTests,
} from '../../src/embedding/api-provider.ts';

describe('embedding cache jsonl + shrink guard', () => {
  let dir: string;
  let previousDataDir: string | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'memorix-embed-cache-'));
    previousDataDir = process.env.MEMORIX_DATA_DIR;
    process.env.MEMORIX_DATA_DIR = dir;
    resetApiEmbeddingCacheForTests();
  });

  afterEach(async () => {
    resetApiEmbeddingCacheForTests();
    if (previousDataDir === undefined) delete process.env.MEMORIX_DATA_DIR;
    else process.env.MEMORIX_DATA_DIR = previousDataDir;
    await rm(dir, { recursive: true, force: true });
  });

  it.each([false, true])('uses one API request when disk cache misses (first fails: %s)', async firstFails => {
    const originalFetch = globalThis.fetch;
    let requests = 0;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const loading = ensureDiskCacheLoaded();
      globalThis.fetch = async url => {
        if (String(url).endsWith('/api/version')) return new Response(null, { status: 404 });
        const request = ++requests;
        await loading;
        if (firstFails && request === 1) return new Response('first request failed', { status: 400 });
        return Response.json({ data: [{ index: 0, embedding: [request, 0] }] });
      };
      const provider = new (APIEmbeddingProvider as any)({
        baseUrl: 'https://example.invalid/v1', model: 'fixture', requestedDimensions: 2,
      }, 2) as APIEmbeddingProvider;
      const result = provider.embed('uncached', { retry: false });
      if (firstFails) await expect(result).rejects.toThrow('first request failed');
      else await expect(result).resolves.toEqual([1, 0]);
      expect(requests).toBe(1);
      await loading;
    } finally {
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });

  it('checkpoints a completed batch for the next process without a debounce wait', async () => {
    const fetch = globalThis.fetch;
    try {
      globalThis.fetch = async url => String(url).endsWith('/api/version')
        ? new Response(null, { status: 404 })
        : Response.json({ data: [{ index: 0, embedding: [1, 0] }] });
      const provider = new (APIEmbeddingProvider as any)({
        baseUrl: 'https://example.invalid/v1', model: 'fixture', requestedDimensions: 2,
      }, 2) as APIEmbeddingProvider;
      await provider.embedBatch(['document'], { checkpoint: true });
      resetApiEmbeddingCacheForTests();
      expect(await provider.getCachedEmbeddings(['document', 'missing'])).toEqual([[1, 0], null]);

      // Make the checkpoint path unwritable, even as root, then recover.
      const file = join(dir, '.embedding-api-cache.jsonl');
      await rm(file);
      await mkdir(file);
      let failed = false;
      await provider.embedBatch(['missing'], { checkpoint: true, onCheckpointFailure: () => { failed = true; } });
      expect(failed).toBe(true);
      expect(await provider.getCachedEmbeddings(['missing'])).toEqual([null]);
      await rm(file, { recursive: true });
      await provider.embedBatch(['missing'], { checkpoint: true });
      resetApiEmbeddingCacheForTests();
      expect(await provider.getCachedEmbeddings(['missing'])).toEqual([[1, 0]]);
    } finally {
      globalThis.fetch = fetch;
    }
  });

  it('does not wait for the lock owner or write a checkpoint after cancellation', async () => {
    const lock = join(dir, '.embedding-api-cache.jsonl.lock');
    await acquireLock(lock);
    try {
      const controller = new AbortController();
      const pending = acquireLock(lock, controller.signal);
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      await expect(access(lock)).resolves.toBeUndefined();
    } finally {
      await releaseLock(lock);
    }
  });

  it('loads a jsonl cache without JSON.parse of the whole file', async () => {
    const jsonl = join(dir, '.embedding-api-cache.jsonl');
    const lines = [
      JSON.stringify({ h: 'aaa111aaa111aaaa', v: [0.1, 0.2, 0.3] }),
      JSON.stringify({ h: 'bbb222bbb222bbbb', v: [0.4, 0.5, 0.6] }),
    ];
    await writeFile(jsonl, `${lines.join('\n')}\n`);

    const count = await ensureDiskCacheLoaded();
    expect(count).toBe(2);
  });

  it('preserves checkpoints added by a different process after restoring a snapshot', async () => {
    const file = join(dir, '.embedding-api-cache.jsonl');
    const row = (h: string) => JSON.stringify({ h, v: [1, 0] }) + '\n';
    await writeFile(file, row('first'));
    await ensureDiskCacheLoaded();
    await writeFile(file, row('first') + row('second'));
    seedApiEmbeddingCacheForTests(new Map([['first', [1, 0]], ['third', [0, 1]]]));
    await saveDiskCacheNow();
    const hashes = (await readFile(file, 'utf8')).trim().split('\n').map(s => JSON.parse(s).h);
    expect(hashes.sort()).toEqual(['first', 'second', 'third']);
  });

  it('single-flights concurrent disk cache loads', async () => {
    const jsonl = join(dir, '.embedding-api-cache.jsonl');
    await writeFile(jsonl, `${JSON.stringify({ h: 'aaa111aaa111aaaa', v: [0.1, 0.2] })}\n`);

    const [first, second] = await Promise.all([ensureDiskCacheLoaded(), ensureDiskCacheLoaded()]);

    expect(first).toBe(1);
    expect(second).toBe(1);
    expect(getApiEmbeddingDiskCacheLoadCountForTests()).toBe(1);
  });

  it.each([false, true])('flushes pending embeddings without keeping the timer alive (write blocked: %s)', async blocked => {
    const fetch = globalThis.fetch;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      globalThis.fetch = async url => String(url).endsWith('/api/version')
        ? new Response(null, { status: 404 })
        : Response.json({ data: [{ index: 0, embedding: [1, 0] }] });
      const provider = new (APIEmbeddingProvider as any)({
        baseUrl: 'https://example.invalid/v1', model: 'fixture', requestedDimensions: 2,
      }, 2) as APIEmbeddingProvider;
      const file = join(dir, '.embedding-api-cache.jsonl');
      await writeFile(file, JSON.stringify({ h: 'other', v: [0, 1] }) + '\n');
      // A directory at the temporary file path blocks the write even as root.
      if (blocked) await mkdir(file + '.tmp');
      expect(await provider.embed('document')).toEqual([1, 0]);
      expect(vi.getTimerCount()).toBe(1);
      await flushPendingApiEmbeddingCache();
      expect(vi.getTimerCount()).toBe(0);
      expect(await readFile(file, 'utf8')).toContain('"other"');
      resetApiEmbeddingCacheForTests();
      expect(await provider.getCachedEmbeddings(['document'])).toEqual([blocked ? null : [1, 0]]);
    } finally {
      globalThis.fetch = fetch;
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('does not load or write the cache when there is no pending save', async () => {
    const file = join(dir, '.embedding-api-cache.jsonl');
    const existing = JSON.stringify({ h: 'other', v: [0, 1] }) + '\n';
    await writeFile(file, existing);
    await flushPendingApiEmbeddingCache();
    expect(getApiEmbeddingDiskCacheLoadCountForTests()).toBe(0);
    expect(await readFile(file, 'utf8')).toBe(existing);
  });

  it('refuses to overwrite a larger on-disk cache with a smaller in-memory map', async () => {
    const jsonl = join(dir, '.embedding-api-cache.jsonl');
    const lines = Array.from({ length: 8 }, (_, i) =>
      JSON.stringify({ h: `hash${i.toString().padStart(12, '0')}`, v: [i, i + 0.5] }),
    );
    await writeFile(jsonl, `${lines.join('\n')}\n`);
    const before = await stat(jsonl);

    seedApiEmbeddingCacheForTests(new Map([['only-one', [1, 2, 3]]]));
    await saveDiskCacheNow();

    const after = await stat(jsonl);
    expect(after.size).toBe(before.size);
    const text = await readFile(jsonl, 'utf8');
    expect(text.trim().split('\n')).toHaveLength(8);
  });

  it('narrows tuple and object jsonl rows without treating arrays as {h,v}', async () => {
    const jsonl = join(dir, '.embedding-api-cache.jsonl');
    await writeFile(
      jsonl,
      `${JSON.stringify(['tuplehash0000001', [1, 2, 3]])}\n${JSON.stringify({ h: 'objecthash0000001', v: [4, 5, 6] })}\n`,
    );

    const count = await ensureDiskCacheLoaded();
    expect(count).toBe(2);
  });

  it('does not rescan jsonl on save after a sidecar count exists', async () => {
    const jsonl = join(dir, '.embedding-api-cache.jsonl');
    await writeFile(jsonl, `${JSON.stringify({ h: 'aaa111aaa111aaaa', v: [0.1, 0.2] })}\n`);
    await ensureDiskCacheLoaded();
    const scansAfterLoad = getApiEmbeddingJsonlLineCountCallsForTests();

    seedApiEmbeddingCacheForTests(new Map([
      ['aaa111aaa111aaaa', [0.1, 0.2]],
      ['bbb222bbb222bbbb', [0.3, 0.4]],
    ]));
    await saveDiskCacheNow();
    await saveDiskCacheNow();

    expect(getApiEmbeddingJsonlLineCountCallsForTests()).toBe(scansAfterLoad);
    const text = await readFile(jsonl, 'utf8');
    expect(text.trim().split('\n')).toHaveLength(2);
  });

  it('migrates a JSON array through a temp file and atomic rename', async () => {
    const jsonPath = join(dir, '.embedding-api-cache.json');
    const jsonlPath = join(dir, '.embedding-api-cache.jsonl');
    const entries: [string, number[]][] = [
      ['mig111mig111mig1', [0.2, 0.3, 0.4]],
      ['mig222mig222mig2', [0.5, 0.6, 0.7]],
    ];
    await writeFile(jsonPath, JSON.stringify(entries));

    const count = await migrateJsonArrayCacheToJsonl(jsonPath, jsonlPath);
    expect(count).toBe(2);
    await expect(access(`${jsonlPath}.tmp`)).rejects.toThrow();
    const lines = (await readFile(jsonlPath, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toEqual({ h: 'mig111mig111mig1', v: [0.2, 0.3, 0.4] });
  });

  it('removes the migration temp file when the JSON array is invalid', async () => {
    const jsonPath = join(dir, '.embedding-api-cache.json');
    const jsonlPath = join(dir, '.embedding-api-cache.jsonl');
    await writeFile(jsonPath, '{"not":"an-array"}');

    await expect(migrateJsonArrayCacheToJsonl(jsonPath, jsonlPath)).rejects.toThrow(
      'embedding cache is not a JSON array',
    );
    await expect(access(`${jsonlPath}.tmp`)).rejects.toThrow();
    await expect(access(jsonlPath)).rejects.toThrow();
  });

  it('recovers cold vectors offline without truncating the old snapshot or crossing namespaces', async () => {
    const budget = process.env.MEMORIX_EMBEDDING_CACHE_MAX_BYTES;
    const originalFetch = globalThis.fetch;
    const file = join(dir, '.embedding-api-cache.jsonl');
    const inputs = ['车间配置', 'personal', 'project'];
    const expected = [[1,0],[0,1],[0.2,0.8]];
    const lines = inputs.map((text,i) => JSON.stringify({
      h: createHash('sha256').update('v2|https://example.invalid/v1|fixture|2\u0000' + text).digest('hex').slice(0,16),
      v: expected[i],
    }));
    const body = lines.join('\r\n');
    try {
      process.env.MEMORIX_EMBEDDING_CACHE_MAX_BYTES = '16';
      globalThis.fetch = vi.fn(async () => { throw new Error('unexpected network'); });
      const provider = new (APIEmbeddingProvider as any)({
        baseUrl:'https://example.invalid/v1', model:'fixture', requestedDimensions:2,
      }, 2) as APIEmbeddingProvider;
      await writeFile(file, body);
      expect(await provider.getCachedEmbeddings(inputs)).toEqual(expected);
      expect(await provider.embedBatch(inputs)).toEqual(expected);
      expect(await provider.embed(inputs[0])).toEqual(expected[0]);
      expect(globalThis.fetch).not.toHaveBeenCalled();
      expect(getApiEmbeddingCachePayloadBytesForTests()).toBeLessThanOrEqual(16);
      expect(await readFile(file,'utf8')).toBe(body);
      // Offsets cannot turn a replaced file into another document's vector.
      await writeFile(file, [...lines].reverse().join('\r\n'));
      expect(await provider.getCachedEmbeddings([inputs[0]])).toEqual([null]);
    } finally {
      globalThis.fetch = originalFetch;
      if (budget === undefined) delete process.env.MEMORIX_EMBEDDING_CACHE_MAX_BYTES;
      else process.env.MEMORIX_EMBEDDING_CACHE_MAX_BYTES = budget;
    }
  });

  it.each([16, 48])('keeps checkpoints readable after eviction and restart (budget %i)', async budgetBytes => {
    const fetch = globalThis.fetch;
    const budget = process.env.MEMORIX_EMBEDDING_CACHE_MAX_BYTES;
    try {
      process.env.MEMORIX_EMBEDDING_CACHE_MAX_BYTES = String(budgetBytes);
      globalThis.fetch = async url => String(url).endsWith('/api/version')
        ? new Response(null, { status: 404 })
        : Response.json({ data: [{ index: 0, embedding: [1, 0] }] });
      const provider = new (APIEmbeddingProvider as any)({
        baseUrl: 'https://example.invalid/v1', model: 'fixture', requestedDimensions: 2,
      }, 2) as APIEmbeddingProvider;
      await provider.embedBatch(['first'], { checkpoint: true });
      await provider.embedBatch(['second'], { checkpoint: true });
      await provider.embed('third');
      if (budgetBytes === 48) await provider.embed('fourth');
      await flushPendingApiEmbeddingCache();
      resetApiEmbeddingCacheForTests();
      globalThis.fetch = vi.fn(async () => { throw new Error('unexpected network'); });
      expect(await provider.embedBatch(['first', 'second', 'third'])).toEqual([[1, 0], [1, 0], [1, 0]]);
      if (budgetBytes === 48) expect(await provider.embed('fourth')).toEqual([1, 0]);
      expect(globalThis.fetch).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = fetch;
      if (budget === undefined) delete process.env.MEMORIX_EMBEDDING_CACHE_MAX_BYTES;
      else process.env.MEMORIX_EMBEDDING_CACHE_MAX_BYTES = budget;
    }
  });

  it('rejects oversize additions without losing the previous snapshot or returning a partial embedding', async () => {
    const file = join(dir, '.embedding-api-cache.jsonl');
    const old = JSON.stringify({h:'previous',v:[0,1]})+'\n';
    await writeFile(file,old);
    const original = policyModule.resourcePolicy();
    const policy = vi.spyOn(policyModule,'resourcePolicy').mockReturnValue({...original,vectorDiskBytes:old.length});
    const fetch = globalThis.fetch;
    try {
      globalThis.fetch = async url => String(url).endsWith('/api/version')
        ? new Response(null,{status:404})
        : Response.json({data:[{index:0,embedding:[1,0]}]});
      const provider = new (APIEmbeddingProvider as any)({
        baseUrl:'https://example.invalid/v1',model:'fixture',requestedDimensions:2,
      },2) as APIEmbeddingProvider;
      const rejected = vi.fn();
      expect(await provider.embedBatch(['new'],{checkpoint:true,onCheckpointFailure:rejected})).toEqual([[1,0]]);
      expect(rejected).toHaveBeenCalledOnce();
      await provider.embed('another');
      await flushPendingApiEmbeddingCache();
      expect(await readFile(file,'utf8')).toBe(old);
      await expect(access(file+'.tmp')).rejects.toThrow();
    } finally {
      policy.mockRestore();
      globalThis.fetch=fetch;
    }
  });

  it('deduplicates repeated hashes in one checkpoint without changing the batch result', async () => {
    const fetch = globalThis.fetch;
    try {
      globalThis.fetch = async url => String(url).endsWith('/api/version')
        ? new Response(null,{status:404})
        : Response.json({data:[{index:0,embedding:[1,0]},{index:1,embedding:[1,0]}]});
      const provider = new (APIEmbeddingProvider as any)({
        baseUrl:'https://example.invalid/v1',model:'fixture',requestedDimensions:2,
      },2) as APIEmbeddingProvider;
      expect(await provider.embedBatch(['same','same'],{checkpoint:true})).toEqual([[1,0],[1,0]]);
      const body = await readFile(join(dir,'.embedding-api-cache.jsonl'),'utf8');
      expect(body.trim().split('\n')).toHaveLength(1);
    } finally { globalThis.fetch=fetch; }
  });

  it('caps retained vectors by payload bytes, not a 200k entry ceiling', async () => {
    const previousBudget = process.env.MEMORIX_EMBEDDING_CACHE_MAX_BYTES;
    process.env.MEMORIX_EMBEDDING_CACHE_MAX_BYTES = String(3 * 4096 * 8);
    try {
      expect(getApiEmbeddingMaxEntriesForDimensionsForTests(4096)).toBe(3);

      const jsonl = join(dir, '.embedding-api-cache.jsonl');
      const lines = Array.from({ length: 12 }, (_, i) =>
        JSON.stringify({
          h: `dim4k${i.toString().padStart(11, '0')}`,
          v: Array.from({ length: 4096 }, () => i + 0.25),
        }),
      );
      await writeFile(jsonl, `${lines.join('\n')}\n`);

      const loaded = await ensureDiskCacheLoaded();
      expect(loaded).toBeLessThanOrEqual(3);
      expect(getApiEmbeddingCachePayloadBytesForTests()).toBeLessThanOrEqual(3 * 4096 * 8);
    } finally {
      if (previousBudget === undefined) delete process.env.MEMORIX_EMBEDDING_CACHE_MAX_BYTES;
      else process.env.MEMORIX_EMBEDDING_CACHE_MAX_BYTES = previousBudget;
    }
  });
});
