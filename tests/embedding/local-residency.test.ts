import { expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { TransformersProvider } from '../../src/embedding/transformers-provider.js';
import { getEmbeddingProvider, resetProvider } from '../../src/embedding/provider.js';

const fixture = vi.hoisted(() => ({
  dispose: vi.fn(), disposeModel: vi.fn(), batch: vi.fn(), load: vi.fn(),
  free: vi.fn(() => 4 * 1024 ** 3),
}));

vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(), freemem: fixture.free,
}));

vi.mock('@huggingface/transformers', () => ({
  pipeline: async (_name: string, _path: string, options: unknown) => {
    fixture.load(options);
    return Object.assign(async (texts: string[]) => {
      fixture.batch(texts.length);
      const data = new Float32Array(texts.length * 384);
      texts.forEach((text, i) => { data[i * 384] = Number(text); });
      return { data, dispose() { data.fill(0); fixture.dispose(); } };
    }, { dispose: fixture.disposeModel });
  },
}));

it('resolves the configured installed schema without cold inference or network probes', async () => {
  vi.stubEnv('MEMORIX_EMBEDDING', 'transformers');
  resetProvider();
  try {
    let installed = false;
    try { createRequire(import.meta.url).resolve('@huggingface/transformers'); installed = true; }
    catch { /* lean install */ }
    const cold = await getEmbeddingProvider({ allowNetworkProbe: false });
    if (installed) expect(cold).toMatchObject({ name: 'transformers-minilm', dimensions: 384 });
    else expect(cold).toBeNull();
    expect(fixture.load).not.toHaveBeenCalled();
  } finally {
    resetProvider();
    vi.unstubAllEnvs();
  }
});

it('bounds batches, copies tensor data, coalesces cold followers and recovers after an invalid vector', async () => {
  const provider = await TransformersProvider.create();
  const texts = Array.from({ length: 300 }, (_, i) => String(i + 1));
  const [rows, follower] = await Promise.all([provider.embedBatch(texts), provider.embed('2')]);
  expect(fixture.batch.mock.calls.flat()).toEqual([128, 128, 44]);
  expect(fixture.dispose).toHaveBeenCalledTimes(3);
  expect(rows.map(row => row[0])).toEqual(texts.map(Number));
  expect(follower[0]).toBe(2);
  follower[0] = 0;
  expect((await provider.embed('2'))[0]).toBe(2);
  await expect(provider.embed('invalid')).rejects.toThrow('Invalid MiniLM');
  expect(fixture.dispose).toHaveBeenCalledTimes(4);
  expect(await provider.releaseIdle()).toBe(true);
  expect(fixture.disposeModel).toHaveBeenCalledTimes(2);
  expect((await provider.embed('301'))[0]).toBe(301);
  expect(fixture.load).toHaveBeenCalledTimes(3);
});

it('retires the arena once per burst, keeps exact cached vectors and wakes lean', async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  try {
    const model = await TransformersProvider.create();
    const batch = (start: number) => model.embedBatch(Array.from({ length: 32 }, (_, i) => String(i + start)));
    await batch(0);
    await vi.advanceTimersByTimeAsync(1500);
    await batch(32);
    await vi.advanceTimersByTimeAsync(1500);
    expect(fixture.disposeModel).toHaveBeenCalledTimes(1);
    await model.embed('100');
    await vi.advanceTimersByTimeAsync(501);
    expect(fixture.disposeModel).toHaveBeenCalledTimes(2);
    expect((await model.embed('31'))[0]).toBe(31);
    expect(fixture.load).toHaveBeenCalledTimes(2);
    await model.embed('101');
    fixture.free.mockReturnValueOnce(128 * 1024 ** 2);
    await batch(128);
    expect(fixture.load.mock.calls.map(args => args[0].session_options.enableCpuMemArena)).toEqual([false, true, false]);
    const threads = process.platform === 'win32' ? 1 : undefined;
    expect(fixture.load.mock.calls.map(args => args[0].session_options.intraOpNumThreads)).toEqual([threads, undefined, threads]);
    await model.releaseIdle();
  } finally {
    vi.useRealTimers();
  }
});
