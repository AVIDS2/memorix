import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { visibleSnapshot } from '../../src/server/remote-project-reader.js';
import { bindRead, rankedPage } from '../../src/server/remote-read-access.js';
import { searchSnapshot } from '../../src/search/snapshot-search.js';

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE observations (
    id INTEGER PRIMARY KEY, projectId TEXT, entityName TEXT, topicKey TEXT,
    title TEXT, narrative TEXT, revisionCount INTEGER, status TEXT,
    supersededBy INTEGER, visibility TEXT, sharedWithAgentIds TEXT,
    admissionState TEXT, valueCategory TEXT, validFrom TEXT, validUntil TEXT
  )`);
  const insert = db.prepare('INSERT INTO observations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const add = (id: number, title: string, narrative: string, project = 'org/repo', visibility = 'project') =>
    insert.run(id, project, 'entity', null, title, narrative, 1, 'active', null, visibility, null, 'qualified', null, null, null);
  for (let i = 1; i <= 1000; i++) add(i, '常规记录', '普通内容，供日常查看。\n第二行记录。');
  add(1001, 'needle 青岚', '已审核');
  add(1002, 'ＮＥＥＤＬＥ', '全角字符');
  add(1003, 'needle', 'restricted', 'org/repo', 'personal');
  add(1004, 'needle', 'other project', 'other/repo');
  add(1005, 'legacy', 'token=abcdef123456');
});
afterEach(() => db.close());

it('returns only conservative keyword candidates across the SQLite boundary', () => {
  let returned = 0;
  const tracked = {
    prepare(sql: string) {
      const statement = db.prepare(sql);
      if (!sql.includes('FROM observations')) return statement;
      return {
        get: statement.get.bind(statement),
        *iterate(...args: Parameters<typeof statement.iterate>) {
          for (const row of statement.iterate(...args)) { returned++; yield row; }
        },
      };
    },
  } as unknown as DatabaseSync;
  const selected = [...visibleSnapshot(tracked, 'org/repo', ['needle'])];
  expect(selected.map(row => row.id)).toEqual([1002, 1001]);
  expect(returned).toBeLessThan(20);
});

const indexSql = readFileSync(new URL('../../scripts/index-remote-snapshot.sql', import.meta.url), 'utf8');

it('uses trigram postings for older body matches and invalidates them on edits', async () => {
  db.exec("PRAGMA trusted_schema=OFF; UPDATE observations SET title='routine ' || id WHERE id<=1000");
  db.exec("UPDATE observations SET narrative='prefixROUTINEsuffix' WHERE id=1");
  db.exec("UPDATE observations SET narrative='ＲＯＵＴＩＮＥ' WHERE id=2");
  db.exec("UPDATE observations SET narrative='routine', visibility='personal' WHERE id=3");
  db.exec(indexSql);
  const prepared: string[] = [];
  const tracked = { prepare(sql: string) { prepared.push(sql); return db.prepare(sql); } } as DatabaseSync;
  const search = async () => {
    prepared.length = 0;
    const options = { projectId: 'org/repo', query: 'routine', mode: 'keyword' as const, quality: 'fast' as const, limit: 5,
      documents: () => visibleSnapshot(db, 'org/repo') };
    const page = await searchSnapshot({ ...options, keywordDocuments: (tokens, limit) =>
      visibleSnapshot(tracked, 'org/repo', tokens, limit) });
    expect(page).toEqual(await searchSnapshot(options));
    return page.entries.map(row => row.id);
  };
  expect(await search()).toEqual([2, 1, 1000, 999, 998]);
  expect(prepared.some(sql => sql.includes('remote_body_v1 MATCH'))).toBe(true);
  expect(prepared.some(sql => sql.includes('id < ?') && sql.includes('instr(lower(narrative)'))).toBe(false);
  db.exec("UPDATE observations SET narrative='routine' WHERE id=4");
  expect(await search()).toEqual([4, 2, 1, 1000, 999]);
  expect(prepared.some(sql => sql.includes('remote_body_v1 MATCH'))).toBe(false);
});

it.each(['DELETE FROM observations WHERE id=1', 'INSERT INTO observations(id) VALUES(2000)'])(
  'disables the offline index on %s', statement => {
    db.exec(indexSql);
    db.exec(statement);
    expect(db.prepare('SELECT generation FROM remote_body_ready_v1').get()).toBeUndefined();
  },
);

it('ignores stale postings after dropping and restoring a write guard', async () => {
  db.exec("UPDATE observations SET title='routine ' || id WHERE id<=1000");
  db.exec(indexSql);
  const guard = db.prepare("SELECT sql FROM sqlite_schema WHERE name='remote_body_v1_au'").get()!;
  db.exec("DROP TRIGGER remote_body_v1_au; UPDATE observations SET narrative='routine' WHERE id=1");
  db.exec(String(guard.sql));
  const page = await searchSnapshot({
    projectId: 'org/repo', query: 'routine', mode: 'keyword', quality: 'fast', limit: 5,
    documents: () => visibleSnapshot(db, 'org/repo'),
    keywordDocuments: (tokens, limit) => visibleSnapshot(db, 'org/repo', tokens, limit),
  });
  expect(page.entries[0].id).toBe(1);
});

it('falls back without truncation when the uncertain posting list is large', () => {
  db.exec("UPDATE observations SET title='routine', narrative='🌱' WHERE id<=1000");
  db.exec("UPDATE observations SET narrative='routine' WHERE id=1");
  db.exec(indexSql);
  const candidates = [...visibleSnapshot(db, 'org/repo', ['routine'], 5)];
  expect(candidates.at(-1)?.id).toBe(1);
  expect(candidates.length).toBeGreaterThan(256);
});

it('skips later title ties but preserves an older, stronger visible result', async () => {
  db.exec("UPDATE observations SET title='routine ' || id WHERE id <= 1000");
  db.exec("UPDATE observations SET narrative='ＲＯＵＴＩＮＥ' WHERE id=1");
  db.exec("UPDATE observations SET visibility='personal' WHERE id=1000");
  db.exec("UPDATE observations SET admissionState='candidate' WHERE id=999");
  db.exec("UPDATE observations SET validUntil='2000-01-01' WHERE id=998");
  db.exec("UPDATE observations SET validFrom='2999-01-01' WHERE id=997");
  db.exec("UPDATE observations SET narrative='routine', visibility='personal' WHERE id=2");
  const options = {
    projectId: 'org/repo', query: 'routine', mode: 'keyword' as const, quality: 'fast' as const, limit: 5,
    documents: () => visibleSnapshot(db, 'org/repo'),
  };
  const full = await searchSnapshot(options);
  let visited = 0;
  const result = await searchSnapshot({ ...options, keywordDocuments: function* (tokens, titleLimit) {
    for (const doc of visibleSnapshot(db, 'org/repo', tokens, titleLimit)) { visited++; yield doc; }
  } });
  expect(result).toEqual(full);
  expect(result.entries.map(row => row.id)).toEqual([1, 996, 995, 994, 993]);
  expect(visited).toBeLessThan(20);
});

it('releases both SQLite cursors after older matches fill the maximum-score window', async () => {
  db.exec("UPDATE observations SET title='routine' WHERE id <= 1000");
  db.exec("UPDATE observations SET narrative='routine' WHERE id BETWEEN 800 AND 810");
  const result = await searchSnapshot({
    projectId: 'org/repo', query: 'routine', mode: 'keyword', quality: 'fast', limit: 5,
    documents: () => visibleSnapshot(db, 'org/repo'),
    keywordDocuments: (tokens, limit) => visibleSnapshot(db, 'org/repo', tokens, limit),
  });
  expect(result.entries.map(row => row.id)).toEqual([810, 809, 808, 807, 806]);
  db.exec('DROP TABLE observations');
});

it('closes the iterator once the first page has unbeatable scores', async () => {
  let visited = 0;
  let closed = false;
  const result = await searchSnapshot({
    projectId: 'org/repo', query: 'routine', mode: 'keyword', quality: 'fast', limit: 5,
    documents: function* () {
      try {
        for (let id = 1000; id > 0; id--) {
          visited++;
          yield { id, projectId: 'org/repo', title: 'routine', narrative: 'routine' };
        }
      } finally { closed = true; }
    },
  });
  expect(result.entries.map(row => row.id)).toEqual([1000, 999, 998, 997, 996]);
  expect(visited).toBe(5);
  expect(closed).toBe(true);
});

it('falls back to the full view for dense matches without dropping rare rows', () => {
  const all = [...visibleSnapshot(db, 'org/repo')];
  expect([...visibleSnapshot(db, 'org/repo', ['常规'])]).toEqual(all);
});

it('preserves ranked results for Unicode, redaction, empty matches and restricted rows', async () => {
  for (const [query, needles] of [
    ['needle', ['needle']],
    ['青岚', ['青岚']],
    ['ＮＥＥＤＬＥ', ['needle']],
    ['redacted', ['redacted']],
    ['absent', ['absent']],
    ['，', []],
  ] as const) {
    const options = {
      projectId: 'org/repo', query, mode: 'keyword' as const, quality: 'fast' as const, limit: 5,
    };
    const full = await searchSnapshot({ ...options, documents: () => visibleSnapshot(db, 'org/repo') });
    const filtered = await searchSnapshot({ ...options,
      documents: () => visibleSnapshot(db, 'org/repo', needles),
    });
    expect(filtered).toEqual(full);
  }
});

it('retains matches introduced by Unicode normalization and credential redaction', async () => {
  const insert = db.prepare('INSERT INTO observations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const add = (id: number, title: string) =>
    insert.run(id, 'org/repo', 'entity', null, title, 'body', 1, 'active', null, 'project', null, 'qualified', null, null, null);
  add(1010, 'Ｆｏｏ，Ｂａｒ');
  add(1011, 'ﬁle');
  add(1012, '豈');
  add(1013, 'Cafe\u0301');
  add(1014, 'before\0needle');
  add(1015, 'token=abcdef123456 suffix');
  // Node 22 can truncate SQLite TEXT at NUL even though SQLite stores the suffix.
  // Require the SQL filter to pass the row on both drivers, then compare scoring
  // with the text the unfiltered reader actually receives.
  const stored = db.prepare('SELECT title, hex(title) AS bytes FROM observations WHERE id = 1014').get()!;
  expect(stored.bytes).toBe('6265666F7265006E6565646C65');
  expect(['before', 'before\0needle']).toContain(stored.title);
  expect([...visibleSnapshot(db, 'org/repo', ['needle'])].some(row => row.id === 1014)).toBe(true);
  for (const [query, tokens, id] of [
    ['foo', ['foo'], 1010], ['bar', ['bar'], 1010], ['file', ['file'], 1011],
    ['豈', ['豈'], 1012], ['café', ['café'], 1013], ['needle', ['needle'], 1014],
    ['acted', ['acted'], 1015], ['redacted] suffix', ['redacted', 'suffix'], 1015],
  ] as const) {
    const options = { projectId: 'org/repo', query, mode: 'keyword' as const, quality: 'fast' as const, limit: 5 };
    const full = await searchSnapshot({ ...options, documents: () => visibleSnapshot(db, 'org/repo') });
    const filtered = await searchSnapshot({ ...options, documents: () => visibleSnapshot(db, 'org/repo'),
      keywordDocuments: () => visibleSnapshot(db, 'org/repo', tokens) });
    expect(full.entries.some(row => row.id === id)).toBe(id !== 1014 || stored.title === 'before\0needle');
    expect(filtered).toEqual(full);
  }
});

it('uses the candidate view only for fast keyword searches with a phrase token', async () => {
  const insert = db.prepare('INSERT INTO observations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  insert.run(1010, 'org/repo', 'entity', null, '！', 'body', 1, 'active', null, 'project', null, 'qualified', null, null, null);
  let candidates = 0, full = 0;
  const options = {
    projectId: 'org/repo', query: 'needle', mode: 'keyword' as const, quality: 'fast' as const, limit: 5,
    documents: () => { full++; return visibleSnapshot(db, 'org/repo'); },
    keywordDocuments: (tokens: readonly string[]) => { candidates++; return visibleSnapshot(db, 'org/repo', tokens); },
  };
  await searchSnapshot(options);
  expect([candidates, full]).toEqual([1, 0]);
  const punctuation = await searchSnapshot({ ...options, query: '!' });
  expect(punctuation.entries.map(row => row.id)).toEqual([1010]);
  await searchSnapshot({ ...options, quality: 'balanced' });
  await searchSnapshot({ ...options, mode: 'hybrid' });
  expect([candidates, full]).toEqual([1, 3]);
});

it('routes fast keyword requests through the authorized snapshot and observes revocation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memorix-keyword-snapshot-'));
  const origin = 'https://example.org/org/repo';
  const paths = { dataDir: root, accessDir: root };
  try {
    db.prepare('VACUUM INTO ?').run(join(root, 'memorix.db'));
    const projects = new DatabaseSync(join(root, 'remote-projects.sqlite'));
    try {
      projects.exec('CREATE TABLE projects (origin TEXT, account_id TEXT, project_id TEXT)');
      projects.prepare('INSERT INTO projects VALUES (?, ?, ?)').run(origin, 'account', 'org/repo');
    } finally { projects.close(); }
    const devices = new DatabaseSync(join(root, 'remote-devices.sqlite'));
    try {
      devices.exec('CREATE TABLE devices (account_id TEXT, device_id TEXT, digest TEXT); CREATE TABLE grants (account_id TEXT, device_id TEXT, origin TEXT, project_id TEXT, access TEXT)');
      devices.prepare('INSERT INTO devices VALUES (?, ?, ?)').run('account', 'device', createHash('sha256').update('secret').digest('hex'));
      devices.prepare('INSERT INTO grants VALUES (?, ?, ?, ?, ?)').run('account', 'device', origin, 'org/repo', 'read');
      const bound = bindRead(paths, 'secret', origin)!;
      const input = { query: '青岚', quality: 'fast' as const, mode: 'keyword' as const, limit: 5 };
      const page = await rankedPage(paths, bound, input);
      expect(page?.data.map(row => row.id)).toEqual([1001]);
      devices.exec('DELETE FROM grants');
      expect(await rankedPage(paths, bound, input)).toBeNull();
    } finally { devices.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
