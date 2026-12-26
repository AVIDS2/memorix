import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { callLLM } = vi.hoisted(() => ({ callLLM: vi.fn() }));

vi.mock('../../src/embedding/provider.js', () => ({
  getEmbeddingProvider: async () => null,
  isVectorSearchAvailable: async () => false,
  isEmbeddingExplicitlyDisabled: () => true,
  resetProvider: () => {},
}));

vi.mock('../../src/llm/provider.js', () => ({
  initLLM: () => null,
  isLLMEnabled: () => true,
  getLLMConfig: () => null,
  setLLMConfig: () => {},
  callLLM,
}));

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMemorixServer } from '../../src/server.js';
import { resetResolvedConfigCache } from '../../src/config/resolved-config.js';
import { resetTomlConfigCache } from '../../src/config/toml-loader.js';
import { getObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { resetDb } from '../../src/store/orama-store.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';

const original = {
  entityName: 'image-uploader',
  type: 'decision',
  title: 'Image uploader retries failed uploads',
  narrative: 'The image uploader retries failed uploads because the storage gateway drops connections under load.',
};
const related = {
  ...original,
  narrative: `${original.narrative} The retry queue is persisted on disk so a restart keeps pending uploads.`,
};

describe('memorix_store names the memory Formation matched', () => {
  const previousDataDir = process.env.MEMORIX_DATA_DIR;
  let root = '';
  let store: (args: Record<string, unknown>) => Promise<string>;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'memorix-match-receipt-'));
    const projectDir = path.join(root, 'project');
    await fs.mkdir(path.join(projectDir, '.git'), { recursive: true });
    await fs.writeFile(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'match-receipt-test', version: '1.0.0' }));
    process.env.MEMORIX_DATA_DIR = path.join(root, 'data');
    resetTomlConfigCache();
    resetResolvedConfigCache();
    resetObservationStore();
    await resetDb();

    const { server } = await createMemorixServer(projectDir, undefined, undefined, { toolProfile: 'micro' } as any);
    const handler = (server as any)._registeredTools.memorix_store.handler;
    store = async (args) => (await handler(args)).content.map((item: any) => item.text).join('\n');
  });

  afterEach(async () => {
    callLLM.mockReset();
    if (previousDataDir === undefined) delete process.env.MEMORIX_DATA_DIR;
    else process.env.MEMORIX_DATA_DIR = previousDataDir;
    resetTomlConfigCache();
    resetResolvedConfigCache();
    resetObservationStore();
    await resetDb();
    closeAllDatabases();
    await fs.rm(root, { recursive: true, force: true });
  });

  function decide(action: string) {
    callLLM.mockImplementation(async (prompt: string) => ({
      content: prompt.includes('Memory Consolidation Manager')
        ? JSON.stringify({ action, targetId: 1, reason: 'same retry policy' })
        : '{}',
    }));
  }

  it.each([['UPDATE', 'merge'], ['DELETE', 'evolve']])('reports the unkeyed target of %s', async (decision, action) => {
    decide(decision);
    await store(original);
    const text = await store(related);

    expect(text).toContain('Stored observation #2');
    expect(text).toContain(`Related memory: #1 (${action}: LLM: same retry policy). Stored separately`);
    expect(await getObservationStore().getById(1)).toMatchObject({ narrative: original.narrative, status: 'active' });
    expect(await getObservationStore().getById(2)).toMatchObject({ status: 'active' });
  });

  it('reports which memory already covers a discarded write', async () => {
    decide('NOOP');
    await store(original);
    const text = await store(related);

    expect(text).toContain('[SKIP] Formation DISCARD: Already covered by #1 (LLM: same retry policy)');
    expect(await getObservationStore().getById(2)).toBeUndefined();
  });

  it('keeps the existing receipt when a keyed target is updated', async () => {
    decide('UPDATE');
    await store({ ...original, topicKey: 'image/retry' });
    const text = await store(related);

    expect(text).toContain('Formation MERGE #1 (LLM: same retry policy)');
    expect(text).not.toContain('Related memory');
  });
});
