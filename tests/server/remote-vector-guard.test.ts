import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ probe: vi.fn(), search: vi.fn() }));
vi.mock('../../src/search/semantic-index.js', () => ({
  createSemanticIndexProfile: vi.fn(() => ({})), hasProjectVectors: mocks.probe, searchSemanticVectors: mocks.search,
}));
import { bindRead, rankedPage } from '../../src/server/remote-read-access.js';

let root: string;
let db: DatabaseSync;
const origin = 'https://example.test/org/repo';
const project = 'org/repo';
const queryProvider = () => ({ provider: 'api-org-model', model: 'org/model', dimensions: 3, embedQuery: vi.fn(async () => [1, 0, 0]) });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'memorix-vector-sync-'));
  db = new DatabaseSync(join(root, 'memorix.db'));
  db.exec(`CREATE TABLE observations (id INTEGER PRIMARY KEY, projectId TEXT, title TEXT, narrative TEXT,
    revisionCount INTEGER, status TEXT, supersededBy INTEGER, visibility TEXT, sharedWithAgentIds TEXT,
    admissionState TEXT, valueCategory TEXT, validFrom TEXT, validUntil TEXT, entityName TEXT, topicKey TEXT);
    INSERT INTO observations VALUES (1, 'org/repo', 'needle', 'body', 1, 'active', NULL, 'project', NULL,
    'qualified', NULL, NULL, NULL, 'entity', 'topic');
    CREATE TABLE remote_vector_sync (singleton INTEGER PRIMARY KEY, model TEXT, dimensions INTEGER, generation INTEGER);
    INSERT INTO remote_vector_sync VALUES (1, 'org/model', 3, 1);
    CREATE TABLE remote_vector_dirty (project_id TEXT, observation_id INTEGER, token TEXT, phase TEXT, vector BLOB,
      PRIMARY KEY (project_id, observation_id));`);
  let access = new DatabaseSync(join(root, 'remote-projects.sqlite'));
  access.exec('CREATE TABLE projects (origin TEXT, account_id TEXT, project_id TEXT)');
  access.prepare('INSERT INTO projects VALUES (?, ?, ?)').run(origin, 'account', project); access.close();
  access = new DatabaseSync(join(root, 'remote-devices.sqlite'));
  access.exec('CREATE TABLE devices (account_id TEXT, device_id TEXT, digest TEXT); CREATE TABLE grants (account_id TEXT, device_id TEXT, origin TEXT, project_id TEXT, access TEXT)');
  access.prepare('INSERT INTO devices VALUES (?, ?, ?)').run('account', 'device', createHash('sha256').update('secret').digest('hex'));
  access.prepare('INSERT INTO grants VALUES (?, ?, ?, ?, ?)').run('account', 'device', origin, project, 'read'); access.close();
  vi.stubEnv('MEMORIX_REMOTE_VECTOR_SYNC', '1');
  mocks.probe.mockReset().mockResolvedValue(true);
  mocks.search.mockReset().mockResolvedValue([{ observationId: 1, projectId: project, distance: 0 }]);
});
afterEach(() => { db.close(); rmSync(root, { recursive: true, force: true }); vi.unstubAllEnvs(); });

function search(mode: 'vector' | 'hybrid' = 'vector') {
  const paths = { dataDir: root, accessDir: root, queryProvider };
  return rankedPage(paths, bindRead(paths, 'secret', origin)!, { query: 'needle', quality: 'fast', mode, limit: 1 });
}

it('excludes only this project’s dirty IDs from both probe and vector search', async () => {
  db.exec("INSERT INTO remote_vector_dirty VALUES ('org/repo', 2, 'x', 'dirty', NULL), ('other/repo', 3, 'x', 'dirty', NULL)");
  await search();
  expect(mocks.probe.mock.calls[0][3]).toEqual([2]);
  expect(mocks.search.mock.calls[0][0].projectId).toEqual({ projectId: project, excludeIds: [2] });
});

it('does not embed when no clean vectors exist, and allows honest keyword fallback', async () => {
  db.exec("INSERT INTO remote_vector_dirty VALUES ('org/repo', 1, 'x', 'dirty', NULL)");
  mocks.probe.mockResolvedValue(false);
  await expect(search()).rejects.toThrow('No matching project vector index');
  expect(mocks.search).not.toHaveBeenCalled();
  expect((await search('hybrid'))?.retrieval).toMatchObject({ backend: 'keyword', vectorUsed: false });
});

it('blocks marker configuration mismatch and disabled semantic access', async () => {
  db.exec("UPDATE remote_vector_sync SET model = 'org-model'");
  await expect(search()).rejects.toThrow('configuration mismatch');
  vi.stubEnv('MEMORIX_REMOTE_VECTOR_SYNC', '0');
  await expect(search()).rejects.toThrow('No matching project vector index');
  expect((await search('hybrid'))?.retrieval.backend).toBe('keyword');
  expect(mocks.probe).not.toHaveBeenCalled();
});

it('fails closed when generation changes while a search is in flight', async () => {
  mocks.search.mockImplementation(async () => {
    db.exec('UPDATE remote_vector_sync SET generation = generation + 1');
    return [{ observationId: 1, projectId: project, distance: 0 }];
  });
  await expect(search()).rejects.toThrow('changed during search');
});

it('fails closed for excessive dirty records and a missing marker when enabled', async () => {
  const insert = db.prepare('INSERT INTO remote_vector_dirty VALUES (?, ?, ?, ?, ?)');
  for (let i = 1; i <= 257; i++) insert.run(project, i, 'x', 'dirty', null);
  await expect(search()).rejects.toThrow('No matching project vector index');
  expect((await search('hybrid'))?.retrieval).toMatchObject({ backend: 'keyword', semanticUnavailable: 'pending-limit' });
  expect(mocks.probe).not.toHaveBeenCalled();
  db.exec('DROP TABLE remote_vector_sync');
  await expect(search()).rejects.toThrow('configuration mismatch');
});
