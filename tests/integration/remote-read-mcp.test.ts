/** Integration test against a freshly built dist/cli/index.js, not a mock handler. */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const origin = 'https://example.org/org/repo';
const projectId = 'org/repo';
const credential = randomBytes(32).toString('base64url');
const second = randomBytes(32).toString('base64url');
let root: string;
let accessDir: string;
let child: ChildProcess;
let port: number;

function makeFixtures(dataDir: string) {
  let db = new DatabaseSync(path.join(dataDir, 'memorix.db'));
  try {
    db.exec(`PRAGMA journal_mode=DELETE;
      CREATE TABLE observations (id INTEGER PRIMARY KEY, projectId TEXT, entityName TEXT, topicKey TEXT,
        title TEXT, narrative TEXT, revisionCount INTEGER, status TEXT, supersededBy INTEGER,
        visibility TEXT, sharedWithAgentIds TEXT, admissionState TEXT, valueCategory TEXT,
        validFrom TEXT, validUntil TEXT);
      INSERT INTO observations VALUES (1, 'org/repo', 'fixture', 'fixture/topic', 'needle decision',
        'isolated fixture', 1, 'active', NULL, 'project', NULL, 'qualified', NULL, NULL, NULL);
      INSERT INTO observations VALUES (2, 'other/repo', 'fixture', 'fixture/topic', 'needle secret',
        'other project fixture', 1, 'active', NULL, 'project', NULL, 'qualified', NULL, NULL, NULL);`);
  } finally { db.close(); }
  db = new DatabaseSync(path.join(accessDir, 'remote-projects.sqlite'));
  try {
    db.exec(`PRAGMA journal_mode=DELETE;
      CREATE TABLE projects (origin TEXT PRIMARY KEY, project_id TEXT NOT NULL UNIQUE, account_id TEXT NOT NULL) STRICT;`);
    db.prepare('INSERT INTO projects VALUES (?, ?, ?)').run(origin, projectId, 'account1');
  } finally { db.close(); }
  db = new DatabaseSync(path.join(accessDir, 'remote-devices.sqlite'));
  try {
    db.exec(`PRAGMA journal_mode=DELETE; PRAGMA foreign_keys=ON;
      CREATE TABLE devices (account_id TEXT NOT NULL, device_id TEXT NOT NULL, digest TEXT NOT NULL UNIQUE,
        PRIMARY KEY (account_id, device_id)) STRICT;
      CREATE TABLE grants (account_id TEXT NOT NULL, device_id TEXT NOT NULL, origin TEXT NOT NULL,
        project_id TEXT NOT NULL, access TEXT NOT NULL CHECK (access IN ('read', 'write')),
        PRIMARY KEY (account_id, device_id, origin),
        FOREIGN KEY (account_id, device_id) REFERENCES devices(account_id, device_id) ON DELETE CASCADE) STRICT;`);
    db.prepare('INSERT INTO devices VALUES (?, ?, ?)').run('account1', 'device1', createHash('sha256').update(credential).digest('hex'));
    db.prepare('INSERT INTO grants VALUES (?, ?, ?, ?, ?)').run('account1', 'device1', origin, projectId, 'read');
    db.prepare('INSERT INTO devices VALUES (?, ?, ?)').run('account1', 'device2', createHash('sha256').update(second).digest('hex'));
    db.prepare('INSERT INTO grants VALUES (?, ?, ?, ?, ?)').run('account1', 'device2', origin, projectId, 'write');
  } finally { db.close(); }
}

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'memorix-remote-http-'));
  accessDir = path.join(root, 'access');
  const dataDir = path.join(root, 'remote-data');
  const home = path.join(root, 'home');
  const localData = path.join(root, 'local-data');
  await Promise.all([accessDir, dataDir, home, localData].map(dir => mkdir(dir, { recursive: true })));
  makeFixtures(dataDir);
  const reserve = createServer();
  await new Promise<void>(resolve => reserve.listen(0, '127.0.0.1', resolve));
  port = (reserve.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => reserve.close(error => error ? reject(error) : resolve()));
  child = spawn(process.execPath, [path.resolve('dist/cli/index.js'), 'serve-http', '--remote-read-only', '--port', String(port)], {
    cwd: root, stdio: 'ignore', env: {
      ...process.env, HOME: home, USERPROFILE: home, MEMORIX_DATA_DIR: localData, MEMORIX_CLI_PROJECT_ROOT: '',
      MEMORIX_HTTP_AUTH_TOKEN: '', MEMORIX_EMBEDDING: 'off', MEMORIX_LLM: 'off',
      MEMORIX_REMOTE_ACCESS_DIR: accessDir, MEMORIX_REMOTE_DATA_DIR: dataDir, __MEMORIX_HEAP: '1',
    },
  });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`CLI exited (${child.exitCode}); build current CLI before this test`);
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).status === 200) return; } catch { /* waiting */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('remote HTTP server did not become healthy');
}, 35_000);

afterAll(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    child.kill();
    await exited;
  }
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

it('refuses a global project root consumed by CLI argument normalization', () => {
  const trial = spawnSync(process.execPath, [
    path.resolve('dist/cli/index.js'), 'serve-http', '--remote-read-only', '--cwd', root,
  ], {
    cwd: root, encoding: 'utf8', timeout: 15_000, env: {
      ...process.env, HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'),
      MEMORIX_DATA_DIR: path.join(root, 'local-data'), MEMORIX_REMOTE_ACCESS_DIR: accessDir,
      MEMORIX_REMOTE_DATA_DIR: path.join(root, 'remote-data'), MEMORIX_HTTP_AUTH_TOKEN: '', __MEMORIX_HEAP: '1',
    },
  });
  expect(trial.error).toBeUndefined();
  expect(trial.status).toBe(1);
  expect(trial.stderr).toContain('Remote reads require a dedicated loopback listener');
}, 20_000);

async function send(method: string, params: Record<string, unknown> = {}, options: {
  modern?: boolean; session?: string; headers?: Record<string, string>; noAuth?: boolean; notification?: boolean;
} = {}) {
  const modern = options.modern === true;
  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST', headers: {
      'content-type': 'application/json', accept: modern ? 'application/json, text/event-stream' : 'application/json',
      ...(!options.noAuth ? { authorization: `Bearer ${credential}` } : {}), 'mcp-project-origin': origin,
      ...(options.session ? { 'mcp-session-id': options.session } : {}),
      ...(modern ? { 'mcp-protocol-version': '2026-07-28', 'mcp-method': method,
        ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : {}) } : {}),
      ...options.headers,
    }, body: JSON.stringify({ jsonrpc: '2.0', ...(!options.notification ? { id: 1 } : {}), method,
      params: { ...params, ...(modern ? { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'remote-test', version: '1.0.0' },
        'io.modelcontextprotocol/clientCapabilities': {} } } : {}) } }),
  });
}

async function result(response: Response): Promise<any> {
  expect(response.status).toBe(200);
  const text = await response.text();
  const data = text.split('\n').find(line => line.startsWith('data:'));
  return JSON.parse(data ? data.slice(5).trim() : text).result;
}

it('reads the registered HTTPS project from an SSH checkout using the built CLI and real MCP listener', async () => {
  const checkout = path.join(root, 'different-local-name');
  execFileSync('git', ['init', '-q', checkout], { windowsHide: true });
  execFileSync('git', ['-C', checkout, 'config', '--local', 'remote.origin.url', 'git@example.org:org/repo.git'], { windowsHide: true });
  const home = path.join(root, 'home');
  const dataDir = path.join(root, 'client-data');
  await mkdir(dataDir);
  const read = (...args: string[]) => spawnSync(process.execPath, [
    path.resolve('dist/cli/index.js'), '--cwd', checkout, 'memory', ...args, '--json',
  ], {
    cwd: root, encoding: 'utf8', timeout: 15_000, windowsHide: true,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
      MEMORIX_DATA_DIR: dataDir, MEMORIX_REMOTE_URL: `http://127.0.0.1:${port}`,
      MEMORIX_REMOTE_DEVICE_TOKEN: credential, __MEMORIX_HEAP: '1',
    },
  });
  const search = read('search', '--query', 'needle', '--quality', 'fast');
  expect(search.status, search.stderr).toBe(0);
  expect(JSON.parse(search.stdout)).toMatchObject({
    project: { id: projectId, mode: 'read-only' }, entries: [{ id: 1, title: 'needle decision' }],
  });
  const detail = read('detail', '--id', '1');
  expect(detail.status, detail.stderr).toBe(0);
  expect(JSON.parse(detail.stdout).documents).toMatchObject([{ id: 1, narrative: 'isolated fixture' }]);
  const denied = read('detail', '--id', '2');
  expect(denied.status).toBe(1);
  expect(denied.stdout).toBe('');
  expect(denied.stderr).not.toContain('needle secret');
  expect(await readdir(dataDir)).toEqual([]);
}, 50_000);

it('isolates project reads, rejects writes and rechecks an existing session after revocation', async () => {
  const url = `http://127.0.0.1:${port}`;
  const dir = path.join(root, 'remote-data');
  const snapshot = path.join(dir, 'memorix.db');
  const before = await readFile(snapshot);
  expect(await (await fetch(url + '/health')).json()).toMatchObject({ mode: 'remote-read-only' });
  expect((await fetch(url + '/api/observations')).status).toBe(404);
  const init = await send('initialize', { protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'legacy-test', version: '1.0.0' } });
  expect(init.status).toBe(200);
  const session = init.headers.get('mcp-session-id');
  expect(session).toBeTruthy();
  await init.arrayBuffer();
  expect((await send('notifications/initialized', {}, { session: session!, notification: true })).status).toBe(202);
  const legacyTools = await result(await send('tools/list', {}, { session: session! }));
  expect(legacyTools.tools.map((tool: { name: string }) => tool.name).sort())
    .toEqual(['memorix_detail', 'memorix_search', 'memorix_session_start']);
  const peer = { authorization: 'Bearer ' + second };
  expect((await send('tools/list', {}, { session: session!, headers: peer })).status).toBe(404);
  expect(legacyTools.tools.map((tool: { name: string }) => tool.name)).not.toContain('memorix_store');
  const query = { name: 'memorix_search', arguments: { query: 'needle' } };
  const legacy = await result(await send('tools/call', query, { session: session! }));
  expect(legacy.structuredContent.data).toEqual(expect.arrayContaining([expect.objectContaining({ id: 1 })]));
  expect(legacy.structuredContent.data).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: 2 })]));
  expect(legacy.structuredContent.retrieval).toBeUndefined();
  expect(legacy.structuredContent.binding.capabilities.ranked).toBe(true);
  for (const options of [{ session: session! }, { modern: true }]) {
    const page = await result(await send('tools/call', {
      name: 'memorix_search', arguments: { query: 'why was the needle chosen?', quality: 'thorough', mode: 'hybrid' },
    }, options));
    expect(page.structuredContent.data.map((row: { id: number }) => row.id)).toEqual([1]);
    expect(page.structuredContent.retrieval).toMatchObject({ backend: 'keyword', quality: 'thorough', vectorUsed: false });
  }
  const unavailable = await result(await send('tools/call', {
    name: 'memorix_search', arguments: { query: 'needle', mode: 'vector' },
  }, { modern: true }));
  expect(unavailable.isError).toBe(true);
  const modern = await result(await send('tools/call', query, { modern: true }));
  expect(modern.structuredContent.data).toEqual(expect.arrayContaining([expect.objectContaining({ id: 1 })]));
  expect((await result(await send('tools/list', {}, { modern: true }))).tools.map((tool: { name: string }) => tool.name)).not.toContain('memorix_store');
  expect((await send('tools/list', {}, { noAuth: true })).status).toBe(401);
  expect((await send('tools/list', {}, { headers: { 'mcp-project-origin': '' } })).status).toBe(403);
  expect((await send('tools/list', {}, { headers: { 'mcp-project-origin': projectId } })).status).toBe(403);
  expect((await send('tools/list', {}, { headers: { 'mcp-project-origin': 'https://example.org/other/repo' } })).status).toBe(403);
  for (const selector of ['mcp-project-root', 'mcp-project-handle']) {
    expect((await send('tools/list', {}, { headers: { [selector]: 'local' } })).status).toBe(400);
  }
  const detail = await result(await send('tools/call', {
    name: 'memorix_detail', arguments: { ids: [1, 2, 999] },
  }, { modern: true, headers: peer }));
  expect(detail.structuredContent.data.map((item: { id: number }) => item.id)).toEqual([1]);
  expect(detail.structuredContent.binding).toMatchObject({ projectId, mode: 'read-only' });
  const global = await result(await send('tools/call', {
    name: 'memorix_search', arguments: { query: 'needle', scope: 'global' },
  }, { session: session! }));
  expect(global.isError).toBe(true);
  const local = await result(await send('tools/call', {
    name: 'memorix_session_start', arguments: { projectRoot: root },
  }, { session: session! }));
  expect(local.isError).toBe(true);
  const write = await send('tools/call', { name: 'memorix_store', arguments: {} }, { modern: true, headers: peer });
  expect(write.status).toBe(200);
  const denied = await write.json();
  expect(denied).toMatchObject({ error: { code: -32602 } });
  expect(denied).not.toHaveProperty('result');
  const db = new DatabaseSync(path.join(accessDir, 'remote-devices.sqlite'));
  try { db.prepare('DELETE FROM grants WHERE account_id=? AND device_id=?').run('account1', 'device1'); } finally { db.close(); }
  expect((await send('tools/call', query, { session: session! })).status).toBe(403);
  expect((await send('tools/call', query, { modern: true })).status).toBe(403);
  const retained = await result(await send('tools/call', query, { modern: true, headers: peer }));
  expect(retained.structuredContent.data).toEqual(legacy.structuredContent.data);
  expect(await readFile(snapshot)).toEqual(before);
  expect(await readdir(dir)).toEqual(['memorix.db']);
  await rename(snapshot, snapshot + '.offline');
  const offline = await result(await send('tools/call', query, { modern: true, headers: peer }));
  expect(offline.isError).toBe(true);
  expect(offline.structuredContent).toBeUndefined();
  expect(await readdir(dir)).toEqual(['memorix.db.offline']);
  const registry = path.join(accessDir, 'remote-projects.sqlite');
  await rename(registry, registry + '.offline');
  expect((await send('tools/list', {}, { modern: true, headers: peer })).status).toBe(503);
  expect(await readdir(accessDir)).not.toContain('remote-projects.sqlite');
  expect(await readdir(path.join(root, 'local-data'))).toEqual([]);
}, 45_000);
