import { once } from 'node:events';
import { expect, it } from 'vitest';
import { createPersonalServer } from '../../src/cli/commands/serve-remote-personal.js';
import { MCP_MODERN_PROTOCOL_VERSION as version } from '../../src/server/mcp-discovery.js';
import { personalFixture } from './personal-admin-fixture.js';

async function endpoint(fixture: ReturnType<typeof personalFixture>, options: Record<string, boolean>, modern = true) {
  const { dataDir, accessDir, credential, origin } = fixture.ctx;
  const server = createPersonalServer({ dataDir, accessDir, write: true, context: true, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing listener');
  const send = async (name?: string, args?: object) => {
    const method = name ? 'tools/call' : 'tools/list';
    const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${credential}`, 'content-type': 'application/json',
        accept: 'application/json, text/event-stream', 'mcp-method': method, 'mcp-project-origin': origin,
        ...(modern ? { 'mcp-protocol-version': version } : {}),
        ...(name ? { 'mcp-name': name } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {
        ...(name ? { name, arguments: args } : {}),
        ...(modern ? { _meta: { 'io.modelcontextprotocol/protocolVersion': version,
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'test-agent', version: '1' } } } : {}),
      } }),
    });
    return { status: response.status, body: response.status === 200 ? await response.json() : undefined };
  };
  return { send, close: () => { server.close(); server.closeAllConnections(); } };
}

it('opens a fresh review without initializing personal tables and refuses a partial ledger', async () => {
  const f = personalFixture(0);
  f.db(db => db.exec('DROP TABLE remote_personal_operations; DROP TABLE remote_personal_records'));
  const service = await endpoint(f, { management: true, write: false });
  try {
    const review = await service.send('memorix_personal_review', {});
    expect(review.body.result.structuredContent).toMatchObject({ ok: true, items: [] });
    const names = (await service.send()).body.result.tools.map((tool: { name: string }) => tool.name);
    expect(names).not.toContain('memorix_personal_batch');
    f.db(db => {
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name LIKE 'remote_personal_%'").get()).toBeUndefined();
      db.exec('CREATE TABLE remote_personal_records(memory_id TEXT, owner_id TEXT)');
    });
    const broken = await service.send('memorix_personal_review', {});
    expect(broken.body.result.isError).toBe(true);
  } finally { service.close(); f.cleanup(); }
});

it('keeps management closed by default and enforces write and erase permissions', async () => {
  const f = personalFixture();
  const disabled = await endpoint(f, {});
  try {
    const listed = await disabled.send();
    expect(listed.body.result.tools.map((tool: { name: string }) => tool.name)).not.toContain('memorix_personal_review');
    expect(listed.body.result.tools.map((tool: { name: string }) => tool.name)).not.toContain('memorix_personal_batch');
  } finally { disabled.close(); }
  const service = await endpoint(f, { management: true, erasure: false });
  try {
    const review = await service.send('memorix_personal_review', { limit: 2 });
    expect(review.body.result.structuredContent).toMatchObject({ ok: true, origin: f.ctx.origin, items: expect.any(Array) });
    expect(review.body.result.structuredContent.items).toHaveLength(2);
    expect(review.body.result.structuredContent.next).toBeTruthy();
    const fakeOwner = await service.send('memorix_personal_review', { ownerId: 'someone-else' });
    expect(fakeOwner.body.result.structuredContent?.ok).not.toBe(true);
    const erase = await service.send('memorix_personal_batch', { action: 'preview', mode: 'erase', ids: [f.ids[0]] });
    expect(erase.body.result.structuredContent?.ok).not.toBe(true);
    f.access(db => db.prepare("UPDATE personal_grants SET access='read'").run());
    const readOnly = await service.send('memorix_personal_batch', { action: 'preview', mode: 'archive', ids: [f.ids[0]] });
    expect(readOnly.body.error?.code).toEqual(expect.any(Number));
    expect(readOnly.body.result).toBeUndefined();
    const current = await service.send();
    expect(current.body.result.tools.map((t: { name: string }) => t.name)).not.toContain('memorix_personal_batch');
    f.access(db => db.prepare("UPDATE personal_grants SET access='revoked'").run());
    expect((await service.send('memorix_personal_review', {})).status).toBe(403);
  } finally { service.close(); f.cleanup(); }
});

it.each([true, false])('checks batch snapshots and replays safely for modern=%s', async modern => {
  const f = personalFixture();
  const service = await endpoint(f, { management: true, erasure: true }, modern);
  const batch = (args: object) => service.send('memorix_personal_batch', args);
  try {
    const input = { mode: 'archive', ids: f.ids.slice(0, 2) };
    const preview = (await batch({ action: 'preview', ...input })).body.result.structuredContent;
    expect(preview).toMatchObject({ ok: true, origin: f.ctx.origin, mode: 'archive', changed: 0, replayed: false });
    expect(preview.digest).toMatch(/^[a-f0-9]{64}$/);
    f.db(db => db.prepare("UPDATE long_term_memories SET title='changed' WHERE id=?").run(f.ids[1]));
    const stale = await batch({ action: 'apply', ...input, digest: preview.digest });
    expect(stale.body.result.structuredContent?.ok).not.toBe(true);
    f.db(db => expect(db.prepare("SELECT count(*) AS n FROM long_term_memories WHERE state='archived'").get()?.n).toBe(0));
    const fresh = (await batch({ action: 'preview', ...input })).body.result.structuredContent;
    const applied = (await batch({ action: 'apply', ...input, digest: fresh.digest })).body.result.structuredContent;
    expect(applied).toMatchObject({ ok: true, origin: f.ctx.origin, mode: 'archive', changed: 2, replayed: false });
    const replay = (await batch({ action: 'preview', ...input })).body.result.structuredContent;
    expect(replay).toMatchObject({ ok: true, changed: 0, replayed: true });
    f.db(db => db.prepare("UPDATE long_term_memories SET title='tampered' WHERE id=?").run(f.ids[0]));
    const invalidReplay = await batch({ action: 'preview', ...input });
    expect(invalidReplay.body.result.structuredContent?.ok).not.toBe(true);
  } finally { service.close(); f.cleanup(); }
});
