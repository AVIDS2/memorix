import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Observation } from '../../src/types.js';

const state = vi.hoisted(() => ({
  semanticHits: vi.fn(),
  provider: {
    name: 'small-corpus-provider',
    dimensions: 2,
    embed: vi.fn(async () => [1, 0]),
  },
}));

vi.mock('../../src/embedding/provider.js', () => ({
  getEmbeddingProvider: vi.fn(async () => state.provider),
  isEmbeddingExplicitlyDisabled: vi.fn(() => false),
  resetProvider: vi.fn(),
}));

vi.mock('../../src/search/semantic-index.js', () => ({
  createSemanticIndexProfile: vi.fn(() => ({ key: 'small-corpus-provider:2', provider: 'small-corpus-provider', dimensions: 2 })),
  searchSemanticVectors: state.semanticHits,
  semanticVectorKey: (projectId: string, id: number) => `${projectId}:${id}`,
  upsertSemanticVectors: vi.fn(async () => undefined),
}));

import { formatIndexTable } from '../../src/compact/index-format.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import {
  getObservationStore,
  initObservationStore,
  resetObservationStore,
} from '../../src/store/obs-store.js';
import { initObservations, resetObservationRuntime } from '../../src/memory/observations.js';
import { resetDb, searchObservations, searchObservationsDetailed } from '../../src/store/orama-store.js';

function observation(): Observation {
  return {
    id: 7,
    entityName: 'small-project',
    type: 'problem-solution',
    title: 'Maintenance search recovery',
    narrative: 'A project under the Orama hydration threshold still keeps its lexical row.',
    facts: ['fallback=lexical'],
    filesModified: [],
    concepts: ['maintenance', 'recovery'],
    tokens: 20,
    createdAt: '2026-11-26T00:00:00.000Z',
    projectId: 'small-project',
    status: 'active',
  };
}

describe('small corpus Lance fallback', () => {
  let dataDir = '';
  const previousThreshold = process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-small-corpus-'));
    delete process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD;
    await initObservationStore(dataDir);
    await getObservationStore().insert(observation());
    await initObservations(dataDir);
    await resetDb();
    state.semanticHits.mockResolvedValue([]);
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

  it.each(['hybrid', 'vector'])('counts each project and observation only once in %s', async (strategy) => {
    const store = getObservationStore();
    const projectId = observation().projectId;
    await store.insert({ ...observation(), id: 8, title: 'Other record' });
    await store.insert({ ...observation(), id: 9, title: 'Later neighbor' });
    await store.insert({ ...observation(), id: 10, status: 'archived' });
    const foreign = { observationId: 7, projectId: 'elsewhere', distance: 0.01 };
    const archived = { observationId: 10, projectId, distance: 0.02 };
    const [first, second, third] = [7, 8, 9].map((observationId, i) => ({
      observationId, projectId, distance: 0.1 + i * 0.01,
    }));
    vi.stubEnv('MEMORIX_RETRIEVAL_ASCII', strategy);
    try {
      const search = async (duplicate: boolean) => {
        state.semanticHits.mockResolvedValue([foreign, archived, first, second, ...(duplicate ? [second] : []), third]);
        const result = await searchObservationsDetailed({ query: 'celestial nebula', projectId, limit: 5 });
        expect(result.diagnostics.mode).toBe(strategy);
        for (const entry of result.entries) {
          expect(entry.retrievalSources).toEqual(strategy === 'hybrid' ? ['vector'] : undefined);
        }
        return result.entries.map(({ id, score }) => ({ id, score }));
      };
      const original = await search(false);
      expect(original.map(entry => entry.id)).toEqual([7, 8, 9]);
      expect(await search(true)).toEqual(original);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['hybrid', 'vector'])('prefers the requested path to a case variant in %s', async (strategy) => {
    const store = getObservationStore();
    const projectId = observation().projectId;
    await store.insert({ ...observation(), id: 8, title: 'History A', narrative: 'archive/west 修改旧地址' });
    await store.insert({ ...observation(), id: 9, title: 'History B', narrative: 'Archive/West 修改新地址' });
    state.semanticHits.mockResolvedValue([8, 9].map((observationId, i) => ({
      observationId, projectId, distance: 0.1 + i * 0.01,
    })));
    vi.stubEnv('MEMORIX_RETRIEVAL_CJK', strategy);
    vi.stubEnv('MEMORIX_RETRIEVAL_ASCII', strategy);
    try {
      const result = await searchObservationsDetailed({ query: 'Archive/West 修改什么？', projectId, limit: 1 });
      expect(result.diagnostics.mode).toBe(strategy);
      expect(result.entries.map(entry => entry.id)).toEqual([9]);
      const full = await searchObservationsDetailed({ query: 'Archive/West 修改什么？', projectId, limit: 3 });
      expect(full.entries[0]?.id).toBe(9);
      expect(full.entries[0].score).toBeGreaterThanOrEqual(full.entries[1].score);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('cannot promote a private or expired exact identifier over a readable neighbor', async () => {
    const store = getObservationStore();
    const projectId = observation().projectId;
    await store.insert({ ...observation(), id: 8, title: 'archive/west settings' });
    await store.insert({
      ...observation(), id: 9, title: 'Archive/West private settings',
      visibility: 'personal', createdByAgentId: 'other',
    });
    await store.insert({
      ...observation(), id: 10, title: 'Archive/West expired settings', validUntil: '2020-01-01T00:00:00Z',
    });
    state.semanticHits.mockResolvedValue([8, 9, 10].map((observationId, i) => ({
      observationId, projectId, distance: 0.1 + i * 0.01,
    })));
    const result = await searchObservationsDetailed({
      query: 'Archive/West 的设置是什么？', projectId, reader: { projectId, agentId: 'me' }, limit: 3,
    });
    expect(result.entries.map(entry => entry.id)).toEqual([8]);
  });

  it('does not override the ordering of previously surfaced results', async () => {
    const projectId = observation().projectId;
    await getObservationStore().insert({ ...observation(), id: 8, title: 'archive/west settings' });
    await getObservationStore().insert({ ...observation(), id: 9, title: 'Archive/West settings' });
    state.semanticHits.mockResolvedValue([8, 9].map((observationId, i) => ({
      observationId, projectId, distance: 0.1 + i * 0.01,
    })));
    const result = await searchObservationsDetailed({
      query: 'Archive/West 的设置是什么？', projectId, limit: 1, surfacedIds: [9],
    });
    expect(result.entries.map(entry => entry.id)).toEqual([8]);
  });

  it('fuses an empty Lance hit list with FTS when the project is under 10000', async () => {
    const entries = await searchObservations({
      query: 'maintenance recovery',
      projectId: 'small-project',
      limit: 5,
    });

    expect(state.semanticHits).toHaveBeenCalled();
    expect(entries.map((entry) => entry.title)).toContain('Maintenance search recovery');
    expect(entries.find(entry => entry.id === 7)?.retrievalSources).toEqual(['fts']);
  });

  it('reports only the contributions actually scored for each persistent hybrid hit', async () => {
    const store = getObservationStore();
    const projectId = observation().projectId;
    await store.insert({ ...observation(), id: 8, title: 'Second maintenance record' });
    await store.insert({ ...observation(), id: 9, title: 'A paraphrase', narrative: 'Keep it healthy.', concepts: [] });
    await store.insert({ ...observation(), id: 10, status: 'archived' });
    state.semanticHits.mockResolvedValue([
      { projectId: 'elsewhere', observationId: 8, distance: 0.01 },
      ...[10, 9, 9, 7].map((observationId, index) => ({ projectId, observationId, distance: 0.1 + index * 0.01 })),
    ]);
    vi.stubEnv('MEMORIX_RETRIEVAL_ASCII', 'hybrid');
    try {
      const { entries, diagnostics } = await searchObservationsDetailed({ query: 'maintenance recovery', projectId, limit: 5 });
      expect(state.semanticHits).toHaveBeenCalledOnce();
      expect(diagnostics.mode).toBe('hybrid');
      expect(entries.map(e => e.id)).toEqual([7, 8, 9]);
      expect(entries.map(e => e.retrievalSources)).toEqual([['fts', 'vector'], ['fts'], ['vector']]);
      expect(entries[2].matchedFields).toEqual(['fuzzy']);
      for (const surface of ['cli', 'mcp'] as const) {
        const table = formatIndexTable(entries, 'maintenance recovery', false, surface);
        expect(table).toContain('via fts+vector');
        expect(table).toContain('fuzzy (via vector)');
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
