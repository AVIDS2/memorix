import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';
import { SqliteBackend } from '../../src/store/sqlite-store.js';
import { initializeObservationLexicalIndex, isObservationLexicalIndexEnabled } from '../../src/store/sqlite-fts.js';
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

describe('SQLite persistent lexical index', () => {
  let dataDir: string;
  let store: SqliteBackend;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-fts-'));
    store = new SqliteBackend();
    await store.init(dataDir);
  });

  afterEach(() => {
    store.close();
    closeAllDatabases();
  });

  it('keeps lexical results current across insert, update, and delete', async () => {
    await store.insert(observation());
    expect(store.hasLexicalIndex()).toBe(true);

    await expect(store.searchLexical({ query: 'oauth2 refresh', projectId: 'project-alpha', limit: 10 }))
      .resolves.toEqual([expect.objectContaining({ observation: expect.objectContaining({ id: 1 }) })]);

    const updated = observation({
      title: 'SAML session expires on idle timeout',
      narrative: 'SAML sessions expire after a bounded idle period.',
      facts: ['provider=sso', 'timeout=idle'],
      filesModified: ['src/auth/saml-session.ts'],
      concepts: ['saml', 'session'],
    });
    await store.update(updated);
    await expect(store.searchLexical({ query: 'oauth2 refresh', projectId: 'project-alpha', limit: 10 }))
      .resolves.toEqual([]);
    await expect(store.searchLexical({ query: 'SAML idle', projectId: 'project-alpha', limit: 10 }))
      .resolves.toEqual([expect.objectContaining({ observation: expect.objectContaining({ title: updated.title }) })]);

    await store.remove(1);
    await expect(store.searchLexical({ query: 'SAML idle', projectId: 'project-alpha', limit: 10 }))
      .resolves.toEqual([]);
  });

  it('returns bounded candidates without materializing the full corpus', async () => {
    await store.insert(observation());
    const loadAll = vi.spyOn(store, 'loadAll');

    const results = await store.searchLexical({
      query: 'oauth2',
      projectId: 'project-alpha',
      limit: 1,
    });

    expect(results).toHaveLength(1);
    expect(loadAll).not.toHaveBeenCalled();
  });

  it('selects hook captures before the limit and ignores the dates without capturesOnly', async () => {
    const capture = observation({
      title: 'oauth2', createdAt: '2026-01-01T00:00:00.000Z', visibility: 'personal', sourceDetail: 'hook',
      createdByAgentId: `hook:${'0a'.repeat(12)}`, admissionState: 'candidate', sharedWithAgentIds: [], topicKey: '',
    });
    await store.insert(capture);
    const others: Array<Partial<Observation>> = [
      { createdByAgentId: `hook:${'0A'.repeat(12)}` }, { sharedWithAgentIds: ['agent'] }, { visibility: 'project' },
      { topicKey: 'oauth2/topic1' }, { admissionState: 'qualified' }, { sourceDetail: 'explicit' },
    ];
    for (const [index, change] of others.entries()) {
      await store.insert({ ...capture, id: index + 2, createdAt: '2026-02-01T00:00:00.000Z', ...change });
    }

    const filter = { projectId: 'project-alpha', limit: 1, capturesOnly: true };
    const search = async (options: object) => (await store.searchLexical({ query: 'oauth2', ...options })).map((hit) => hit.observation.id);
    const browse = async (options: object) => (await store.listRecent(options)).map((row) => row.id);
    for (const read of [search, browse]) {
      expect(await read(filter)).toEqual([1]);
      expect(await read({ ...filter, since: '2026-01-02' })).toEqual([]);
      expect(await read({ ...filter, since: 'not a date' })).toEqual([1]);
      expect(await read({ projectId: 'project-alpha', limit: 10, until: '2020-01-01' })).toHaveLength(7);
    }
  });

  it('starts capture searches from the full-text match', async () => {
    await store.insert(observation());
    const db = (store as any).db;
    const prepare = vi.spyOn(db, 'prepare');
    for (const query of ['oauth2', 'oauth2/topic1', '登录会话缓存']) {
      await store.searchLexical({ query, projectId: 'project-alpha', limit: 10, capturesOnly: true });
    }
    const statements = [...new Set(prepare.mock.calls.map(([sql]) => String(sql)))].filter((sql) => /_fts\w* MATCH/.test(sql));
    prepare.mockRestore();

    expect(statements.length).toBeGreaterThan(1);
    for (const sql of statements) {
      const values = Array.from(sql.matchAll(/\?/g), () => 'x');
      const [first] = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values) as Array<{ detail: string }>;
      expect(first.detail, sql).toMatch(/^SCAN observations\w*_fts\w* VIRTUAL TABLE/);
    }
  });

  it('rebuilds a stale derived index from durable observations', async () => {
    await store.insert(observation());
    const db = (store as any).db;
    db.exec("DELETE FROM observations_fts");
    await expect(store.searchLexical({ query: 'oauth2', projectId: 'project-alpha', limit: 10 }))
      .resolves.toEqual([]);

    await expect(store.rebuildLexicalIndex()).resolves.toBe(true);
    await expect(store.searchLexical({ query: 'oauth2', projectId: 'project-alpha', limit: 10 }))
      .resolves.toEqual([expect.objectContaining({ observation: expect.objectContaining({ id: 1 }) })]);
  });

  it('handles punctuation-heavy identifiers as data, not FTS operators', async () => {
    await store.insert(observation({ title: 'Fix requests.header-map v2', narrative: 'Keep requests.header-map compatible with read-only mappings.' }));

    const results = await store.searchLexical({
      query: 'requests.header-map',
      projectId: 'project-alpha',
      limit: 10,
    });

    expect(results[0]?.observation.title).toContain('requests.header-map');
  });

  it('handles colon-prefixed and hyphenated issue tokens as data', async () => {
    await store.insert(observation({
      title: 'bug:fixed db-preflight',
      narrative: 'The db-preflight check confirms the bug is fixed.',
    }));

    await expect(store.searchLexical({ query: 'bug:fixed', projectId: 'project-alpha', limit: 10 }))
      .resolves.toEqual([expect.objectContaining({ observation: expect.objectContaining({ id: 1 }) })]);
    await expect(store.searchLexical({ query: 'db-preflight', projectId: 'project-alpha', limit: 10 }))
      .resolves.toEqual([expect.objectContaining({ observation: expect.objectContaining({ id: 1 }) })]);
  });

  it('searches topic keys containing numeric identifiers without matching neighboring numbers', async () => {
    await store.insert(observation({
      id: 20,
      title: '阶段 1/5 · 跨窗口日常记忆与工作交接验收',
      narrative: 'Validate retrieval across windows and carry over daily work.',
      topicKey: 'workflow/engineering-round27',
    }));
    await store.insert(observation({
      id: 21,
      title: 'Round 20 adaptive retrieval',
      narrative: 'Older retrieval tuning notes.',
      topicKey: 'workflow/engineering-round20',
    }));

    const byIdentifier = await store.searchLexical({
      query: 'round27',
      projectId: 'project-alpha',
      limit: 10,
    });
    expect(byIdentifier.map((hit) => hit.observation.id)).toContain(20);
    expect(byIdentifier.map((hit) => hit.observation.id)).not.toContain(21);

    const mixed = await store.searchLexical({
      query: '阶段 1 工作交接 round27',
      projectId: 'project-alpha',
      limit: 10,
    });
    expect(mixed.map((hit) => hit.observation.id)).toContain(20);
    expect(mixed.map((hit) => hit.observation.id)).not.toContain(21);
    await expect(store.searchLexical({
      query: '阶段 1 工作交接 round92',
      projectId: 'project-alpha',
      limit: 10,
    })).resolves.toEqual([]);
    const updated = observation({
      id: 20,
      title: '阶段 1/5 · 跨窗口日常记忆与工作交接验收',
      narrative: 'Verify retrieval and work handoff across windows.',
      topicKey: 'workflow/engineering-round92',
    });
    await store.update(updated);
    await expect(store.searchLexical({ query: 'round27', projectId: 'project-alpha', limit: 10 }))
      .resolves.toEqual([]);
    await expect(store.searchLexical({ query: 'round92', projectId: 'project-alpha', limit: 10 }))
      .resolves.toEqual([expect.objectContaining({ observation: expect.objectContaining({ id: 20 }) })]);
    await store.remove(20);
    await expect(store.searchLexical({ query: 'round92', projectId: 'project-alpha', limit: 10 }))
      .resolves.toEqual([]);
    await expect(store.searchLexical({ query: 'unrelated nebula', projectId: 'project-alpha', limit: 10 }))
      .resolves.toEqual([]);
  });
});

describe('initializeObservationLexicalIndex under contention', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-fts-init-'));
  });

  afterEach(() => {
    closeAllDatabases();
  });

  it('retries a transient cross-process BUSY instead of permanently disabling FTS5', () => {
    const realDb = getDatabase(dataDir); // real schema, including a working FTS5 index
    let execCalls = 0;
    const flaky = {
      exec: (sql: string) => {
        execCalls++;
        if (execCalls === 1) throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
        return realDb.exec(sql);
      },
      prepare: (sql: string) => realDb.prepare(sql),
    };

    expect(initializeObservationLexicalIndex(flaky)).toBe(true);
    expect(execCalls).toBeGreaterThan(1);
    expect(isObservationLexicalIndexEnabled(flaky)).toBe(true);
  });

  it('rolls back first topic-key index creation when the initial backfill fails', () => {
    const realDb = getDatabase(dataDir);
    realDb.exec(`
      DROP TRIGGER IF EXISTS observations_topic_fts_ai;
      DROP TRIGGER IF EXISTS observations_topic_fts_ad;
      DROP TRIGGER IF EXISTS observations_topic_fts_au;
      DROP TABLE IF EXISTS observations_topic_fts;
    `);
    const failingBackfill = {
      exec: (sql: string) => {
        if (sql.includes('observations_topic_fts') && sql.includes("VALUES ('rebuild')")) {
          throw Object.assign(new Error('database is locked during topic backfill'), { code: 'SQLITE_BUSY' });
        }
        return realDb.exec(sql);
      },
      prepare: (sql: string) => realDb.prepare(sql),
      transaction: (run: () => number) => realDb.transaction(run),
    };

    expect(initializeObservationLexicalIndex(failingBackfill)).toBe(true);
    expect(realDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='observations_topic_fts'").get())
      .toBeUndefined();
    expect(realDb.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='trigger' AND name LIKE 'observations_topic_fts_%'").get()?.count)
      .toBe(0);
  });

  it('does not retry a non-transient failure, and caches it as unavailable', () => {
    const realDb = getDatabase(dataDir);
    let execCalls = 0;
    const broken = {
      exec: (sql: string) => {
        execCalls++;
        throw Object.assign(new Error('database disk image is malformed'), { code: 'SQLITE_CORRUPT' });
      },
      prepare: (sql: string) => realDb.prepare(sql),
    };

    expect(initializeObservationLexicalIndex(broken)).toBe(false);
    expect(execCalls).toBe(1);
    expect(isObservationLexicalIndexEnabled(broken)).toBe(false);
  });

  it('gives up after exhausting retries on sustained BUSY, without throwing', () => {
    const realDb = getDatabase(dataDir);
    let execCalls = 0;
    const alwaysBusy = {
      exec: (sql: string) => {
        execCalls++;
        throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
      },
      prepare: (sql: string) => realDb.prepare(sql),
    };

    expect(() => initializeObservationLexicalIndex(alwaysBusy)).not.toThrow();
    expect(initializeObservationLexicalIndex(alwaysBusy)).toBe(false);
    expect(execCalls).toBeGreaterThan(1);
  });
});
