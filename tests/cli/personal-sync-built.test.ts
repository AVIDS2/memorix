import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';
import { createManualLongTermMemory, qualifyLongTermMemory } from '../../src/memory/long-term.js';
import { resolveLocalMemoryOwner } from '../../src/memory/owner.js';
import { grantRemotePersonalAccess } from '../../src/project/personal-access.js';
import { createPersonalServer } from '../../src/cli/commands/serve-remote-personal.js';

const run = promisify(execFile);
const cli = resolve('dist/cli/index.js');
it.skipIf(!existsSync(cli))('built CLI syncs an approved local record to a real HTTP service idempotently', async () => {
  expect(existsSync(resolve('dist/cli/personal-sync-module.js'))).toBe(true);
  const root = mkdtempSync(join(tmpdir(), 'mx-built-review-'));
  const local = join(root, 'local'), remote = join(root, 'remote'), access = join(root, 'access'), repo = join(root, 'repo');
  for (const dir of [local, remote, access, repo]) mkdirSync(dir);
  const origin = 'https://example.test/team/repo', projectId = 'team/repo', token = 'a'.repeat(43);
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', origin + '.git']);
  const owner = (await resolveLocalMemoryOwner(local, { create: true }))!;
  const reader = { ownerId: owner.id, projectId };
  const memory = await createManualLongTermMemory({ dataDir: local, projectId, scope: 'user', kind: 'semantic',
    portability: 'portable', title: 'Reviewed book', content: 'Use blue ink.', reader });
  getDatabase(remote); closeAllDatabases();
  const remoteDb = new DatabaseSync(join(remote, 'memorix.db'));
  remoteDb.exec('PRAGMA journal_mode=DELETE'); remoteDb.close();
  const registry = new DatabaseSync(join(access, 'remote-projects.sqlite'));
  registry.exec('CREATE TABLE projects (origin TEXT PRIMARY KEY, project_id TEXT, account_id TEXT)');
  registry.prepare('INSERT INTO projects VALUES (?, ?, ?)').run(origin, projectId, 'account'); registry.close();
  const devices = new DatabaseSync(join(access, 'remote-devices.sqlite'));
  devices.exec('CREATE TABLE devices (account_id TEXT, device_id TEXT, digest TEXT, PRIMARY KEY(account_id, device_id)); CREATE TABLE grants (account_id TEXT, device_id TEXT, origin TEXT, project_id TEXT, access TEXT)');
  devices.prepare('INSERT INTO devices VALUES (?, ?, ?)').run('account', 'device', createHash('sha256').update(token).digest('hex'));
  devices.prepare('INSERT INTO grants VALUES (?, ?, ?, ?, ?)').run('account', 'device', origin, projectId, 'write'); devices.close();
  grantRemotePersonalAccess(access, { accountId: 'account', deviceId: 'device', personId: 'person', access: 'write' });
  const server = createPersonalServer({ accessDir: access, dataDir: remote, write: true, context: true });
  let requests = 0;
  server.prependListener('request', () => { requests++; });
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('listener');
    const env = { ...process.env, MEMORIX_DATA_DIR: local, MEMORIX_EMBEDDING: 'off', MEMORIX_LLM: 'off',
      MEMORIX_REMOTE_PERSONAL_URL: 'http://127.0.0.1:' + address.port, MEMORIX_REMOTE_DEVICE_TOKEN: token };
    delete env.MEMORIX_USER_ID;
    const args = [cli, 'memory', 'long-term', 'sync-reviewed', '--id', memory.memory.id, '--cwd', repo, '--json'];
    await expect(run(process.execPath, args, { env, timeout: 30000, windowsHide: true })).rejects.toThrow();
    expect(requests).toBe(0);
    await qualifyLongTermMemory({ dataDir: local, id: memory.memory.id, reason: 'human review', reader });
    closeAllDatabases();
    const first = JSON.parse((await run(process.execPath, args, { env, timeout: 30000, windowsHide: true })).stdout);
    const secondArgs = [cli, 'memory', 'long-term', 'sync-reviewed', '--id', 'durable:' + memory.memory.id, '--cwd', repo, '--json'];
    const second = JSON.parse((await run(process.execPath, secondArgs, { env, timeout: 30000, windowsHide: true })).stdout);
    expect(first).toMatchObject({ action: 'add', replayed: false, memory: { state: 'qualified', content: 'Use blue ink.' } });
    expect(second).toMatchObject({ action: 'add', replayed: true, receipt: first.receipt });
  } finally {
    server.close(); server.closeAllConnections(); closeAllDatabases(); rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
