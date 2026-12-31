import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const exec = promisify(execFile);
const cli = path.resolve('dist/cli/index.js');

it.skipIf(!process.env.CI && !existsSync(cli))('retries remote writes without creating a local memory store', async () => {
  expect(existsSync(cli), 'Build dist/cli/index.js first').toBe(true);
  const root = await mkdtemp(path.join(tmpdir(), 'memorix-write-cli-'));
  const project = path.join(root, 'project');
  const dataDir = path.join(root, 'data');
  const token = randomBytes(32).toString('base64url');
  const origin = 'https://example.org/Team/books';
  const binding = { origin, projectId: 'legacy/books', accountId: 'owner', mode: 'write' };
  const ids: string[] = [];
  const acknowledgements: string[] = [];
  const pending = new Map<string, string>();
  let mode: 'lost' | 'ok' | '401' | '403' | 'offline' | 'wrong-id' | 'conflict' | 'old-health' | 'ack-failed' | 'prepare-retired' | 'commit-retired' | 'ack-retired' = 'lost';
  let credentialRequests = 0;
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (mode === 'offline') {
      req.socket.destroy();
      return;
    }
    if (req.url === '/health') {
      expect(req.headers.authorization).toBeUndefined();
      res.end(JSON.stringify({ mode: 'remote-write', ...(mode === 'old-health' ? {} : { recovery: 'server-v1' }) }));
      return;
    }
    credentialRequests++;
    expect(req.method).toBe('POST');
    expect(req.headers.authorization === 'Bearer ' + token).toBe(true);
    expect(req.headers['mcp-project-origin']).toBe(origin);
    if (mode === '401' || mode === '403') {
      res.writeHead(Number(mode));
      res.end(JSON.stringify({ error: 'denied' }));
      return;
    }
    if (req.url === '/v1/bind') {
      res.end(JSON.stringify({ binding }));
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    expect(request.binding).toEqual(binding);
    if (req.url === '/v1/ack') {
      acknowledgements.push(request.operationId);
      if (mode === 'ack-failed' || mode === 'ack-retired') {
        res.writeHead(mode === 'ack-retired' ? 410 : 503);
        res.end('{}');
        return;
      }
      for (const [key, id] of pending) if (id === request.operationId) pending.delete(key);
      res.end(JSON.stringify({ binding, acknowledged: true }));
      return;
    }
    const { operationId, action } = request.operation;
    expect(operationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(action).toBe('store');
    if (req.url === '/v1/prepare') {
      if (mode === 'prepare-retired') {
        res.writeHead(410);
        res.end('{}');
        return;
      }
      const key = JSON.stringify({ ...request.operation, operationId: undefined });
      const savedId = pending.get(key) ?? randomUUID();
      pending.set(key, savedId);
      res.end(JSON.stringify({ binding, operationId: savedId }));
      return;
    }
    expect(req.url).toBe('/v1/commit');
    expect([...pending.values()]).toContain(operationId);
    ids.push(operationId);
    if (mode === 'commit-retired') {
      res.writeHead(410);
      res.end('{}');
      return;
    }
    if (mode === 'conflict') {
      for (const [key, id] of pending) if (id === operationId) pending.delete(key);
      res.writeHead(409);
      res.end(JSON.stringify({ error: 'Write conflict' }));
      return;
    }
    if (mode === 'lost') {
      req.socket.destroy();
      return;
    }
    res.end(JSON.stringify({
      binding, replayed: true,
      receipt: { operationId: mode === 'wrong-id' ? 'wrong' : operationId, action, committedAt: new Date().toISOString(),
        changes: [{ id: 1, changed: true, revisionCount: 1, status: 'active' }] },
    }));
  });
  try {
    await mkdir(project);
    await exec('git', ['init', '-q', project], { windowsHide: true });
    await exec('git', ['-C', project, 'remote', 'add', 'origin', origin], { windowsHide: true });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No fixture port');
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root,
      USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, MEMORIX_DATA_DIR: dataDir,
      __MEMORIX_HEAP: '1', MEMORIX_REMOTE_WRITE_URL: `http://127.0.0.1:${address.port}`,
      MEMORIX_REMOTE_DEVICE_TOKEN: token };
    const run = () => exec(process.execPath, [cli, 'memory', 'store', '--topic-key', 'notes/test',
      '--title', 'hi', '--text', 'body', '--json', '--cwd', project],
    { cwd: root, env, windowsHide: true, timeout: 12_000 });
    const denied = async () => {
      const error = await run().then(() => null, failure => failure);
      expect(error?.code).toBe(1);
      expect(error.stdout).toBe('');
      expect(error.stderr.includes(token)).toBe(false);
      expect(existsSync(dataDir)).toBe(false);
      return error;
    };
    await denied();
    expect(ids).toHaveLength(2);
    mode = 'wrong-id';
    await denied();
    expect(acknowledgements).toHaveLength(0);
    mode = 'ok';
    const result = JSON.parse((await run()).stdout);
    expect(result.receipt.operationId).toBe(ids[0]);
    expect(result.replayed).toBe(true);
    expect(new Set(ids).size).toBe(1);
    expect(acknowledgements).toEqual([ids[0]]);
    mode = 'conflict';
    await denied();
    const conflictId = ids.at(-1);
    mode = 'ok';
    await run();
    expect(ids.at(-1)).not.toBe(conflictId);
    mode = 'ack-failed';
    const beforeAckFailure = ids.length;
    const unacknowledged = JSON.parse((await run()).stdout);
    expect(unacknowledged.receipt.operationId).toBe(ids.at(-1));
    expect(ids).toHaveLength(beforeAckFailure + 1);
    expect(acknowledgements.at(-1)).toBe(ids.at(-1));
    mode = 'ok';
    const resumed = JSON.parse((await run()).stdout);
    expect(resumed.receipt.operationId).toBe(unacknowledged.receipt.operationId);
    mode = 'old-health';
    const beforeOldHealth = credentialRequests;
    await denied();
    expect(credentialRequests).toBe(beforeOldHealth);
    mode = 'prepare-retired';
    const beforePrepareRetired = ids.length;
    const prepareRetired = await denied();
    expect(prepareRetired.stderr).toMatch(/retired/i);
    expect(prepareRetired.stderr).toContain('--expected-revision');
    expect(ids).toHaveLength(beforePrepareRetired);
    mode = 'commit-retired';
    const beforeCommitRetired = ids.length;
    const beforeRetiredAck = acknowledgements.length;
    const commitRetired = await denied();
    expect(commitRetired.stderr).toMatch(/retired/i);
    expect(commitRetired.stderr).toContain('--expected-revision');
    expect(ids).toHaveLength(beforeCommitRetired + 1);
    expect(acknowledgements).toHaveLength(beforeRetiredAck);
    mode = 'ack-retired';
    const beforeAckRetired = ids.length;
    const ackRetired = await run();
    expect(JSON.parse(ackRetired.stdout).receipt.operationId).toBe(ids.at(-1));
    expect(ackRetired.stderr).toContain('acknowledgement is uncertain');
    expect(ids).toHaveLength(beforeAckRetired + 1);
    expect(existsSync(dataDir)).toBe(false);
    for (mode of ['401', '403', 'offline'] as const) await denied();
    expect(existsSync(dataDir)).toBe(false);
    expect(existsSync(path.join(root, '.memorix', 'remote-write-journal'))).toBe(false);
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
