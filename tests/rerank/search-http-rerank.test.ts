/**
 * Thorough search uses HTTP rerank when configured, even for short queries.
 * HTTP miss/timeout keeps the original order and does not call LLM rerank.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockIsNeuralRerankEnabled,
  mockNeuralRerankCandidates,
  mockRerankResults,
} = vi.hoisted(() => ({
  mockIsNeuralRerankEnabled: vi.fn(() => true),
  mockNeuralRerankCandidates: vi.fn(),
  mockRerankResults: vi.fn(),
}));

vi.mock('../../src/rerank/index.js', () => ({
  isNeuralRerankEnabled: mockIsNeuralRerankEnabled,
  neuralRerankCandidates: mockNeuralRerankCandidates,
}));

vi.mock('../../src/llm/quality.js', () => ({
  rerankResults: mockRerankResults,
}));

vi.mock('../../src/embedding/provider.js', () => ({
  getEmbeddingProvider: vi.fn(async () => ({
    name: 'mock-api',
    dimensions: 2,
    async embed() { return [0, 1]; },
    async embedBatch(texts: string[]) { return texts.map(() => [0, 1]); },
  })),
  isEmbeddingExplicitlyDisabled: vi.fn(() => true),
  resetProvider: vi.fn(),
}));

vi.mock('../../src/llm/provider.js', () => ({
  callLLM: vi.fn(async () => ({ content: '' })),
  isLLMEnabled: vi.fn(() => false),
  initLLM: vi.fn(),
}));

async function insertTokenDocs(count = 3, personalId?: number) {
  const {
    insertObservation,
    makeOramaObservationId,
  } = await import('../../src/store/orama-store.js');
  const now = new Date().toISOString();
  const projectId = 'example/rerank';
  const docs = [
    { id: 1, title: 'token expiry in auth middleware', narrative: 'JWT refresh window' },
    { id: 2, title: 'token table migration', narrative: 'unrelated schema note' },
    { id: 3, title: 'token cache warmup', narrative: 'local cache priming' },
  ];
  for (let id = 4; id <= count; id++) {
    docs.push({ id, title: `token storage note ${id}`, narrative: `storage detail ${id}` });
  }
  for (const doc of docs) {
    await insertObservation({
      id: makeOramaObservationId(projectId, doc.id),
      observationId: doc.id,
      ...(doc.id === personalId ? { visibility: 'personal', createdByAgentId: 'owner' } : {}),
      entityName: 'auth',
      type: 'gotcha',
      title: doc.title,
      narrative: doc.narrative,
      facts: 'token',
      filesModified: 'src/auth.ts',
      concepts: 'token\nauth',
      tokens: 20,
      createdAt: now,
      projectId,
      accessCount: 0,
      lastAccessedAt: now,
      status: 'active',
      source: 'agent',
    });
  }
  return projectId;
}

// Five words trigger the heavy tier while keeping top scores close enough for LLM rerank.
const heavyQuery = 'token token token token token';

describe('search HTTP rerank gate', () => {
  beforeEach(async () => {
    mockIsNeuralRerankEnabled.mockReset();
    mockNeuralRerankCandidates.mockReset();
    mockRerankResults.mockReset();
    mockIsNeuralRerankEnabled.mockReturnValue(true);
    mockNeuralRerankCandidates.mockImplementation(async (_query: string, candidates: Array<{ id: string }>) => (
      [...candidates].reverse()
    ));
    mockRerankResults.mockResolvedValue({ reranked: [], usedLLM: false });
    vi.resetModules();
    const { resetDb } = await import('../../src/store/orama-store.js');
    await resetDb();
  });

  afterEach(() => { vi.unstubAllEnvs(); });

  it('can promote the tenth HTTP candidate while returning only five results', async () => {
    vi.stubEnv('MEMORIX_RERANK_CANDIDATE_LIMIT', '10');
    const projectId = await insertTokenDocs(11, 7);
    const { searchObservations } = await import('../../src/store/orama-store.js');
    const entries = await searchObservations({
      query: 'token', projectId, limit: 5, quality: 'thorough', reader: { projectId, agentId: 'reader' },
    });

    const candidates = mockNeuralRerankCandidates.mock.calls[0][1];
    expect(candidates).toHaveLength(10);
    expect(candidates).not.toContainEqual(expect.objectContaining({ title: 'token storage note 7' }));
    expect(candidates).not.toContainEqual(expect.objectContaining({ narrative: 'storage detail 7' }));
    expect(entries).toHaveLength(5);
    expect(entries[0].title).toBe(candidates[9].title);
  });

  it('reranks only the configured prefix when the result limit is larger', async () => {
    const projectId = await insertTokenDocs(12);
    const { searchObservations } = await import('../../src/store/orama-store.js');
    const options = { query: 'token', projectId, limit: 12, quality: 'thorough' as const, trackAccess: false };
    mockIsNeuralRerankEnabled.mockReturnValueOnce(false);
    const original = await searchObservations(options);
    expect(original).toHaveLength(12);

    vi.stubEnv('MEMORIX_RERANK_CANDIDATE_LIMIT', '7');
    const entries = await searchObservations(options);
    expect(mockNeuralRerankCandidates.mock.calls[0][1]).toHaveLength(7);
    expect(entries.map(e => e.id)).toEqual(
      [...original.slice(0, 7).reverse(), ...original.slice(7)].map(e => e.id),
    );
  });

  it.each([
    { limit: 2, automaticRecall: false, window: '10', expected: 0 },
    { limit: 8, automaticRecall: false, window: undefined, expected: 5 },
    { limit: 4, automaticRecall: true, window: '10', expected: 4 },
    { limit: 4, automaticRecall: false, window: '5', expected: 4 },
    { limit: 4, automaticRecall: false, window: undefined, expected: 4 },
  ])('preserves the existing HTTP gate and width for %j', async ({ limit, automaticRecall, window, expected }) => {
    vi.stubEnv('MEMORIX_RERANK_CANDIDATE_LIMIT', window);
    const projectId = await insertTokenDocs(12);
    const { searchObservations } = await import('../../src/store/orama-store.js');
    const entries = await searchObservations({ query: 'token', projectId, quality: 'thorough', limit, automaticRecall });
    expect(entries).toHaveLength(limit);
    if (expected) expect(mockNeuralRerankCandidates.mock.calls[0][1]).toHaveLength(expected);
    else expect(mockNeuralRerankCandidates).not.toHaveBeenCalled();
  });

  it('keeps LLM reranking at five candidates when HTTP is disabled', async () => {
    vi.stubEnv('MEMORIX_RERANK_CANDIDATE_LIMIT', '10');
    mockIsNeuralRerankEnabled.mockReturnValue(false);
    const projectId = await insertTokenDocs(12);
    const { searchObservations } = await import('../../src/store/orama-store.js');
    await searchObservations({ query: heavyQuery, projectId, limit: 12, quality: 'thorough' });
    expect(mockNeuralRerankCandidates).not.toHaveBeenCalled();
    expect(mockRerankResults).toHaveBeenCalledTimes(1);
    expect(mockRerankResults.mock.calls[0][1]).toHaveLength(5);
  });

  it('reranks a short thorough query with 3 hits (no heavy-tier or close top-2 required)', async () => {
    const projectId = await insertTokenDocs();
    const { searchObservations, getLastSearchMode } = await import('../../src/store/orama-store.js');

    await searchObservations({
      query: 'token expiry',
      projectId,
      limit: 5,
      quality: 'thorough',
    });

    expect(mockNeuralRerankCandidates).toHaveBeenCalledTimes(1);
    expect(mockRerankResults).not.toHaveBeenCalled();
    expect(getLastSearchMode(projectId)).toContain('neural rerank');
  });

  it.each(['balanced', 'fast'] as const)('does not call HTTP rerank on %s search', async (quality) => {
    vi.stubEnv('MEMORIX_RERANK_CANDIDATE_LIMIT', '10');
    const projectId = await insertTokenDocs();
    const { searchObservations } = await import('../../src/store/orama-store.js');

    await searchObservations({
      query: 'token expiry',
      projectId,
      limit: 5,
      quality,
    });

    expect(mockNeuralRerankCandidates).not.toHaveBeenCalled();
    expect(mockRerankResults).not.toHaveBeenCalled();
  });

  it.each(['reject', 'null', 'timeout'])('keeps original order and skips LLM on HTTP %s', async (failure) => {
    const projectId = await insertTokenDocs(12);
    const { searchObservations, getLastSearchMode } = await import('../../src/store/orama-store.js');
    const options = { query: heavyQuery, projectId, limit: 5, quality: 'thorough' as const, trackAccess: false };
    mockIsNeuralRerankEnabled.mockReturnValueOnce(false);
    const original = await searchObservations(options);
    expect(mockRerankResults).toHaveBeenCalledTimes(1);
    mockRerankResults.mockClear();

    vi.stubEnv('MEMORIX_RERANK_CANDIDATE_LIMIT', '10');
    vi.stubEnv('MEMORIX_RERANK_TIMEOUT_MS', '1000');
    if (failure === 'reject') mockNeuralRerankCandidates.mockRejectedValue(new Error('HTTP 502'));
    if (failure === 'null') mockNeuralRerankCandidates.mockResolvedValue(null);
    if (failure === 'timeout') mockNeuralRerankCandidates.mockReturnValue(new Promise(() => {}));
    const entries = await searchObservations(options);

    expect(entries.map(e => e.id)).toEqual(original.map(e => e.id));
    expect(mockNeuralRerankCandidates.mock.calls[0][1]).toHaveLength(10);
    expect(mockNeuralRerankCandidates).toHaveBeenCalledTimes(1);
    expect(mockRerankResults).not.toHaveBeenCalled();
    expect(getLastSearchMode(projectId)).not.toContain('LLM rerank');
  });
});
