import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { SqliteBackend } from '../../src/store/sqlite-store.js';
import {
  initializeObservationLexicalIndex,
  isObservationLexicalIndexEnabled,
  searchObservationLexically,
  syncCjkLexicalIndex,
} from '../../src/store/sqlite-fts.js';
import type { Observation } from '../../src/types.js';

function observation(overrides: Partial<Observation> = {}): Observation {
  return {
    id: 1,
    entityName: 'api-client',
    type: 'discovery',
    title: '配置 throttle 限流',
    narrative: 'Baseline observation for lexical search.',
    facts: [],
    filesModified: [],
    concepts: [],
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

/**
 * A db handle on the same underlying data whose CJK shadow index cannot be
 * initialized, so searchObservationLexically follows the pre-change
 * primary-index-only path.
 */
function createCjkUnavailableDb(realDb: any): any {
  return {
    exec: (sql: string) => {
      if (sql.includes('observations_fts_cjk')) {
        throw Object.assign(new Error('no such tokenizer: unicode61'), { code: 'SQLITE_ERROR' });
      }
      return realDb.exec(sql);
    },
    prepare: (sql: string) => realDb.prepare(sql),
  };
}

describe('SQLite FTS ASCII terms adjacent to CJK', () => {
  let dataDir: string;
  let store: SqliteBackend;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-fts-ascii-cjk-'));
    store = new SqliteBackend();
    await store.init(dataDir);
  });

  afterEach(() => {
    store.close();
    closeAllDatabases();
  });

  it('supplements synced shadow entries without draining the CJK queue', async () => {
    await store.insert(observation({ id: 1, title: '配置 throttle 限流', narrative: 'space separated baseline' }));
    await store.insert(observation({ id: 2, title: '开启throttle限流', narrative: 'adjacent on both sides' }));
    await store.insert(observation({ id: 3, title: '服务throttle', narrative: 'adjacent on the left' }));
    await store.insert(observation({ id: 4, title: 'throttle限流', narrative: 'adjacent on the right' }));
    const db = (store as any).db;
    const dirtyBefore = dirtyCount(db);
    expect(dirtyBefore).toBe(4);

    const lazy = await store.searchLexical({ query: 'throttle', projectId: 'project-alpha', limit: 10 });
    expect(lazy.map((hit) => hit.observation.id)).toEqual([1]);
    expect(dirtyCount(db)).toBe(dirtyBefore);

    expect(syncCjkLexicalIndex(db)).toBe(4);
    expect(dirtyCount(db)).toBe(0);
    const synced = await store.searchLexical({ query: 'throttle', projectId: 'project-alpha', limit: 10 });
    expect(synced).toHaveLength(4);
    expect(synced[0].observation.id).toBe(1);
    expect(new Set(synced.map((hit) => hit.observation.id))).toEqual(new Set([1, 2, 3, 4]));
    expect(dirtyCount(db)).toBe(0);
  });

  it('keeps the primary-index prefix ids and scores unchanged on the same data', async () => {
    await store.insert(observation({ id: 21, title: 'throttle alpha', narrative: 'first spaced baseline' }));
    await store.insert(observation({ id: 22, title: 'throttle beta throttle', narrative: 'second spaced baseline' }));
    await store.insert(observation({ id: 23, title: '开启throttle限流', narrative: 'adjacent supplement' }));
    const db = (store as any).db;
    expect(syncCjkLexicalIndex(db)).toBe(3);

    const legacyDb = createCjkUnavailableDb(db);
    expect(initializeObservationLexicalIndex(legacyDb)).toBe(true);
    expect(isObservationLexicalIndexEnabled(legacyDb)).toBe(true);
    const baseline = searchObservationLexically(legacyDb, {
      query: 'throttle',
      projectId: 'project-alpha',
      limit: 10,
    });
    const baselineIds = baseline.map((hit) => Number(hit.row.id));
    expect(new Set(baselineIds)).toEqual(new Set([21, 22]));

    const hits = searchObservationLexically(db, {
      query: 'throttle',
      projectId: 'project-alpha',
      limit: 10,
    });
    expect(hits.map((hit) => Number(hit.row.id))).toEqual([...baselineIds, 23]);

    const primaryPrefix = hits.slice(0, baseline.length);
    expect(primaryPrefix.map((hit) => Number(hit.row.id))).toEqual(baselineIds);
    primaryPrefix.forEach((hit, index) => {
      expect(hit.score).toBe(baseline[index].score);
    });

    const shadowRow = (db.prepare(`
      SELECT rowid, -bm25(observations_fts_cjk, 2.0, 4.0, 1.0, 0.7, 0.5, 1.5, 0.5) AS lexical_score
      FROM observations_fts_cjk
      WHERE observations_fts_cjk MATCH ?
      ORDER BY rowid
    `).all('"throttle"') as Array<Record<string, unknown>>).find((row) => Number(row.rowid) === 23);
    expect(shadowRow).toBeDefined();
    expect(hits[baseline.length].score).toBe(Math.max(0, Number(shadowRow?.lexical_score ?? 0)));

    const limited = await store.searchLexical({ query: 'throttle', projectId: 'project-alpha', limit: 2 });
    expect(limited.map((hit) => hit.observation.id)).toEqual(baselineIds);
  });

  it('does not surface stale shadow entries for pending dirty updates', async () => {
    await store.insert(observation({ id: 51, title: '开启throttle限流', narrative: 'old term' }));
    const db = (store as any).db;
    expect(syncCjkLexicalIndex(db)).toBe(1);
    expect(dirtyCount(db)).toBe(0);

    await store.update(observation({ id: 51, title: '开启snapshot限流', narrative: 'new term replaced' }));
    expect(dirtyCount(db)).toBe(1);

    const stale = await store.searchLexical({ query: 'throttle', projectId: 'project-alpha', limit: 10 });
    expect(stale).toEqual([]);
    expect(dirtyCount(db)).toBe(1);

    const pending = await store.searchLexical({ query: 'snapshot', projectId: 'project-alpha', limit: 10 });
    expect(pending).toEqual([]);
    expect(dirtyCount(db)).toBe(1);

    expect(syncCjkLexicalIndex(db)).toBe(1);
    expect(dirtyCount(db)).toBe(0);
    const fresh = await store.searchLexical({ query: 'snapshot', projectId: 'project-alpha', limit: 10 });
    expect(fresh.map((hit) => hit.observation.id)).toEqual([51]);
    const replaced = await store.searchLexical({ query: 'throttle', projectId: 'project-alpha', limit: 10 });
    expect(replaced).toEqual([]);
  });

  it('applies scope filters, skips deleted shadow entries, and dedupes at a single remaining slot', async () => {
    const base = {
      title: '开启throttle限流',
      narrative: 'adjacent supplement candidate',
      projectId: 'project-alpha',
      status: 'active' as const,
      type: 'discovery' as const,
      source: 'agent' as const,
    };
    await store.insert(observation({ ...base, id: 61, title: 'throttle primary one', narrative: 'primary match' }));
    await store.insert(observation({ ...base, id: 62, narrative: 'supplement candidate one' }));
    await store.insert(observation({ ...base, id: 63, projectId: 'project-beta' }));
    await store.insert(observation({ ...base, id: 64, status: 'resolved' }));
    await store.insert(observation({ ...base, id: 65, type: 'decision' }));
    await store.insert(observation({ ...base, id: 66, source: 'git' }));
    await store.insert(observation({ ...base, id: 67, narrative: 'deleted shadow candidate' }));
    await store.insert(observation({ ...base, id: 68, narrative: 'supplement candidate two' }));
    const db = (store as any).db;
    expect(syncCjkLexicalIndex(db)).toBe(8);
    expect(dirtyCount(db)).toBe(0);

    await store.remove(67);
    expect(dirtyCount(db)).toBe(1);

    const filters = {
      query: 'throttle',
      projectId: 'project-alpha',
      status: 'active' as const,
      type: 'discovery',
      source: 'agent',
    };
    const all = await store.searchLexical({ ...filters, limit: 10 });
    expect(all.map((hit) => hit.observation.id)[0]).toBe(61);
    expect(all).toHaveLength(3);
    expect(new Set(all.slice(1).map((hit) => hit.observation.id))).toEqual(new Set([62, 68]));
    expect(dirtyCount(db)).toBe(1);

    const truncated = await store.searchLexical({ ...filters, limit: 2 });
    expect(truncated.map((hit) => hit.observation.id)).toEqual(
      all.slice(0, 2).map((hit) => hit.observation.id),
    );
    expect(new Set(truncated.map((hit) => hit.observation.id)).size).toBe(2);
    expect(truncated[0].observation.id).toBe(61);

    expect(syncCjkLexicalIndex(db)).toBe(1);
    expect(dirtyCount(db)).toBe(0);
    const afterSync = await store.searchLexical({ ...filters, limit: 10 });
    expect(afterSync.map((hit) => hit.observation.id)[0]).toBe(61);
    expect(afterSync).toHaveLength(3);
    expect(new Set(afterSync.slice(1).map((hit) => hit.observation.id))).toEqual(new Set([62, 68]));
  });

  it('preserves ASCII word boundaries for synced shadow tokens', async () => {
    await store.insert(observation({ id: 31, title: '开启throttles限流', narrative: 'plural suffix' }));
    await store.insert(observation({ id: 32, title: 'xthrottley', narrative: 'longer token' }));
    await store.insert(observation({ id: 33, title: 'throttle2', narrative: 'digit suffix' }));
    await store.insert(observation({ id: 34, title: '开启 athrottle 限流', narrative: 'prefixed token' }));
    await store.insert(observation({ id: 35, title: '部署 throttle 网关', narrative: 'exact token' }));
    await store.insert(observation({ id: 36, title: '开启throttle限流', narrative: 'exact adjacent token' }));
    const db = (store as any).db;
    expect(dirtyCount(db)).toBe(6);

    const pending = await store.searchLexical({ query: 'throttle', projectId: 'project-alpha', limit: 10 });
    expect(pending.map((hit) => hit.observation.id)).toEqual([35]);
    expect(dirtyCount(db)).toBe(6);

    expect(syncCjkLexicalIndex(db)).toBe(6);
    expect(dirtyCount(db)).toBe(0);
    const synced = await store.searchLexical({ query: 'throttle', projectId: 'project-alpha', limit: 10 });
    expect(synced.map((hit) => hit.observation.id)).toEqual([35, 36]);
  });

  it('keeps primary-index behavior when the CJK shadow index is unavailable', async () => {
    await store.insert(observation({ id: 41, title: '配置 throttle 限流', narrative: 'space separated baseline' }));
    await store.insert(observation({ id: 42, title: '开启throttle限流', narrative: 'adjacent token' }));
    const realDb = (store as any).db;
    const failingCjk = createCjkUnavailableDb(realDb);

    expect(initializeObservationLexicalIndex(failingCjk)).toBe(true);
    expect(isObservationLexicalIndexEnabled(failingCjk)).toBe(true);
    const before = dirtyCount(realDb);
    expect(before).toBe(2);
    const hits = searchObservationLexically(failingCjk, {
      query: 'throttle',
      projectId: 'project-alpha',
      limit: 10,
    });
    expect(hits.map((hit) => Number(hit.row.id))).toEqual([41]);
    expect(dirtyCount(realDb)).toBe(before);
  });
});
