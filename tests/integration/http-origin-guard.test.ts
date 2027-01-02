/** Requires a fresh `npm run build` before running this integration test. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, request } from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let child: ChildProcess;
let home: string;
let port: number;

function send(headers: string[], body: object, method = 'POST'): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/mcp', method, headers: [
      'Host', '127.0.0.1:' + port,
      'Content-Type', 'application/json', 'Accept', 'application/json, text/event-stream', ...headers,
    ] }, res => { res.resume(); res.on('end', () => resolve(res.statusCode!)); });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
  protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'guard-test', version: '1' },
} };

beforeAll(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), 'memorix-origin-guard-'));
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  port = (listener.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  const cwd = path.join(home, 'empty');
  await mkdir(cwd);
  child = spawn(process.execPath, [path.resolve('dist/cli/index.js'), 'serve-http', '--port', String(port), '--cwd', cwd], {
    cwd, env: { ...process.env, HOME: home, USERPROFILE: home, MEMORIX_HTTP_AUTH_TOKEN: '',
      MEMORIX_DATA_DIR: path.join(home, 'data'), MEMORIX_EMBEDDING: 'off', MEMORIX_LLM: 'off', __MEMORIX_HEAP: '1' },
    stdio: 'ignore',
  });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`serve-http exited: ${child.exitCode}; build the CLI first`);
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return; } catch { /* starting */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('serve-http did not become ready');
}, 35_000);

afterAll(async () => {
  if (child && child.exitCode === null) {
    child.kill();
    await new Promise<void>(resolve => child.once('exit', () => resolve()));
  }
  if (home) await rm(home, { recursive: true, force: true, maxRetries: 5 });
});

describe('local HTTP remote-origin guard', () => {
  it('keeps the existing header-free initialization working', async () => {
    expect(await send([], initialize)).toBe(200);
  });
  it.each([
    ['empty', ['Mcp-Project-Origin', '']],
    ['one', ['Mcp-Project-Origin', 'https://example.org/project']],
    ['duplicate', ['Mcp-Project-Origin', 'a', 'Mcp-Project-Origin', 'b']],
    ['stateless', ['Mcp-Project-Origin', 'a', 'Mcp-Stateless', 'true']],
    ['legacy session', ['Mcp-Project-Origin', 'a', 'Mcp-Session-Id', 'existing']],
    ['project handle', ['Mcp-Project-Origin', 'a', 'Mcp-Project-Handle', 'existing']],
    ['project root', ['Mcp-Project-Origin', 'a', 'Mcp-Project-Root', '/tmp/project']],
  ])('rejects %s before local MCP processing', async (_name, headers) => {
    expect(await send(headers, initialize)).toBe(400);
  });
  it('rejects the header for non-POST MCP requests too', async () => {
    expect(await send(['Mcp-Project-Origin', 'a'], {}, 'OPTIONS')).toBe(400);
  });
});
