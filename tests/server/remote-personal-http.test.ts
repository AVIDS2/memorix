import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { closeDatabase, getDatabase } from '../../src/store/sqlite-db.js';
import { grantRemotePersonalAccess, revokeRemotePersonalAccess } from '../../src/project/personal-access.js';
import { createPersonalServer } from '../../src/cli/commands/serve-remote-personal.js';
import { MCP_MODERN_PROTOCOL_VERSION as version } from '../../src/server/mcp-discovery.js';

it('requires fresh grants on MCP calls and exposes only enabled tools', async () => {
  const root = mkdtempSync(join(tmpdir(), 'personal-http-'));
  const accessDir = join(root, 'access'), dataDir = join(root, 'data');
  const origin = 'https://example.test/team/repo';
  const token = 'b'.repeat(43);
  const device = { accountId: 'owner', deviceId: 'a' };
  mkdirSync(accessDir);
  getDatabase(dataDir);
  closeDatabase(dataDir);
  const db = new DatabaseSync(join(dataDir, 'memorix.db'));
  db.exec('PRAGMA journal_mode=DELETE');
  db.close();
  const registry = new DatabaseSync(join(accessDir, 'remote-projects.sqlite'));
  registry.exec('CREATE TABLE projects (origin TEXT PRIMARY KEY, project_id TEXT, account_id TEXT)');
  registry.prepare("INSERT INTO projects VALUES (?, 'team/repo', 'owner')").run(origin);
  registry.close();
  const devices = new DatabaseSync(join(accessDir, 'remote-devices.sqlite'));
  devices.exec(`CREATE TABLE devices (account_id TEXT, device_id TEXT, digest TEXT, PRIMARY KEY(account_id, device_id));
    CREATE TABLE grants (account_id TEXT, device_id TEXT, origin TEXT, project_id TEXT, access TEXT)`);
  devices.prepare("INSERT INTO devices VALUES ('owner', 'a', ?)").run(createHash('sha256').update(token).digest('hex'));
  devices.prepare("INSERT INTO grants VALUES ('owner','a',?,'team/repo','write')").run(origin);
  devices.close();
  const previous = process.env.MEMORIX_DATA_DIR;
  try {
    process.env.MEMORIX_DATA_DIR = dataDir;
    expect(() => createPersonalServer({ accessDir, dataDir, write: true, context: false })).toThrow(/local profile/);
  } finally {
    if (previous === undefined) delete process.env.MEMORIX_DATA_DIR;
    else process.env.MEMORIX_DATA_DIR = previous;
  }
  const server = createPersonalServer({ accessDir, dataDir, write: false, context: false });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing listener');
    const url = 'http://127.0.0.1:' + address.port + '/mcp';
    const send = (name?: string, args?: object, extra?: Record<string, string>) => {
      const method = name ? 'tools/call' : 'tools/list';
      return fetch(url, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
          'mcp-method': method, 'mcp-project-origin': origin, 'mcp-protocol-version': version,
          ...(name ? { 'mcp-name': name } : {}), ...extra,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {
          ...(name ? { name, arguments: args } : {}),
          _meta: { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {},
            'io.modelcontextprotocol/clientInfo': { name: 'other-agent', version: '1' } },
        } }),
      });
    };
    expect((await send()).status).toBe(403);
    grantRemotePersonalAccess(accessDir, { ...device, personId: 'person', access: 'write' });
    expect((await send(undefined, undefined, { origin: 'https://example.test' })).status).toBe(403);
    const list = await (await send()).json();
    expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual(['memorix_personal_read']);
    const read = (data: object) => send('memorix_personal_read', data);
    expect((await (await read({ action: 'capabilities' })).json()).result.structuredContent)
      .toMatchObject({ ok: true, projectId: 'team/repo', origin, personal: { read: true, write: false, context: false } });
    for (const input of [{ action: 'list', ownerId: 'self' }, { action: 'context', task: 'book' },
      { action: 'add', scope: 'user', kind: 'semantic', portability: 'portable', content: 'a', title: 'b' }]) {
      const answer = await (await read(input)).json();
      expect(answer.result?.structuredContent?.ok).not.toBe(true);
    }
    revokeRemotePersonalAccess(accessDir, device);
    expect((await read({ action: 'list' })).status).toBe(403);
  } finally {
    server.close();
    server.closeAllConnections();
    rmSync(root, { force: true, recursive: true });
  }
});
