import { createHash } from 'node:crypto';
import { createReadStream, type ReadStream } from 'node:fs';
import { PassThrough } from 'node:stream';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  APIEmbeddingProvider,
  ensureDiskCacheLoaded,
  getApiEmbeddingCachePayloadBytesForTests,
  getApiEmbeddingDiskCacheLoadCountForTests,
  resetApiEmbeddingCacheForTests,
} from '../../src/embedding/api-provider.ts';

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, createReadStream: vi.fn(fs.createReadStream) };
});

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, open: vi.fn(fs.open) };
});

const config = { baseUrl: 'https://example.invalid/v1', model: 'fixture', requestedDimensions: 2 };
const hash = createHash('sha256').update('v2|https://example.invalid/v1|fixture|2\0search text').digest('hex').slice(0, 16);
const query = { preferCachedQuery: true };
const post = vi.fn(async () => Response.json({ data: [{ index: 0, embedding: [0, 1] }] }));
let dir: string;
let file: string;
let provider: APIEmbeddingProvider;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'memorix-query-cache-'));
  file = join(dir, '.embedding-api-cache.jsonl');
  vi.stubEnv('MEMORIX_DATA_DIR', dir);
  post.mockClear();
  vi.stubGlobal('fetch', async (url: string) => String(url).endsWith('/api/version')
    ? new Response(null, { status: 404 })
    : post());
  resetApiEmbeddingCacheForTests();
  provider = new (APIEmbeddingProvider as any)(config, 2);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetApiEmbeddingCacheForTests();
  await rm(dir, { recursive: true, force: true });
});

it('reuses the newest complete query row without a POST or a full restore', async () => {
  const rows = [
    'x'.repeat(256 * 1024),
    JSON.stringify({ h: hash, v: [0, 1] }),
    JSON.stringify({ h: hash, v: [1, 0] }),
    '{broken',
  ];
  await writeFile(file, rows.join('\n') + '\n');
  expect(await provider.embed(' search   text ', query)).toEqual([1, 0]);
  await rm(file);
  expect(await provider.embed('search text', query)).toEqual([1, 0]);
  expect(post).not.toHaveBeenCalled();
  expect(getApiEmbeddingDiskCacheLoadCountForTests()).toBe(0);
});

it('does not prefer a partially restored older row over a later checkpoint', async () => {
  const first = JSON.stringify({ h: hash, v: [0, 1] }) + '\n';
  const last = JSON.stringify({ h: hash, v: [1, 0] }) + '\n';
  await writeFile(file, first + last);
  const stream = new PassThrough();
  vi.mocked(createReadStream).mockReturnValueOnce(stream as unknown as ReadStream);
  const loading = ensureDiskCacheLoaded();
  try {
    stream.write(first);
    await vi.waitFor(() => expect(getApiEmbeddingCachePayloadBytesForTests()).toBeGreaterThan(0));
    expect(await provider.embed('search text', query)).toEqual([1, 0]);
    expect(post).not.toHaveBeenCalled();
  } finally {
    stream.end(last);
    await loading;
  }
});

it('ignores non-finite values even after background restoration', async () => {
  await writeFile(file, `{"h":"${hash}","v":[1e400,0]}\n`);
  await ensureDiskCacheLoaded();
  expect(await provider.embed('search text', query)).toEqual([0, 1]);
  expect(post).toHaveBeenCalledTimes(1);
});

it.each([
  ['absent', ''],
  ['older than the read window', JSON.stringify({ h: hash, v: [1, 0] }) + '\n' + 'x'.repeat(256 * 1024)],
  ['other key', JSON.stringify({ h: 'other', v: [1, 0] })],
  ['wrong dimensions', JSON.stringify({ h: hash, v: [1] })],
  ['invalid vector', JSON.stringify({ h: hash, v: [1, null] })],
])('falls back once for a cache miss (%s)', async (_, row) => {
  if (row) await writeFile(file, row + '\n');
  expect(await provider.embed('search text', query)).toEqual([0, 1]);
  expect(post).toHaveBeenCalledTimes(1);
});

it('leaves ordinary document requests on their existing path', async () => {
  await writeFile(file, JSON.stringify({ h: hash, v: [1, 0] }) + '\n');
  expect(await provider.embed('search text')).toEqual([0, 1]);
  expect(post).toHaveBeenCalledTimes(1);
});

it('falls back even if opening the file stalls', async () => {
  vi.mocked(open).mockImplementationOnce(() => new Promise<never>(() => {}));
  expect(await provider.embed('search text', query)).toEqual([0, 1]);
  expect(open).toHaveBeenCalled();
  expect(post).toHaveBeenCalledTimes(1);
}, 2000);

it('honors cancellation during the cold lookup without sending a request', async () => {
  const controller = new AbortController();
  const pending = provider.embed('search text', { ...query, signal: controller.signal });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(post).not.toHaveBeenCalled();
});
