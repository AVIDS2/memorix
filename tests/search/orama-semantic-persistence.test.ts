import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { refresh, isAvailable, getProvider } = vi.hoisted(() => ({
  refresh: vi.fn(),
  isAvailable: vi.fn(),
  getProvider: vi.fn(),
}));

vi.mock('../../src/embedding/provider.js', () => ({
  getEmbeddingProvider: getProvider,
  UnsupportedEmbeddingModalityError: class extends Error {},
}));
vi.mock('../../src/search/semantic-view.js', () => ({
  createSemanticDerivedView: () => ({ refresh }),
}));
vi.mock('../../src/search/semantic-index.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/search/semantic-index.js')>(),
  isSemanticIndexAvailable: isAvailable,
}));

import { queueSemanticVector, resetDb } from '../../src/store/orama-store.js';

const record = { observationId: 1, projectId: 'synthetic', status: 'active', vector: [1, 0, 0] };

describe('persistent semantic write confirmation', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.stubEnv('MEMORIX_SEMANTIC_INDEX', 'lancedb');
    isAvailable.mockResolvedValue(true);
    getProvider.mockResolvedValue({ name: 'fake', dimensions: 3 });
    refresh.mockResolvedValue(undefined);
    await resetDb();
  });

  afterEach(() => vi.unstubAllEnvs());

  it('propagates a persistent write failure only when confirmation is requested', async () => {
    refresh.mockRejectedValue(new Error('synthetic Lance failure'));
    await expect(queueSemanticVector('synthetic-dir', record, { requirePersistence: true }))
      .rejects.toThrow('synthetic Lance failure');
    await expect(queueSemanticVector('synthetic-dir', record)).resolves.toBeUndefined();
  });

  it('waits for the persistent write to finish', async () => {
    let finish!: () => void;
    refresh.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
    let settled = false;
    const write = queueSemanticVector('synthetic-dir', record, { requirePersistence: true })
      .then(() => { settled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    finish();
    await write;
    expect(settled).toBe(true);
  });

  it('does not require a persistent write when the semantic index is disabled or unavailable', async () => {
    vi.stubEnv('MEMORIX_SEMANTIC_INDEX', 'off');
    await expect(queueSemanticVector('synthetic-dir', record, { requirePersistence: true }))
      .resolves.toBeUndefined();
    expect(refresh).not.toHaveBeenCalled();

    vi.stubEnv('MEMORIX_SEMANTIC_INDEX', 'lancedb');
    isAvailable.mockResolvedValue(false);
    await expect(queueSemanticVector('synthetic-dir', record, { requirePersistence: true }))
      .resolves.toBeUndefined();
    expect(refresh).not.toHaveBeenCalled();
  });
});
