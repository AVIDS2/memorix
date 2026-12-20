import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Observation } from '../../src/types.js';

const state = vi.hoisted(() => ({
  provider: null as null | {
    name: string;
    dimensions: number;
    embed: (text: string) => Promise<number[]>;
  },
  semanticHits: vi.fn(async () => []),
  getResolvedConfig: vi.fn(() => ({
    retrieval: { cjk: 'hybrid', ascii: 'hybrid' },
  })),
}));

vi.mock('../../src/embedding/provider.js', () => ({
  getEmbeddingProvider: vi.fn(async () => state.provider),
  isEmbeddingExplicitlyDisabled: vi.fn(() => state.provider === null),
  resetProvider: vi.fn(),
}));

vi.mock('../../src/config/resolved-config.js', () => ({
  getResolvedConfig: state.getResolvedConfig,
}));

vi.mock('../../src/search/semantic-index.js', () => ({
  createSemanticIndexProfile: vi.fn(() => ({ key: 'config-resolve-provider:2', provider: 'config-resolve-provider', dimensions: 2 })),
  searchSemanticVectors: state.semanticHits,
  upsertSemanticVectors: vi.fn(async () => undefined),
}));

import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import {
  getObservationStore,
  initObservationStore,
  resetObservationStore,
} from '../../src/store/obs-store.js';
import { initObservations, resetObservationRuntime } from '../../src/memory/observations.js';
import { resetDb, searchObservations } from '../../src/store/orama-store.js';

function observation(): Observation {
  return {
    id: 1,
    entityName: 'config-resolve-project',
    type: 'problem-solution',
    title: 'Maintenance search recovery',
    narrative: 'Lexical search must not resolve retrieval config when embeddings are off.',
    facts: ['config=resolution'],
    filesModified: [],
    concepts: ['maintenance', 'recovery'],
    tokens: 20,
    createdAt: '2026-12-20T00:00:00.000Z',
    projectId: 'config-resolve-project',
    status: 'active',
  };
}

describe('search retrieval config resolution', () => {
  let dataDir = '';
  const previousThreshold = process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-config-resolve-'));
    process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD = '1';
    state.provider = null;
    state.semanticHits.mockResolvedValue([]);
    state.getResolvedConfig.mockClear();
    await initObservationStore(dataDir);
    await getObservationStore().insert(observation());
    await initObservations(dataDir);
    await resetDb();
  });

  afterEach(async () => {
    resetObservationRuntime();
    resetObservationStore();
    closeAllDatabases();
    await resetDb();
    state.semanticHits.mockReset();
    if (previousThreshold === undefined) delete process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD;
    else process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD = previousThreshold;
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    dataDir = '';
  });

  it('skips retrieval config resolution for lexical search when embeddings are off', async () => {
    const entries = await searchObservations({
      query: 'maintenance recovery',
      projectId: 'config-resolve-project',
      limit: 5,
    });

    expect(entries[0]?.title).toBe('Maintenance search recovery');
    expect(state.getResolvedConfig).not.toHaveBeenCalled();
  });

  it('still resolves retrieval config when a query vector is available', async () => {
    state.provider = {
      name: 'config-resolve-provider',
      dimensions: 2,
      embed: vi.fn(async () => [1, 0]),
    };

    const entries = await searchObservations({
      query: 'maintenance recovery',
      projectId: 'config-resolve-project',
      limit: 5,
    });

    expect(entries[0]?.title).toBe('Maintenance search recovery');
    expect(state.getResolvedConfig).toHaveBeenCalledTimes(1);
  });
});
