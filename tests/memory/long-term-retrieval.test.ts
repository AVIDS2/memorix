import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createManualLongTermMemory, qualifyLongTermMemory, selectLongTermMemoriesForTask,
} from '../../src/memory/long-term.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';

let dataDir: string;
const projectId = 'local/consumer';
const task = 'diagnose responsiveness';
const onDiagnostics = vi.fn();
const select = (embeddingProvider: Parameters<typeof selectLongTermMemoriesForTask>[0]['embeddingProvider'], query = task) =>
  selectLongTermMemoriesForTask({ dataDir, projectId, task: query, embeddingProvider, onDiagnostics });

async function add(title: string, portable = true, applicability?: string) {
  const { memory } = await createManualLongTermMemory({
    dataDir, projectId: 'local/source', scope: 'user', kind: 'semantic', title,
    content: 'Use a bounded operation.', ...(portable ? { portability: 'portable' } : {}), applicability,
  });
  await qualifyLongTermMemory({ dataDir, id: memory.id, reason: 'fixture' });
  return memory.id;
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'durable-selection-'));
  onDiagnostics.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  closeAllDatabases();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('incremental durable embeddings', () => {
  it('keeps completed batches after a failure and resumes only missing documents', async () => {
    for (let i = 0; i < 12; i++) await add('latency ' + i);
    const cache = new Map<string, number[]>();
    const calls: string[][] = [];
    let fail = true;
    const provider = {
      async getCachedEmbeddings(texts: string[]) { return texts.map(t => cache.get(t) ?? null); },
      async embedBatch(texts: string[]) {
        calls.push(texts);
        if (fail && calls.length === 3) throw new Error('interrupted');
        const vectors = texts.map(() => [1, 0]);
        texts.forEach((t, i) => cache.set(t, vectors[i]));
        return vectors;
      },
    };
    const partial = await select(provider);
    expect(calls[0]).toEqual([task]);
    expect(partial.length).toBeGreaterThan(0);
    expect(onDiagnostics).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' }));
    const saved = new Set(cache.keys());
    fail = false;
    calls.length = 0;
    await select(provider);
    expect(calls.flat().some(t => saved.has(t))).toBe(false);
    expect(cache.size).toBe(13);
    calls.length = 0;
    await select(provider);
    expect(calls).toHaveLength(0);
    await select(provider, 'different request');
    expect(calls).toEqual([['different request']]);
  });

  it('cancels the last batch against one shared deadline and does not dispatch late work', async () => {
    for (let i = 0; i < 10; i++) await add('latency ' + i);
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    let dispatched!: () => void;
    const ready = new Promise<void>(resolve => { dispatched = resolve; });
    const result = select({
      async embedBatch(texts, options) {
        signals.push(options!.signal!);
        dispatched();
        await new Promise(resolve => setTimeout(resolve, 2_000));
        return texts.map(() => [1, 0]);
      },
    });
    await ready;
    await vi.advanceTimersByTimeAsync(1_800);
    expect(await result).toEqual([]);
    expect(signals[0]?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(signals).toHaveLength(1);
    expect(onDiagnostics).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'timeout' }));
  });

  it('scores a cached candidate outside the cold request window', async () => {
    const target = await add('latency');
    for (let i = 0; i < 50; i++) await add('filler ' + i);
    const items = await select({
      async getCachedEmbeddings(texts) {
        return texts.map(t => t === task || t.startsWith('latency') ? [1, 0] : null);
      },
      async embedBatch(texts) { return texts.map(() => [0, 1]); },
    });
    expect(items.map(item => item.memory.id)).toEqual([target]);
    expect(onDiagnostics).toHaveBeenLastCalledWith(expect.objectContaining({ cached: 1, generated: 48, deferred: 2 }));
  });
});

describe('durable retrieval diagnostics', () => {
  it('does not disclose whether inaccessible memories exist', async () => {
    await select(null);
    await add('private sentinel', false);
    await select(null);
    expect(onDiagnostics).toHaveBeenCalledTimes(2);
    expect(onDiagnostics.mock.calls[0][0]).toEqual(onDiagnostics.mock.calls[1][0]);
    expect(onDiagnostics.mock.calls[1][0]).toMatchObject({ status: 'empty', eligible: 0 });
  });

  it('distinguishes low similarity, unavailable provider and timeout without provider details', async () => {
    await add('latency measurement');
    await select({ async embedBatch(texts) { return texts.map(t => t === task ? [1, 0] : [0, 1]); } });
    expect(onDiagnostics).toHaveBeenLastCalledWith(expect.objectContaining({
      status: 'complete', eligible: 1, belowThreshold: 1, selected: 0,
    }));
    await select(null);
    expect(onDiagnostics).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'unavailable' }));
    await select({ async embedBatch() { throw new Error('Embedding API timeout: private sentinel'); } });
    expect(onDiagnostics).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'timeout' }));
    expect(JSON.stringify(onDiagnostics.mock.calls)).not.toMatch(/private sentinel|latency measurement|diagnose/);
  });
});
