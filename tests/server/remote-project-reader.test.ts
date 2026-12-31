import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { readProjectPage } from '../../src/server/remote-project-reader.js';

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE observations (
      id INTEGER PRIMARY KEY, projectId TEXT, entityName TEXT, topicKey TEXT,
      title TEXT, narrative TEXT, revisionCount INTEGER, status TEXT,
      supersededBy INTEGER, visibility TEXT, sharedWithAgentIds TEXT,
      admissionState TEXT, valueCategory TEXT, validFrom TEXT, validUntil TEXT
    )
  `);
  const insert = db.prepare(`INSERT INTO observations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const base = ['org/repo', 'forest', 'topic', '青岚 forest', 'token=abcdef123456', 2, 'active',
    null, 'project', null, 'qualified', null, null, null] as const;
  const changes: Record<string, string | number | null>[] = [
    {}, { projectId: 'other/repo' }, { status: 'resolved' }, { supersededBy: 1 },
    { visibility: 'personal' }, { visibility: 'team' }, { visibility: 'unknown' },
    { sharedWithAgentIds: '["peer"]' }, { sharedWithAgentIds: 'broken' },
    { admissionState: 'candidate' }, { admissionState: 'ephemeral' },
    { valueCategory: 'ephemeral' }, { validUntil: '2001-01-01T00:00:00Z' },
    { validFrom: 'invalid' }, { entityName: 'companion' }, { topicKey: 'companion/v1/test' },
    { sharedWithAgentIds: '[]', visibility: null, admissionState: null },
  ];
  const keys = ['projectId', 'entityName', 'topicKey', 'title', 'narrative', 'revisionCount', 'status',
    'supersededBy', 'visibility', 'sharedWithAgentIds', 'admissionState', 'valueCategory', 'validFrom', 'validUntil'];
  changes.forEach((change, index) => insert.run(index + 1, ...base.map((value, i) => Object.prototype.hasOwnProperty.call(change, keys[i]) ? change[keys[i]] : value)));
});

afterEach(() => db.close());

it('searches literal CJK within the project, filters before limiting and redacts output', () => {
  const result = readProjectPage(db, 'org/repo', { action: 'search', query: '青岚', limit: 1 });
  expect(result).toEqual([{ id: 17, title: '青岚 forest', narrative: 'token=[REDACTED]', revision: 2 }]);
  expect(readProjectPage(db, 'org/repo', { action: 'search', query: '%', limit: 10 })).toEqual([]);
  expect(readProjectPage(db, 'org/repo', { action: 'search', query: 'abcdef123456', limit: 10 })).toEqual([]);
});

it('returns only visible requested IDs, with no cross-project or restricted rows', () => {
  const result = readProjectPage(db, 'org/repo', {
    action: 'detail', ids: Array.from({ length: 17 }, (_, i) => i + 1),
  });
  expect(result.map(row => row.id).sort((a, b) => a - b)).toEqual([1, 17]);
});
