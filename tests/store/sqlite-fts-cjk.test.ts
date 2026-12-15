import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';
import { SqliteBackend } from '../../src/store/sqlite-store.js';
import {
  buildCjkFtsQuery,
  containsCjk,
  initializeObservationLexicalIndex,
  isObservationLexicalIndexEnabled,
  searchObservationLexically,
  segmentTextForCjkFts,
  syncCjkLexicalIndex,
} from '../../src/store/sqlite-fts.js';
import type { Observation } from '../../src/types.js';

function observation(overrides: Partial<Observation> = {}): Observation {
  return {
    id: 1,
    entityName: 'api-client',
    type: 'discovery',
    title: 'OAuth2 client refreshes access tokens',
    narrative: 'The OAuth2 client refreshes an expired access token before retrying a request.',
    facts: ['provider=identity', 'retry=bounded'],
    filesModified: ['src/auth/oauth2-client.ts'],
    concepts: ['oauth2', 'authentication'],
    tokens: 20,
    createdAt: '2026-09-08T00:00:00.000Z',
    projectId: 'project-alpha',
    status: 'active',
    ...overrides,
  };
}

function dirtyCount(db: any): number {
  return Number(db.prepare('SELECT COUNT(*) AS count FROM observations_fts_cjk_dirty').get()?.count ?? 0);
}

describe('CJK lexical helpers', () => {
  it('detects Chinese, Japanese, Korean, and extension ideographs', () => {
    expect(containsCjk('修复中文检索问题')).toBe(true);
    expect(containsCjk('日本語の検索')).toBe(true);
    expect(containsCjk('사용자 인증')).toBe(true);
    expect(containsCjk('\u{20000}')).toBe(true);
    expect(containsCjk('oauth2 refresh')).toBe(false);
    expect(containsCjk('12345')).toBe(false);
    expect(containsCjk('')).toBe(false);
  });

  it('segments CJK characters into tokens and inserts boundary tokens at separators', () => {
    expect(segmentTextForCjkFts('修复中文检索问题')).toBe('修 复 中 文 检 索 问 题');
    expect(segmentTextForCjkFts('OAuth2认证')).toBe('OAuth2 认 证');
    expect(segmentTextForCjkFts('修复，检索')).toBe('修 复 \uE000 检 索');
    expect(segmentTextForCjkFts('修复 检索')).toBe('修 复 \uE000 检 索');
    expect(segmentTextForCjkFts('alpha\uE000beta')).toBe('alpha beta');
    expect(segmentTextForCjkFts('ＡＢＣ１２３')).toBe('ABC123');
  });

  it('builds exact and broad queries for quoted and unquoted terms', () => {
    expect(buildCjkFtsQuery('检索')).toEqual({
      exact: '"检 索"',
      broad: '"检 索"',
      single: true,
    });

    const long = buildCjkFtsQuery('统一身份认证');
    expect(long).not.toBeNull();
    expect(long?.exact).toBe('"统 一 身 份 认 证"');
    expect(long?.broad).toContain('"统 一"');
    expect(long?.broad).toContain('"份 认"');
    expect(long?.single).toBe(false);

    const mixed = buildCjkFtsQuery('「统一身份认证」 OAuth2');
    expect(mixed).not.toBeNull();
    expect(mixed?.exact).toBe('"统 一 身 份 认 证" AND "OAuth2"');
    expect(mixed?.broad).toContain('"统 一"');
    expect(mixed?.broad).toContain('"OAuth2"*');
    expect(mixed?.single).toBe(false);

    const curly = buildCjkFtsQuery('“OAuth2 认证” 『检索』');
    expect(curly?.exact).toContain('"OAuth2 \uE000 认 证" AND "检 索"');
    expect(buildCjkFtsQuery('   ')).toBeNull();
    expect(buildCjkFtsQuery('，。！')).toBeNull();
  });

  it('caps the broad expression at 96 OR items', () => {
    const longText = Array.from({ length: 120 }, (_, index) => String.fromCodePoint(0x4e00 + index)).join('');
    const query = buildCjkFtsQuery(longText);
    expect(query).not.toBeNull();
    expect(query!.broad.split(' OR ')).toHaveLength(96);
  });
});

describe('SQLite persistent CJK lexical index', () => {
  let dataDir: string;
  let store: SqliteBackend;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-fts-cjk-'));
    store = new SqliteBackend();
    await store.init(dataDir);
  });

  afterEach(() => {
    store.close();
    closeAllDatabases();
  });

  it('matches Chinese substrings through the companion index', async () => {
    await store.insert(observation({
      id: 1,
      title: '修复中文检索问题',
      narrative: '解决持久词法检索无法命中中文子串的问题。',
    }));
    await store.insert(observation({
      id: 2,
      title: '统一身份认证流程',
      narrative: '描述统一身份认证与令牌刷新流程。',
    }));

    await expect(store.searchLexical({ query: '检索', projectId: 'project-alpha', limit: 10 }))
      .resolves.toEqual([expect.objectContaining({ observation: expect.objectContaining({ id: 1 }) })]);
    await expect(store.searchLexical({ query: '认证', projectId: 'project-alpha', limit: 10 }))
      .resolves.toEqual([expect.objectContaining({ observation: expect.objectContaining({ id: 2 }) })]);
  });

  it('matches Japanese and Korean substrings', async () => {
    await store.insert(observation({
      id: 3,
      title: '日本語の検索機能を改善',
      narrative: '認証と検索の応答速度を改善した。',
    }));
    await store.insert(observation({
      id: 4,
      title: '사용자 인증 흐름 수정',
      narrative: '인증 토큰 갱신 흐름을 수정했다.',
    }));

    const japanese = await store.searchLexical({ query: '検索', projectId: 'project-alpha', limit: 10 });
    expect(japanese.map((hit) => hit.observation.id)).toEqual([3]);
    const japaneseAuth = await store.searchLexical({ query: '認証', projectId: 'project-alpha', limit: 10 });
    expect(japaneseAuth.map((hit) => hit.observation.id)).toEqual([3]);
    const korean = await store.searchLexical({ query: '인증', projectId: 'project-alpha', limit: 10 });
    expect(korean.map((hit) => hit.observation.id)).toEqual([4]);
  });

  it('handles mixed CJK and English queries with quoting', async () => {
    await store.insert(observation({
      id: 5,
      title: 'OAuth2认证流程设计',
      narrative: '说明统一身份认证协作流程。',
    }));
    await store.insert(observation({
      id: 6,
      title: 'OAuth2 认证流程设计',
      narrative: 'Mixed spacing variant.',
    }));

    const compact = await store.searchLexical({ query: 'OAuth2认证', projectId: 'project-alpha', limit: 10 });
    expect(compact.map((hit) => hit.observation.id)).toEqual([5, 6]);
    expect(compact[0].score).toBeGreaterThan(compact[1].score);

    const spaced = await store.searchLexical({ query: 'OAuth2 认证', projectId: 'project-alpha', limit: 10 });
    expect(new Set(spaced.map((hit) => hit.observation.id))).toEqual(new Set([5, 6]));

    const quoted = await store.searchLexical({ query: '「OAuth2 认证」', projectId: 'project-alpha', limit: 10 });
    expect(quoted[0]?.observation.id).toBe(6);
    if (quoted.length > 1) {
      expect(quoted[0].score).toBeGreaterThan(quoted[1].score);
    }
  });

  it('prevents CJK phrases from matching across punctuation boundaries', async () => {
    await store.insert(observation({
      id: 16,
      title: '中文，检索测试',
      narrative: '标点分隔的两个汉字不应跨标点连成短语。',
    }));

    await expect(store.searchLexical({ query: '文检', projectId: 'project-alpha', limit: 10 }))
      .resolves.toEqual([]);
    await expect(store.searchLexical({ query: '中文', projectId: 'project-alpha', limit: 10 }))
      .resolves.toEqual([expect.objectContaining({ observation: expect.objectContaining({ id: 16 }) })]);
  });

  it('indexes JSON array columns for CJK queries', async () => {
    await store.insert(observation({
      id: 7,
      title: 'Release notes',
      narrative: 'English summary only.',
      facts: ['支持中文检索'],
      filesModified: ['src/认证模块.ts'],
      concepts: ['统一身份认证'],
      attachments: [{
        modality: 'document',
        url: 'https://example.com/files/检索说明.pdf',
        name: '中文检索附件',
      }],
    }));

    for (const query of ['中文检索', '认证', '统一身份认证', '检索说明']) {
      const hits = await store.searchLexical({ query, projectId: 'project-alpha', limit: 10 });
      expect(hits.map((hit) => hit.observation.id)).toContain(7);
    }
  });

  it('respects project, status, type, source, and limit filters', async () => {
    await store.insert(observation({
      id: 8,
      title: '中文检索 alpha 记录',
      projectId: 'project-alpha',
      status: 'active',
      type: 'decision',
      source: 'manual',
    }));
    await store.insert(observation({
      id: 9,
      title: '中文检索 beta 记录',
      projectId: 'project-beta',
      status: 'active',
      type: 'decision',
      source: 'manual',
    }));
    await store.insert(observation({
      id: 10,
      title: '中文检索 gamma 记录',
      projectId: 'project-alpha',
      status: 'resolved',
      type: 'discovery',
      source: 'git',
    }));

    const filtered = await store.searchLexical({
      query: '检索',
      projectId: 'project-alpha',
      status: 'active',
      type: 'decision',
      source: 'manual',
      limit: 10,
    });
    expect(filtered.map((hit) => hit.observation.id)).toEqual([8]);

    const allStatuses = await store.searchLexical({
      query: '检索',
      projectId: 'project-alpha',
      status: 'all',
      limit: 10,
    });
    expect(new Set(allStatuses.map((hit) => hit.observation.id))).toEqual(new Set([8, 10]));

    const beta = await store.searchLexical({
      query: '检索',
      projectId: 'project-beta',
      status: 'active',
      limit: 10,
    });
    expect(beta.map((hit) => hit.observation.id)).toEqual([9]);

    const limited = await store.searchLexical({ query: '检索', status: 'all', limit: 2 });
    expect(limited).toHaveLength(2);
    await expect(store.searchLexical({ query: '检索', projectId: [], limit: 10 })).resolves.toEqual([]);
  });

  it('keeps CJK results current across update, delete, and lazy queue syncing', async () => {
    await store.insert(observation({
      id: 11,
      title: '修复中文检索问题',
      narrative: '旧的中文检索实现。',
    }));
    const db = (store as any).db;

    const initial = await store.searchLexical({ query: '检索', projectId: 'project-alpha', limit: 10 });
    expect(initial.map((hit) => hit.observation.id)).toEqual([11]);
    expect(dirtyCount(db)).toBe(0);

    await store.update(observation({
      id: 11,
      title: '统一身份认证流程',
      narrative: '新的统一身份认证实现。',
      facts: ['认证'],
      filesModified: ['src/auth.ts'],
      concepts: ['认证'],
    }));
    expect(dirtyCount(db)).toBeGreaterThan(0);

    // A non-CJK query must not drain the lazy CJK queue.
    await store.searchLexical({ query: 'oauth2', projectId: 'project-alpha', limit: 10 });
    expect(dirtyCount(db)).toBeGreaterThan(0);

    await expect(store.searchLexical({ query: '检索', projectId: 'project-alpha', limit: 10 })).resolves.toEqual([]);
    expect(dirtyCount(db)).toBe(0);
    const updated = await store.searchLexical({ query: '认证', projectId: 'project-alpha', limit: 10 });
    expect(updated.map((hit) => hit.observation.id)).toEqual([11]);

    await store.remove(11);
    expect(dirtyCount(db)).toBeGreaterThan(0);
    await expect(store.searchLexical({ query: '认证', projectId: 'project-alpha', limit: 10 })).resolves.toEqual([]);
    expect(dirtyCount(db)).toBe(0);
  });

  it('rebuilds the companion CJK index from durable observations', async () => {
    await store.insert(observation({
      id: 12,
      title: '数据库中文检索重建',
      narrative: '重建后的索引应恢复中文检索。',
    }));
    const db = (store as any).db;

    const initial = await store.searchLexical({ query: '检索', projectId: 'project-alpha', limit: 10 });
    expect(initial.map((hit) => hit.observation.id)).toEqual([12]);

    db.exec("INSERT INTO observations_fts_cjk(observations_fts_cjk) VALUES ('delete-all')");
    await expect(store.searchLexical({ query: '检索', projectId: 'project-alpha', limit: 10 })).resolves.toEqual([]);

    await expect(store.rebuildLexicalIndex()).resolves.toBe(true);
    const rebuilt = await store.searchLexical({ query: '检索', projectId: 'project-alpha', limit: 10 });
    expect(rebuilt.map((hit) => hit.observation.id)).toEqual([12]);
  });

  it('ranks exact matches strictly above partial matches', async () => {
    await store.insert(observation({
      id: 13,
      title: '修复中文检索性能问题',
      narrative: '检索路径的性能已恢复。',
    }));
    await store.insert(observation({
      id: 14,
      title: '检索结果排序说明',
      narrative: '只包含检索这一个查询词。',
    }));

    const hits = await store.searchLexical({ query: '检索 性能', projectId: 'project-alpha', limit: 10 });
    expect(hits.map((hit) => hit.observation.id)).toEqual([13, 14]);
    expect(hits[0].score).toBeGreaterThan(hits[1].score);
  });

  it('processes dirty CJK rows in bounded sync batches', async () => {
    await store.insert(observation({ id: 15, title: '中文同步测试' }));
    const db = (store as any).db;

    expect(dirtyCount(db)).toBeGreaterThan(0);
    expect(syncCjkLexicalIndex(db)).toBeGreaterThanOrEqual(1);
    expect(dirtyCount(db)).toBe(0);
    expect(syncCjkLexicalIndex(db)).toBe(0);
  });
});

describe('initializeObservationLexicalIndex CJK shadow resilience', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-fts-cjk-init-'));
  });

  afterEach(() => {
    closeAllDatabases();
  });

  it('keeps the primary FTS index available when the CJK shadow fails to initialize', () => {
    const realDb = getDatabase(dataDir);
    let execCalls = 0;
    const failingCjk = {
      exec: (sql: string) => {
        execCalls++;
        if (sql.includes('observations_fts_cjk')) {
          throw Object.assign(new Error('no such tokenizer: unicode61'), { code: 'SQLITE_ERROR' });
        }
        return realDb.exec(sql);
      },
      prepare: (sql: string) => realDb.prepare(sql),
    };

    expect(initializeObservationLexicalIndex(failingCjk)).toBe(true);
    expect(isObservationLexicalIndexEnabled(failingCjk)).toBe(true);
    expect(execCalls).toBeGreaterThan(1);
  });
});

describe('SQLite CJK sync transaction fallback', () => {
  let dataDir: string;
  let store: SqliteBackend;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-fts-cjk-tx-'));
    store = new SqliteBackend();
    await store.init(dataDir);
  });

  afterEach(() => {
    store.close();
    closeAllDatabases();
  });

  it('falls back to explicit transactions when the handle has no transaction helper', async () => {
    await store.insert(observation({
      id: 20,
      title: '无事务助手中文检索',
      narrative: '降级事务路径也能同步。',
    }));
    const realDb = (store as any).db;
    const handle = {
      exec: (sql: string) => realDb.exec(sql),
      prepare: (sql: string) => realDb.prepare(sql),
    };

    expect(initializeObservationLexicalIndex(handle)).toBe(true);
    const hits = searchObservationLexically(handle, {
      query: '中文检索',
      projectId: 'project-alpha',
      limit: 10,
    });
    expect(hits.map((hit) => Number(hit.row.id))).toEqual([20]);
  });
});
