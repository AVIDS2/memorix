import { create, insert, search } from '@orama/orama';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSearchTokenizer, resolveSearchFuzzyTolerance } from '../../src/store/orama-store.js';

vi.mock('../../src/embedding/provider.js', () => ({
  getEmbeddingProvider: vi.fn(async () => null),
  isEmbeddingExplicitlyDisabled: vi.fn(() => true),
  resetProvider: vi.fn(),
}));

describe('Orama CJK tokenizer', () => {
  it.each(['RimeKey 的 retry interval', 'cache 𠮷', 'cache キ', 'cache ｷ', 'cache 한'])(
    'keeps short CJK tokens exact even in a mostly Latin query: %s',
    (query) => {
      expect(resolveSearchFuzzyTolerance(query, 'balanced')).toBeUndefined();
      expect(resolveSearchFuzzyTolerance(query, 'thorough')).toBeUndefined();
    },
  );

  it('keeps typo tolerance for Latin-only queries', () => {
    expect(resolveSearchFuzzyTolerance('cahce', 'balanced')).toBe(1);
    expect(resolveSearchFuzzyTolerance('cahce timeout', 'thorough')).toBe(2);
    expect(resolveSearchFuzzyTolerance('cahce timeout', 'fast')).toBeUndefined();
  });

  it('still retrieves a misspelled English term without CJK tokens', async () => {
    const db = await create({
      schema: { title: 'string' },
      components: { tokenizer: createSearchTokenizer() },
    });
    await insert(db, { title: 'calibration' });
    const term = 'calibraton';
    const exact = await search(db, { term, properties: ['title'] });
    expect(exact.count).toBe(0);
    const tolerance = resolveSearchFuzzyTolerance(term, 'balanced');
    const fuzzy = await search(db, { term, properties: ['title'], tolerance });
    expect(fuzzy.hits.map(hit => hit.document.title)).toEqual(['calibration']);
  });

  it.each(['的', 'の', '의'])('avoids unrelated short tokens in a mixed query containing %s', async (particle) => {
    const db = await create({
      schema: { title: 'string' } as const,
      components: { tokenizer: createSearchTokenizer() },
    });
    await insert(db, { title: '青山发布流程' });
    await insert(db, { title: '松林缓存更新' });
    await insert(db, { title: 'RimeKey retry interval' });
    const term = `RimeKey ${particle} retry interval`;
    const control = await search(db, { term, properties: ['title'], tolerance: 2 });
    expect(control.hits.some(hit => hit.document.title === '松林缓存更新')).toBe(true);
    const tolerance = resolveSearchFuzzyTolerance(term, 'balanced');
    const result = await search(db, { term, properties: ['title'], tolerance });
    expect(result.hits.map(hit => hit.document.title)).toEqual(['RimeKey retry interval']);
  });

  it('applies the same query-wide limit to a misspelled Latin token next to CJK', () => {
    expect(resolveSearchFuzzyTolerance('RimeKye timeout', 'balanced')).toBe(2);
    expect(resolveSearchFuzzyTolerance('RimeKye 的 timeout', 'balanced')).toBeUndefined();
  });

  it('does not enable fuzzy traversal for CJK-expanded queries', () => {
    expect(resolveSearchFuzzyTolerance('向量提供者为什么', 'balanced')).toBeUndefined();
    expect(resolveSearchFuzzyTolerance('cache timeout', 'balanced')).toBe(2);
    expect(resolveSearchFuzzyTolerance('缓存', 'balanced')).toBeUndefined();
    expect(resolveSearchFuzzyTolerance('缓存', 'fast')).toBeUndefined();
  });

  it('keeps numeric identifiers exact instead of fuzzy matching a nearby number', () => {
    expect(resolveSearchFuzzyTolerance('round27', 'balanced')).toBeUndefined();
    expect(resolveSearchFuzzyTolerance('workflow/engineering-round27', 'balanced')).toBeUndefined();
  });

  beforeEach(async () => {
    const { resetDb } = await import('../../src/store/orama-store.js');
    await resetDb();
  });

  it('indexes supplementary Han characters without splitting surrogate pairs', async () => {
    const tokenizer = createSearchTokenizer();
    expect(tokenizer.tokenize('𠮷野家')).toEqual(expect.arrayContaining(['𠮷', '𠮷野', '野家']));
    expect(resolveSearchFuzzyTolerance('𠮷', 'balanced')).toBeUndefined();

    const database = await create({ schema: { title: 'string' }, components: { tokenizer } });
    await insert(database, { title: '𠮷野家' });
    await insert(database, { title: '吉野家' });
    expect(search(database, { term: '𠮷', properties: ['title'] })).toMatchObject({ count: 1 });
  });

  it('indexes and searches CJK exact text and substrings', async () => {
    const tokenizer = createSearchTokenizer();
    const database = await create({
      schema: { title: 'string' },
      components: { tokenizer },
    });

    await insert(database, { title: '缓存过期时间设置' });
    await insert(database, { title: 'テスト設定' });

    expect(search(database, { term: '缓存过期时间设置', properties: ['title'] }))
      .toMatchObject({ count: 1 });
    expect(search(database, { term: '缓存', properties: ['title'] }))
      .toMatchObject({ count: 1 });
    expect(search(database, { term: 'テスト', properties: ['title'] }))
      .toMatchObject({ count: 1 });
  });

  it('keeps the default Latin token behavior in mixed text', () => {
    const tokens = createSearchTokenizer().tokenize('cache 缓存 timeout');

    expect(tokens).toEqual(expect.arrayContaining(['cache', 'timeout', '缓存']));
  });

  it('uses the tokenizer in the observation search path without embeddings', async () => {
    const { insertObservation, makeOramaObservationId, searchObservations } =
      await import('../../src/store/orama-store.js');
    const now = new Date().toISOString();

    await insertObservation({
      id: makeOramaObservationId('cjk-project', 1),
      observationId: 1,
      entityName: '缓存模块',
      type: 'gotcha',
      title: '缓存过期时间设置',
      narrative: '缓存过期时间设置为三十分钟。',
      facts: 'ttl=30m',
      filesModified: 'src/cache.ts',
      concepts: '缓存\nTTL',
      tokens: 20,
      createdAt: now,
      projectId: 'cjk-project',
      accessCount: 0,
      lastAccessedAt: now,
      status: 'active',
      source: 'agent',
    });

    const entries = await searchObservations({
      query: '缓存',
      projectId: 'cjk-project',
      limit: 5,
    });

    expect(entries[0]?.title).toBe('缓存过期时间设置');
  });

  it('searches topic keys and does not fuzzy-match a neighboring numeric identifier', async () => {
    const { getDb, insertObservation, makeOramaObservationId, searchObservations } =
      await import('../../src/store/orama-store.js');
    const now = new Date().toISOString();
    const insert = (observationId: number, title: string, topicKey: string) => insertObservation({
      id: makeOramaObservationId('topic-key-project', observationId),
      observationId,
      entityName: 'workflow',
      type: 'decision',
      title,
      narrative: 'Engineering workflow handoff.',
      facts: '',
      filesModified: '',
      concepts: '',
      topicKey,
      tokens: 20,
      createdAt: now,
      projectId: 'topic-key-project',
      accessCount: 0,
      lastAccessedAt: now,
      status: 'active',
      source: 'agent',
    });

    await insert(1, '阶段 1/5 · 跨窗口日常记忆与工作交接验收', 'workflow/engineering-round27');
    await insert(2, '工作交接 Round 20 adaptive retrieval', 'workflow/engineering-round20');

    const database = await getDb();
    expect(search(database, { term: 'round27', properties: ['topicKey'] }).count).toBe(1);
    const entries = await searchObservations({ query: 'round27', projectId: 'topic-key-project', limit: 5 });
    expect(entries.map((entry) => entry.id)).toEqual([1]);
    expect((await searchObservations({ query: 'round 27', projectId: 'topic-key-project', limit: 5 }))
      .map((entry) => entry.id)).toEqual([1]);
    await expect(searchObservations({ query: 'round92', projectId: 'topic-key-project', limit: 5 }))
      .resolves.toEqual([]);
  });
});
