import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Observation } from '../../src/types.js';

const state = vi.hoisted(() => ({
  semanticHits: vi.fn(),
  vectorKeys: new Set<string>(),
  vectorUpserts: vi.fn(async (_dataDir: string, _profile: unknown, records: Array<{ projectId: string; observationId: number }>) => {
    for (const record of records) state.vectorKeys.add(`${record.projectId}:${record.observationId}`);
  }),
  provider: {
    name: 'recovery-test-provider',
    dimensions: 2,
    local: false,
    embed: vi.fn(async () => [1, 0]),
    embedBatch: vi.fn(async (texts: string[]) => texts.map(() => [0, 1])),
  },
}));

vi.mock('../../src/embedding/provider.js', () => ({
  getEmbeddingProvider: vi.fn(async () => state.provider),
  isEmbeddingExplicitlyDisabled: vi.fn(() => false),
  resetProvider: vi.fn(),
}));

vi.mock('../../src/search/semantic-index.js', () => ({
  createSemanticIndexProfile: vi.fn(() => ({ key: 'recovery-test-provider:2', provider: 'recovery-test-provider', dimensions: 2 })),
  semanticVectorKey: (project: string, id: number) => project + ':' + id,
  findSemanticVectorKeys: vi.fn(async (_dataDir: string, _profile: unknown, candidates: Array<{ projectId: string; observationId: number }>) =>
    new Set(candidates.map((candidate) => `${candidate.projectId}:${candidate.observationId}`).filter((key) => state.vectorKeys.has(key)))),
  searchSemanticVectors: state.semanticHits,
  upsertSemanticVectors: state.vectorUpserts,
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
    entityName: 'recovery-project',
    type: 'problem-solution',
    title: 'Maintenance search recovery',
    narrative: 'Lexical memory must remain available when a derived semantic index is stale.',
    facts: ['fallback=lexical'],
    filesModified: [],
    concepts: ['maintenance', 'recovery'],
    tokens: 20,
    createdAt: '2026-10-11T00:00:00.000Z',
    projectId: 'recovery-project',
    status: 'active',
  };
}

describe('persistent semantic search recovery', () => {
  let dataDir = '';
  const previousThreshold = process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-semantic-recovery-'));
    process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD = '1';
    state.vectorKeys.clear();
    state.provider.local = false;
    state.provider.embedBatch.mockClear();
    state.vectorUpserts.mockClear();
    await initObservationStore(dataDir);
    await getObservationStore().insert(observation());
    await initObservations(dataDir);
    await resetDb();
    state.semanticHits.mockResolvedValue([
      { observationId: 999, projectId: 'recovery-project', distance: 0.01 },
    ]);
  });

  afterEach(async () => {
    resetObservationRuntime();
    resetObservationStore();
    closeAllDatabases();
    await resetDb();
    state.semanticHits.mockReset();
    state.vectorKeys.clear();
    state.provider.local = false;
    state.provider.embedBatch.mockClear();
    state.vectorUpserts.mockClear();
    if (previousThreshold === undefined) delete process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD;
    else process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD = previousThreshold;
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    dataDir = '';
  });

  it('retries the durable lexical path after an empty stale semantic result', async () => {
    const store = getObservationStore();
    const searchLexical = store.searchLexical!.bind(store);
    let calls = 0;
    store.searchLexical = async (options) => {
      calls++;
      return calls === 1 ? [] : searchLexical(options);
    };

    const entries = await searchObservations({
      query: 'maintenance recovery',
      projectId: 'recovery-project',
      limit: 5,
    });

    expect(entries[0]?.title).toBe('Maintenance search recovery');
    expect(calls).toBe(2);
  });

  it('persists a bounded local candidate vector on cold search, reuses it warm, and filters it after a scope change', async () => {
    const store = getObservationStore();
    state.provider.local = true;
    state.semanticHits.mockImplementation(async ({ projectId }: { projectId?: string | string[] }) => {
      const allowed = projectId ? (Array.isArray(projectId) ? projectId : [projectId]) : null;
      return [...state.vectorKeys]
        .map((key) => {
          const separator = key.lastIndexOf(':');
          return { projectId: key.slice(0, separator), observationId: Number(key.slice(separator + 1)), distance: 0.01 };
        })
        .filter((hit) => !allowed || allowed.includes(hit.projectId));
    });
    const options = {
      query: 'maintenance search recovery notes',
      projectId: 'recovery-project',
      reader: { projectId: 'recovery-project', agentId: 'reader' },
      quality: 'balanced' as const,
      limit: 5,
      trackAccess: false,
    };

    const cold = await searchObservations(options);
    expect(cold.map((entry) => entry.id)).toContain(1);
    expect(state.provider.embedBatch).toHaveBeenCalledTimes(1);
    expect(state.vectorKeys.has('recovery-project:1')).toBe(true);
    expect(state.vectorUpserts).toHaveBeenCalledTimes(1);

    const warm = await searchObservations(options);
    expect(warm.map((entry) => entry.id)).toContain(1);
    expect(state.provider.embedBatch).toHaveBeenCalledTimes(1);

    await store.update({ ...observation(), visibility: 'personal', createdByAgentId: 'owner' });
    const afterScopeChange = await searchObservations(options);
    expect(afterScopeChange.map((entry) => entry.id)).not.toContain(1);
    expect(state.provider.embedBatch).toHaveBeenCalledTimes(1);
  });

  it('does not recover candidate vectors during automatic recall', async () => {
    state.provider.local = true;
    await searchObservations({
      query: 'maintenance search recovery notes',
      projectId: 'recovery-project',
      automaticRecall: true,
      quality: 'balanced',
      limit: 5,
      trackAccess: false,
    });
    expect(state.provider.embedBatch).not.toHaveBeenCalled();
    expect(state.vectorUpserts).not.toHaveBeenCalled();
  });

  it.each([
    ['为什么测试总是卡住', 2],
    ['为什么 测试 总是卡住', 3],
  ] as const)('distinguishes incidental CJK overlap from a standalone term in %s', async (query, expectedSecond) => {
    const seed = observation();
    const store = getObservationStore();
    await store.insert({ ...seed, id: 2, title: '进程死锁排查' });
    await store.insert({ ...seed, id: 3, title: '测试账号清单' });
    state.semanticHits.mockResolvedValue([
      { observationId: 1, projectId: seed.projectId, distance: 0.01 },
      { observationId: 2, projectId: seed.projectId, distance: 0.02 },
    ]);
    vi.stubEnv('MEMORIX_RETRIEVAL_CJK', 'vector');
    try {
      const options = { query, projectId: seed.projectId, quality: 'balanced' as const, trackAccess: false };
      const pool = await searchObservations({ ...options, limit: 3 });
      expect(pool.map(e => e.id)).toEqual([1, 2, 3]);
      expect(pool[1].matchedFields).toContain('vector');
      expect(pool[2].matchedFields).not.toContain('vector');
      const entries = await searchObservations({ ...options, limit: 2 });
      expect(entries.map(e => e.id)).toEqual([1, expectedSecond]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not let raw FTS scores overtake the vector leader when entity affinity re-sorts the window', async () => {
    const seed = observation();
    const supplement = { ...seed, id: 3, title: 'Recovery settings', entityName: 'other' };
    state.semanticHits.mockResolvedValue([{ observationId: 1, projectId: seed.projectId, distance: 0.01 }]);
    const lookup = vi.spyOn(getObservationStore(), 'searchLexical').mockResolvedValue([
      { observation: supplement, score: 16.5 },
    ]);
    vi.stubEnv('MEMORIX_RETRIEVAL_CJK', 'vector');
    try {
      const entries = await searchObservations({
        query: 'recovery 的配置应该保存在哪里', projectId: seed.projectId, limit: 2, trackAccess: false,
      });
      expect(entries.map(entry => entry.id)).toEqual([1, 3]);
      expect(entries[0].score).toBeGreaterThan(entries[1].score!);
    } finally {
      lookup.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('explains lexical supplements without attributing them to vector search', async () => {
    const vector = observation();
    const lexical = { ...vector, id: 2, entityName: 'fixture', title: 'Maintenance', narrative: 'Recovery steps', concepts: [] };
    const fuzzy = { ...lexical, id: 3, title: 'Maintenence', narrative: '', valueCategory: 'core' as const };
    const hidden = { ...lexical, id: 4, visibility: 'personal' as const, createdByAgentId: 'owner' };
    state.semanticHits.mockResolvedValue([{ observationId: vector.id, projectId: vector.projectId, distance: 0.01 }]);
    const lookup = vi.spyOn(getObservationStore(), 'searchLexical').mockResolvedValue(
      [vector, lexical, fuzzy, hidden].map((observation) => ({ observation, score: 1 })),
    );
    vi.stubEnv('MEMORIX_RETRIEVAL_ASCII', 'vector');
    try {
      const entries = await searchObservations({
        query: 'maintenance recovery', projectId: vector.projectId, limit: 10, trackAccess: false,
        reader: { projectId: vector.projectId, agentId: 'reader' },
      });
      expect(entries.map(e => e.id).sort()).toEqual([1, 2, 3]);
      expect(entries.find(e => e.id === 1)?.matchedFields).toContain('vector');
      expect(entries.find(e => e.id === 2)?.matchedFields).toEqual(['title', 'narrative']);
      expect(entries.find(e => e.id === 3)?.matchedFields).toEqual(['core', 'fuzzy']);
    } finally {
      lookup.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ['缓存过期？', '缓存过期', 'title'],
    ['缓存过期。', '缓存过期', 'title'],
    ['缓存过期！', '缓存过期', 'title'],
    ['处理缓存过期？', '缓存过期', 'fuzzy'],
    ['缓存过期？', '处理缓存过期', 'fuzzy'],
    ['缓存过期？', '蓝牙音频', 'fuzzy'],
    ['键？', '键', 'fuzzy'],
    ['C++', 'C', 'fuzzy'],
    ['C#', 'C', 'fuzzy'],
    ['HTTP_PROXY?', 'HTTP_PROXY?', 'title'],
    ['HTTP_PROXY?', 'HTTP_PROXY', 'fuzzy'],
    ['C++？', 'C++', 'fuzzy'],
    ['name?', 'name', 'fuzzy'],
    ['/api/cache?', '/api/cache', 'fuzzy'],
    ['cache?.ts', 'cache.ts', 'fuzzy'],
    ['cache.*?', 'cache', 'fuzzy'],
  ])('explains the complete literal %s against %s', async (query, title, expected) => {
    const seed = observation();
    const lexical = { ...seed, id: 2, title, entityName: '', narrative: '', concepts: [], facts: [] };
    state.semanticHits.mockResolvedValue([{ observationId: seed.id, projectId: seed.projectId, distance: 0.01 }]);
    const lookup = vi.spyOn(getObservationStore(), 'searchLexical').mockResolvedValue([{ observation: lexical, score: 1 }]);
    vi.stubEnv('MEMORIX_RETRIEVAL_CJK', 'vector');
    try {
      const entries = await searchObservations({ query, projectId: seed.projectId, limit: 3, trackAccess: false });
      expect(entries.find(e => e.id === lexical.id)?.matchedFields).toEqual([expected]);
    } finally {
      lookup.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it.each(['hybrid', 'vector'])('rejects a mislabelled vector before hydrating canonical memory (%s)', async (strategy) => {
    state.semanticHits.mockResolvedValue([
      { observationId: 1, projectId: 'different-project', distance: 0.01 },
    ]);
    const store = getObservationStore();
    const getById = vi.spyOn(store, 'getById');
    vi.stubEnv('MEMORIX_RETRIEVAL_ASCII', strategy);
    try {
      const entries = await searchObservations({
        query: 'maintenance recovery', projectId: 'recovery-project', limit: 5,
      });
      expect(entries[0]?.title).toBe('Maintenance search recovery');
      expect(getById).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      getById.mockRestore();
    }
  });

  it.each(['hybrid', 'vector'])('does not remap a stale vector to another project in global search (%s)', async (strategy) => {
    state.semanticHits.mockResolvedValue([
      { observationId: 1, projectId: 'different-project', distance: 0.01 },
    ]);
    vi.stubEnv('MEMORIX_RETRIEVAL_ASCII', strategy);
    try {
      expect(await searchObservations({ query: 'celestial nebula', limit: 5 })).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
