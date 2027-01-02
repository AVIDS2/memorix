/** Exercises the compiled CLI against isolated synthetic databases. */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterAll, beforeAll, expect, it } from 'vitest';

import { closeDatabase, getDatabase } from '../../src/store/sqlite-db.js';

const origin = 'https://example.org/org/repo';
const otherOrigin = 'https://example.org/other/repo';
const projectId = 'org/repo';
const credential = randomBytes(32).toString('base64url');
const peer = randomBytes(32).toString('base64url');
const reader = randomBytes(32).toString('base64url');
let root: string;
let accessDir: string;
let dataDir: string;
let child: ChildProcess;
let port: number;

function fixtures() {
  getDatabase(dataDir);
  closeDatabase(dataDir);
  const data = new DatabaseSync(path.join(dataDir, 'memorix.db'));
  try {
    data.exec('PRAGMA journal_mode=DELETE');
  } finally {
    data.close();
  }
  const projects = new DatabaseSync(path.join(accessDir, 'remote-projects.sqlite'));
  try {
    projects.exec(`PRAGMA journal_mode=DELETE;
      CREATE TABLE projects (origin TEXT PRIMARY KEY, project_id TEXT NOT NULL UNIQUE, account_id TEXT NOT NULL) STRICT;`);
    const insert = projects.prepare('INSERT INTO projects VALUES (?, ?, ?)');
    insert.run(origin, projectId, 'account1');
    insert.run(otherOrigin, 'other/repo', 'account2');
  } finally {
    projects.close();
  }
  const devices = new DatabaseSync(path.join(accessDir, 'remote-devices.sqlite'));
  try {
    devices.exec(`PRAGMA journal_mode=DELETE; PRAGMA foreign_keys=ON;
      CREATE TABLE devices (account_id TEXT NOT NULL, device_id TEXT NOT NULL, digest TEXT NOT NULL UNIQUE,
        PRIMARY KEY (account_id, device_id)) STRICT;
      CREATE TABLE grants (account_id TEXT NOT NULL, device_id TEXT NOT NULL, origin TEXT NOT NULL,
        project_id TEXT NOT NULL, access TEXT NOT NULL CHECK (access IN ('read', 'write')),
        PRIMARY KEY (account_id, device_id, origin),
        FOREIGN KEY (account_id, device_id) REFERENCES devices(account_id, device_id) ON DELETE CASCADE) STRICT;`);
    for (const [device, token, access] of [
      ['device1', credential, 'write'],
      ['device2', peer, 'write'],
      ['reader', reader, 'read'],
    ]) {
      devices.prepare('INSERT INTO devices VALUES (?, ?, ?)').run(
        'account1', device, createHash('sha256').update(token).digest('hex'),
      );
      devices.prepare('INSERT INTO grants VALUES (?, ?, ?, ?, ?)').run('account1', device, origin, projectId, access);
    }
  } finally {
    devices.close();
  }
}

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'memorix-write-http-'));
  accessDir = path.join(root, 'access');
  dataDir = path.join(root, 'remote-data');
  const home = path.join(root, 'home');
  const localData = path.join(root, 'local-data');
  await Promise.all([accessDir, dataDir, home, localData].map((dir) => mkdir(dir, { recursive: true })));
  fixtures();
  const reserve = createServer();
  await new Promise<void>((resolve) => reserve.listen(0, '127.0.0.1', resolve));
  port = (reserve.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => reserve.close((error) => error ? reject(error) : resolve()));
  child = spawn(process.execPath, [path.resolve('dist/cli/index.js'), 'serve-remote-write', '--port', String(port)], {
    cwd: root,
    stdio: 'ignore',
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      MEMORIX_DATA_DIR: localData,
      MEMORIX_CLI_PROJECT_ROOT: '',
      MEMORIX_HTTP_AUTH_TOKEN: '',
      MEMORIX_EMBEDDING: 'off',
      MEMORIX_LLM: 'off',
      MEMORIX_REMOTE_ACCESS_DIR: accessDir,
      MEMORIX_REMOTE_WRITE_DIR: dataDir,
      __MEMORIX_HEAP: '1',
    },
  });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`CLI exited (${child.exitCode}); build the current CLI first`);
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).status === 200) return;
    } catch { /* waiting for the listener */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Remote write server did not become healthy');
}, 35_000);

afterAll(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.kill();
    await exited;
  }
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

function post(route: string, token: string, projectOrigin: string, body: unknown) {
  return fetch(`http://127.0.0.1:${port}${route}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'mcp-project-origin': projectOrigin,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

async function bind(token: string) {
  const response = await post('/v1/bind', token, origin, {});
  expect(response.status).toBe(200);
  return (await response.json()).binding;
}

function counts() {
  const db = new DatabaseSync(path.join(dataDir, 'memorix.db'), { readOnly: true });
  try {
    return {
      observations: db.prepare('SELECT COUNT(*) AS n FROM observations').get()?.n,
      revisions: db.prepare('SELECT COUNT(*) AS n FROM observation_revisions').get()?.n,
      operations: db.prepare('SELECT COUNT(*) AS n FROM remote_operations').get()?.n,
    };
  } finally {
    db.close();
  }
}

it('authorizes writes, replays across devices, and rejects revoked or forged bindings', async () => {
  const health = await fetch(`http://127.0.0.1:${port}/health`);
  expect(await health.json()).toMatchObject({ mode: 'remote-write' });
  expect((await post('/v1/bind', reader, origin, {})).status).toBe(403);
  const binding = await bind(credential);
  expect(binding).toMatchObject({ origin, projectId, accountId: 'account1', mode: 'write' });
  const peerBinding = await bind(peer);
  const operation = {
    action: 'store',
    operationId: randomUUID(),
    title: 'Synthetic decision',
    narrative: 'Use the example implementation.',
    entityName: 'Example',
    type: 'decision',
    topicKey: 'example/topic',
    facts: [],
    concepts: [],
    filesModified: [],
  };
  const send = (token: string, selectedBinding = binding, selectedOrigin = origin) =>
    post('/v1/operations', token, selectedOrigin, { binding: selectedBinding, operation });
  const created = await send(credential);
  expect(created.status).toBe(200);
  const result = await created.json();
  expect(result).toMatchObject({ binding, replayed: false, receipt: { operationId: operation.operationId, action: 'store' } });
  expect(counts()).toEqual({ observations: 1, revisions: 0, operations: 1 });
  const replay = await send(peer, peerBinding);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toMatchObject({ binding: peerBinding, replayed: true, receipt: result.receipt });
  expect((await send(reader)).status).toBe(403);
  expect((await send(credential, { ...binding, projectId: 'other/repo' })).status).toBe(403);
  expect((await send(credential, { ...binding, accountId: 'account2' })).status).toBe(403);
  expect((await send(credential, binding, otherOrigin)).status).toBe(403);
  const devices = new DatabaseSync(path.join(accessDir, 'remote-devices.sqlite'));
  try {
    devices.prepare('DELETE FROM grants WHERE account_id=? AND device_id=?').run('account1', 'device1');
  } finally {
    devices.close();
  }
  expect((await send(credential)).status).toBe(403);
  expect((await send(peer, peerBinding)).status).toBe(200);
  expect(counts()).toEqual({ observations: 1, revisions: 0, operations: 1 });
}, 45_000);

it('requires explicit opt-in and a complete administrator-prepared vector schema', async () => {
  const dir = path.join(root, 'vector-data');
  await mkdir(dir);
  getDatabase(dir);
  closeDatabase(dir);
  const db = new DatabaseSync(path.join(dir, 'memorix.db'));
  try {
    db.exec(`PRAGMA journal_mode=DELETE;
      CREATE TABLE remote_vector_sync(singleton INTEGER PRIMARY KEY, model TEXT, dimensions INTEGER, generation INTEGER);
      INSERT INTO remote_vector_sync VALUES(1, 'synthetic', 3, 0);
      CREATE TABLE remote_vector_dirty(project_id TEXT, observation_id INTEGER, token TEXT, phase TEXT, vector BLOB);
      CREATE TRIGGER remote_vector_insert AFTER INSERT ON observations BEGIN SELECT 1; END;
      CREATE TRIGGER remote_vector_update AFTER UPDATE ON observations BEGIN SELECT 1; END;
      CREATE TRIGGER remote_vector_delete AFTER DELETE ON observations BEGIN SELECT 1; END;`);
    // Use a separate free port for the vector writer.
    const reserve = createServer();
    await new Promise<void>(resolve => reserve.listen(0, '127.0.0.1', resolve));
    const vectorPort = (reserve.address() as { port: number }).port;
    await new Promise<void>(resolve => reserve.close(() => resolve()));
    const start = (enabled: string) => spawn(process.execPath,
      [path.resolve('dist/cli/index.js'), 'serve-remote-write', '--port', String(vectorPort)], {
        stdio: 'ignore',
        env: { ...process.env, MEMORIX_CLI_PROJECT_ROOT: '', MEMORIX_REMOTE_ACCESS_DIR: accessDir,
          MEMORIX_REMOTE_WRITE_DIR: dir, MEMORIX_REMOTE_VECTOR_SYNC: enabled, __MEMORIX_HEAP: '1' },
      });
    const exitCode = (process: ChildProcess) => new Promise<number | null>(resolve => process.once('exit', resolve));
    expect(await exitCode(start(''))).not.toBe(0);
    await mkdir(path.join(dir, 'semantic-index'));
    expect(await exitCode(start(''))).not.toBe(0);
    const running = start('1');
    try {
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        if (running.exitCode !== null) throw new Error('Vector writer exited');
        try { if ((await fetch(`http://127.0.0.1:${vectorPort}/health`)).ok) break; } catch { /* starting */ }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const request = (route: string, body: unknown) => fetch(`http://127.0.0.1:${vectorPort}${route}`, {
        method: 'POST', headers: { authorization: `Bearer ${peer}`, 'mcp-project-origin': origin,
          'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const bound = await request('/v1/bind', {});
      expect(bound.status).toBe(200);
      const { binding } = await bound.json();
      const operation = { action: 'store', operationId: randomUUID(), title: 'Vector fixture',
        narrative: 'Synthetic body', entityName: 'Example', type: 'decision', topicKey: 'example/vector',
        facts: [], concepts: [], filesModified: [] };
      expect((await request('/v1/operations', { binding, operation })).status).toBe(200);
      db.exec('DROP TRIGGER remote_vector_update');
      expect((await request('/v1/operations', { binding, operation: { ...operation, operationId: randomUUID() } })).status).toBe(503);
    } finally {
      const exited = exitCode(running);
      running.kill();
      await exited;
    }
    expect(await exitCode(start('1'))).not.toBe(0);
  } finally { db.close(); }
}, 60_000);
