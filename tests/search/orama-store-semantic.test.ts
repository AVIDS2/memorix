import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockProvider = {
  name: 'mock-api',
  dimensions: 2,
  async embed(text: string): Promise<number[]> {
    const q = text.toLowerCase();
    if (q.includes('why did semantic retrieval get weaker')) {
      return [1, 0];
    }
    return [0, 1];
  },
  async embedBatch(texts: string[]): Promise<number[][]> {
    return Promise.all(texts.map((text) => this.embed(text)));
  },
};

const mockCallLLM = vi.fn(async () => ({ content: 'why did semantic retrieval get weaker' }));
const mockIsLLMEnabled = vi.fn(() => true);
const mockInitLLM = vi.fn(() => ({
  provider: 'openai',
  apiKey: 'test',
  model: 'mock',
  baseUrl: 'https://api.test.com/v1',
}));

vi.mock('../../src/embedding/provider.js', () => ({
  getEmbeddingProvider: vi.fn(async () => mockProvider),
  isEmbeddingExplicitlyDisabled: vi.fn(() => true),
  resetProvider: vi.fn(),
}));

vi.mock('../../src/llm/provider.js', () => ({
  callLLM: mockCallLLM,
  isLLMEnabled: mockIsLLMEnabled,
  initLLM: mockInitLLM,
}));

describe('orama-store semantic hybrid search', () => {
  beforeEach(async () => {
    vi.resetModules();
    mockCallLLM.mockClear();
    mockIsLLMEnabled.mockClear();
    mockInitLLM.mockClear();
    const { resetDb } = await import('../../src/store/orama-store.js');
    await resetDb();
  });

  it('returns a request-scoped receipt beside search results', async () => {
    const { searchObservationsDetailed } = await import('../../src/store/orama-store.js');
    const result = await searchObservationsDetailed({ query: 'missing', projectId: 'org/repo', limit: 5 });
    expect(result.diagnostics.selectedCount).toBe(result.entries.length);
    expect(result.diagnostics.mode).toBeTruthy();
    expect(result.derivedViews).toHaveProperty('orama');
  });

  it.each([
    ['RivrKit 的 rate limit', 'RiverKit 请求频率上限'],
    ['RivrKit の rate limit', 'RiverKit リクエスト制限'],
    ['RivrKit 의 rate limit', 'RiverKit 요청 한도'],
  ])('keeps the stronger semantic hit first for %s', async (query, title) => {
    const { insertObservation, makeOramaObservationId, searchObservations } =
      await import('../../src/store/orama-store.js');
    const projectId = 'mixed-query';
    const createdAt = new Date().toISOString();
    const add = (observationId: number, title: string, embedding: number[]) => insertObservation({
      id: makeOramaObservationId(projectId, observationId),
      observationId, projectId, title, embedding, createdAt,
      entityName: 'reference', type: 'discovery', narrative: '', facts: '', filesModified: '',
      concepts: '', tokens: 10, accessCount: 0, lastAccessedAt: createdAt, status: 'active', source: 'agent',
    });
    await add(1, title, [0, 1]);
    await add(2, 'Unrelated rate limit history', [0.8660254, 0.5]);
    const entries = await searchObservations({ query, projectId, limit: 5 });
    expect(entries[0]?.id).toBe(1);
  });

  it('keeps a semantically correct english paraphrase result in hybrid mode', async () => {
    const {
      insertObservation,
      makeOramaObservationId,
      searchObservations,
    } = await import('../../src/store/orama-store.js');

    const recent = new Date().toISOString();
    const old = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();

    await insertObservation({
      id: makeOramaObservationId('AVIDS2/memorix', 1),
      observationId: 1,
      entityName: 'search-quality',
      type: 'discovery',
      title: 'Search quality regression after vector gate',
      narrative: 'Memorix search felt weaker after the semantic score gate became too strict.',
      facts: 'DashScope embeddings were present but the right memory stayed hidden.',
      filesModified: 'src/store/orama-store.ts',
      concepts: 'semantic-search\nthreshold\nmemorix',
      tokens: 48,
      createdAt: recent,
      projectId: 'AVIDS2/memorix',
      accessCount: 0,
      lastAccessedAt: recent,
      status: 'active',
      source: 'agent',
      embedding: [0.49, 0.871722],
    });

    await insertObservation({
      id: makeOramaObservationId('AVIDS2/memorix', 2),
      observationId: 2,
      entityName: 'jwt-auth',
      type: 'problem-solution',
      title: 'Why did semantic retrieval get weaker in JWT auth',
      narrative: 'Memorix JWT auth debugging notes with many exact query words but unrelated semantics.',
      facts: 'This should not outrank the true semantic match.',
      filesModified: 'src/auth/jwt.ts',
      concepts: 'jwt\nauth\nmemorix',
      tokens: 51,
      createdAt: old,
      projectId: 'AVIDS2/memorix',
      accessCount: 0,
      lastAccessedAt: old,
      status: 'active',
      source: 'agent',
      embedding: [0.1, 0.994987],
    });

    const entries = await searchObservations({
      query: 'why did semantic retrieval get weaker',
      projectId: 'AVIDS2/memorix',
      limit: 5,
    });

    expect(entries[0]?.id).toBe(1);
    expect(entries[0]?.title).toContain('vector gate');
  });

  it('keeps a vector-backed observation searchable after access tracking', async () => {
    const {
      getObservationsByIds,
      insertObservation,
      makeOramaObservationId,
      searchObservations,
    } = await import('../../src/store/orama-store.js');

    const now = new Date().toISOString();
    await insertObservation({
      id: makeOramaObservationId('AVIDS2/memorix', 3),
      observationId: 3,
      entityName: 'search-stability',
      type: 'problem-solution',
      title: 'Search survivor observation',
      narrative: 'Access tracking must not remove this document from Orama.',
      facts: 'The observation has a valid vector.',
      filesModified: 'src/store/orama-store.ts',
      concepts: 'search-stability',
      tokens: 20,
      createdAt: now,
      projectId: 'AVIDS2/memorix',
      accessCount: 0,
      lastAccessedAt: now,
      status: 'active',
      source: 'agent',
      embedding: [0.6, 0.8],
    });

    const options = {
      query: 'survivor',
      projectId: 'AVIDS2/memorix',
      limit: 5,
    };
    const first = await searchObservations(options);
    const second = await searchObservations(options);
    const detail = await getObservationsByIds([3], 'AVIDS2/memorix');

    expect(first.map((entry) => entry.id)).toContain(3);
    expect(second.map((entry) => entry.id)).toContain(3);
    expect(detail[0]).not.toHaveProperty('embedding');
  });

  it('keeps vector/hybrid results inside the requested project', async () => {
    const {
      insertObservation,
      makeOramaObservationId,
      searchObservations,
    } = await import('../../src/store/orama-store.js');

    const now = new Date().toISOString();

    await insertObservation({
      id: makeOramaObservationId('AVIDS2/memorix', 10),
      observationId: 10,
      entityName: 'semantic-quality',
      type: 'discovery',
      title: 'DashScope config restored but semantic retrieval weak',
      narrative: 'Memorix semantic retrieval weakened after the vector gate became too strict.',
      facts: 'This is the current project result we want to keep.',
      filesModified: 'src/store/orama-store.ts',
      concepts: 'semantic-search\nmemorix',
      tokens: 40,
      createdAt: now,
      projectId: 'AVIDS2/memorix',
      accessCount: 0,
      lastAccessedAt: now,
      status: 'active',
      source: 'agent',
      embedding: [0.6, 0.8],
    });

    await insertObservation({
      id: makeOramaObservationId('AVIDS2/test-memorix-demo', 11),
      observationId: 11,
      entityName: 'semantic-quality',
      type: 'discovery',
      title: '测试 v0.7.4 连字符搜索修复',
      narrative: 'Another project with a deceptively similar vector.',
      facts: 'Cross-project leakage should be filtered out.',
      filesModified: 'src/demo/search.ts',
      concepts: 'semantic-search\ndemo',
      tokens: 40,
      createdAt: now,
      projectId: 'AVIDS2/test-memorix-demo',
      accessCount: 0,
      lastAccessedAt: now,
      status: 'active',
      source: 'agent',
      embedding: [0.58, 0.814616],
    });

    const entries = await searchObservations({
      query: '语义检索为什么变弱',
      projectId: 'AVIDS2/memorix',
      limit: 5,
    });

    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((entry) => entry.projectId === 'AVIDS2/memorix')).toBe(true);
    expect(entries[0]?.id).toBe(10);
  });

  it('downranks command-log memories for natural-language semantic queries', async () => {
    const {
      insertObservation,
      makeOramaObservationId,
      searchObservations,
    } = await import('../../src/store/orama-store.js');

    const now = new Date().toISOString();

    await insertObservation({
      id: makeOramaObservationId('AVIDS2/memorix', 20),
      observationId: 20,
      entityName: 'semantic-quality',
      type: 'discovery',
      title: 'DashScope config restored but semantic retrieval weak',
      narrative: 'Memorix semantic retrieval quality dropped after the vector gate got too strict.',
      facts: 'This is the meaningful natural-language memory.',
      filesModified: 'src/store/orama-store.ts',
      concepts: 'semantic-search\nmemorix',
      tokens: 40,
      createdAt: now,
      projectId: 'AVIDS2/memorix',
      accessCount: 0,
      lastAccessedAt: now,
      status: 'active',
      source: 'agent',
      embedding: [0.6, 0.8],
    });

    await insertObservation({
      id: makeOramaObservationId('AVIDS2/memorix', 21),
      observationId: 21,
      entityName: 'command-log',
      type: 'what-changed',
      title: 'Ran: git add -A; git commit -m "fix semantic retrieval"',
      narrative: 'A command trace with strong lexical overlap but lower semantic value.',
      facts: 'Useful for audit trail, but should not dominate a natural-language why query.',
      filesModified: 'src/store/orama-store.ts',
      concepts: 'semantic-search\ngit',
      tokens: 40,
      createdAt: now,
      projectId: 'AVIDS2/memorix',
      accessCount: 0,
      lastAccessedAt: now,
      status: 'active',
      source: 'agent',
      embedding: [0.58, 0.814616],
    });

    const entries = await searchObservations({
      query: '语义检索为什么变弱',
      projectId: 'AVIDS2/memorix',
      limit: 5,
    });

    expect(entries[0]?.id).toBe(20);
    expect(entries[0]?.title).toContain('semantic retrieval weak');
  });

  it('keeps default balanced CJK search free of LLM query expansion', async () => {
    const { searchObservations } = await import('../../src/store/orama-store.js');

    await searchObservations({
      query: '语义检索为什么变弱',
      projectId: 'AVIDS2/memorix',
      limit: 5,
      quality: 'balanced',
    });

    expect(mockCallLLM).not.toHaveBeenCalled();
  });

  it('keeps fast search on the bounded local retrieval path', async () => {
    const { getLastSearchMode, searchObservations } = await import('../../src/store/orama-store.js');

    await searchObservations({
      query: '语义检索为什么变弱',
      projectId: 'AVIDS2/memorix',
      limit: 5,
      quality: 'fast',
    });

    expect(mockInitLLM).not.toHaveBeenCalled();
    expect(mockCallLLM).not.toHaveBeenCalled();
    expect(getLastSearchMode('AVIDS2/memorix')).toBe('fulltext (fast profile)');
  });

  it('expands CJK natural-language queries in thorough mode to recover cross-lingual memories', async () => {
    const {
      insertObservation,
      makeOramaObservationId,
      searchObservations,
    } = await import('../../src/store/orama-store.js');

    const now = new Date().toISOString();

    await insertObservation({
      id: makeOramaObservationId('AVIDS2/memorix', 30),
      observationId: 30,
      entityName: 'semantic-quality',
      type: 'discovery',
      title: 'DashScope config restored but semantic retrieval weak',
      narrative: 'Memorix semantic retrieval quality dropped after the vector gate got too strict.',
      facts: 'This is the English memory we want a Chinese query to recover.',
      filesModified: 'src/store/orama-store.ts',
      concepts: 'semantic-search\nmemorix',
      tokens: 40,
      createdAt: now,
      projectId: 'AVIDS2/memorix',
      accessCount: 0,
      lastAccessedAt: now,
      status: 'active',
      source: 'agent',
      embedding: [1, 0],
    });

    await insertObservation({
      id: makeOramaObservationId('AVIDS2/memorix', 31),
      observationId: 31,
      entityName: 'command-log',
      type: 'what-changed',
      title: 'Ran: git commit -m \"fix semantic retrieval\"',
      narrative: 'A command trace with some lexical overlap.',
      facts: 'Useful for audit history, but not the best answer.',
      filesModified: 'src/store/orama-store.ts',
      concepts: 'semantic-search\ngit',
      tokens: 40,
      createdAt: now,
      projectId: 'AVIDS2/memorix',
      accessCount: 0,
      lastAccessedAt: now,
      status: 'active',
      source: 'agent',
      embedding: [0, 1],
    });

    const entries = await searchObservations({
      query: '语义检索为什么变弱',
      projectId: 'AVIDS2/memorix',
      limit: 5,
      quality: 'thorough',
    });

    expect(mockCallLLM).toHaveBeenCalled();
    expect(entries[0]?.id).toBe(30);
    expect(entries[0]?.title).toContain('semantic retrieval weak');
  });

  it('falls back to fulltext when the active provider dimensions no longer match the vector index', async () => {
    const {
      insertObservation,
      makeOramaObservationId,
      searchObservations,
      getLastSearchMode,
    } = await import('../../src/store/orama-store.js');

    const now = new Date().toISOString();

    await insertObservation({
      id: makeOramaObservationId('AVIDS2/memorix', 40),
      observationId: 40,
      entityName: 'dimension-mismatch',
      type: 'gotcha',
      title: 'Dimension mismatch falls back to fulltext',
      narrative: 'Lexical search should still work when vector dimensions stop matching.',
      facts: 'The index was created with API vectors but the active fallback provider uses another size.',
      filesModified: 'src/store/orama-store.ts',
      concepts: 'semantic-search\nfallback\nmemorix',
      tokens: 32,
      createdAt: now,
      projectId: 'AVIDS2/memorix',
      accessCount: 0,
      lastAccessedAt: now,
      status: 'active',
      source: 'agent',
      embedding: [0.6, 0.8],
    });

    mockProvider.dimensions = 3;
    mockProvider.embed = vi.fn(async () => [0.2, 0.3, 0.5]);
    mockProvider.embedBatch = vi.fn(async () => [[0.2, 0.3, 0.5]]);

    const entries = await searchObservations({
      query: 'dimension mismatch fulltext fallback',
      projectId: 'AVIDS2/memorix',
      limit: 5,
    });

    expect(entries.length).toBeGreaterThan(0);
    expect(entries[0]?.id).toBe(40);
    expect(getLastSearchMode('AVIDS2/memorix')).toContain('dimension mismatch');
  });
});
