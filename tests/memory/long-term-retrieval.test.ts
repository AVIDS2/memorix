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
