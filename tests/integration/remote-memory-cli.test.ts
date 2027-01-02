import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const exec = promisify(execFile);
const cli = path.resolve('dist/cli/index.js');

it.skipIf(!process.env.CI && !existsSync(cli))('uses the remote read-only CLI contract without local fallback', async () => {
  expect(existsSync(cli), 'Build dist/cli/index.js first').toBe(true);
  const root = await mkdtemp(path.join(tmpdir(), 'memorix-remote-cli-'));
  const project = path.join(root, 'project');
  const dataDir = path.join(root, 'data');
  const token = randomBytes(32).toString('base64url');
  const origin = 'https://example.org/Team/books';
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let scenario: 'ok' | 'revoked' | 'error' | 'local' | 'switched' | 'redirect' = 'ok';
  let ranked: 'off' | 'on' | 'no-retrieval' | 'no-binding-ranked' = 'off';
  let healthAuthorization: string | undefined;
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/health') {
      healthAuthorization = req.headers.authorization;
      if (scenario === 'redirect') {
        res.writeHead(307, { location: '/mcp' });
        res.end();
        return;
      }
      res.end(JSON.stringify({ mode: scenario === 'local' ? 'local' : 'remote-read-only' }));
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405);
      res.end();
      return;
    }
    expect(req.url).toBe('/mcp');
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    expect(request.method).toBe('tools/call');
    expect(req.headers.authorization === 'Bearer ' + token).toBe(true);
    expect(req.headers['mcp-project-origin']).toBe(origin);
    calls.push({ name: request.params.name, args: request.params.arguments });
    if (scenario === 'revoked') {
      res.writeHead(403);
      res.end(JSON.stringify({ error: 'revoked' }));
      return;
    }
    if (scenario === 'error') {
      res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'fixture failure' } }));
      return;
    }
    const binding = { origin, projectId: 'legacy/books', mode: 'read-only', capabilities: { search: 'literal', ...(ranked !== 'off' && !(ranked === 'no-binding-ranked' && request.params.name !== 'memorix_session_start') ? { ranked: true } : {}), detail: true, global: false, write: false } };
    if (scenario === 'switched' && request.params.name !== 'memorix_session_start') binding.projectId = 'other/books';
    const data = request.params.name === 'memorix_session_start' ? [] : ranked !== 'off' && request.params.name === 'memorix_search'
      ? [{ id: 42, title: 'Harbor', narrative: 'Fixture', revision: 1 }, { id: 11, title: 'Harbor second', narrative: 'Fixture', revision: 1 }]
      : [{ id: 42, title: 'Harbor', narrative: 'Fixture', revision: 1 }];
    const backend = request.params.arguments.mode === 'vector' ? 'vector'
      : request.params.arguments.mode === 'keyword' ? 'keyword' : 'hybrid';
    const retrieval = ranked !== 'off' && ranked !== 'no-retrieval' && request.params.name === 'memorix_search'
      ? { quality: request.params.arguments.quality, backend, vectorUsed: backend !== 'keyword', intent: 'general' }
      : undefined;
    res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { structuredContent: { binding, data, retrieval } } }));
  });
  try {
    await mkdir(project);
    await exec('git', ['init', '-q', project], { windowsHide: true });
    await exec('git', ['-C', project, 'remote', 'add', 'origin', 'git@example.org:Team/books.git'], { windowsHide: true });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No fixture port');
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, MEMORIX_DATA_DIR: dataDir, __MEMORIX_HEAP: '1', MEMORIX_REMOTE_URL: `http://127.0.0.1:${address.port}`, MEMORIX_REMOTE_DEVICE_TOKEN: token };
    const run = (...args: string[]) => exec(process.execPath, [cli, '--cwd', project, 'memory', ...args, '--json'], { cwd: root, env, windowsHide: true, timeout: 12_000 });
    for (const quality of ['fast', 'balanced', 'thorough']) {
      calls.length = 0;
      const { stdout } = await run('search', '--query', 'Harbor', '--quality', quality);
      const result = JSON.parse(stdout);
      expect(result.project.id).toBe('legacy/books');
      expect(result.entries).toEqual(expect.arrayContaining([expect.objectContaining({ id: 42, title: 'Harbor' })]));
      expect(result.retrieval.quality).toBe(quality);
      expect(calls.map(call => call.name)).toEqual(['memorix_session_start', 'memorix_search']);
      expect(calls[0].args).toEqual({});
      expect(healthAuthorization).toBeUndefined();
    }
    ranked = 'on';
    for (const quality of ['fast', 'balanced', 'thorough']) {
      calls.length = 0;
      const result = JSON.parse((await run('search', '--query', 'Harbor', '--quality', quality)).stdout);
      const backend = quality === 'fast' ? 'keyword' : 'hybrid';
      expect(calls.map(call => call.name)).toEqual(['memorix_session_start', 'memorix_search']);
      expect(calls[1].args).toEqual(expect.objectContaining({ quality, mode: backend }));
      expect(result.entries).toEqual(expect.arrayContaining([expect.objectContaining({ id: 42, title: 'Harbor' })]));
      expect(result.entries.map((entry: { id: number }) => entry.id)).toEqual([42, 11]);
      expect(result.retrieval).toEqual(expect.objectContaining({ quality, backend, vectorUsed: backend !== 'keyword', intent: 'general' }));
    }
    for (const backend of ['vector', 'keyword', 'hybrid']) {
      calls.length = 0;
      const result = JSON.parse((await run('search', '--query', 'Harbor', '--quality', 'balanced', '--retrieval', backend)).stdout);
      expect(calls.map(call => call.name)).toEqual(['memorix_session_start', 'memorix_search']);
      expect(calls[1].args).toEqual(expect.objectContaining({ quality: 'balanced', mode: backend }));
      expect(result.retrieval).toEqual(expect.objectContaining({ quality: 'balanced', backend, vectorUsed: backend !== 'keyword', intent: 'general' }));
    }
    ranked = 'off';
    const deniedRanked = async (...args: string[]) => {
      const error = await run(...args).then(() => null, failure => failure);
      expect(error?.code).toBe(1);
      expect(error.stdout).toBe('');
    };
    await deniedRanked('search', '--query', 'Harbor', '--retrieval', 'vector');
    ranked = 'no-retrieval';
    await deniedRanked('search', '--query', 'Harbor', '--quality', 'balanced');
    ranked = 'no-binding-ranked';
    await deniedRanked('search', '--query', 'Harbor', '--quality', 'balanced');
    ranked = 'off';
    calls.length = 0;
    await exec('git', ['-C', project, 'remote', 'set-url', 'origin', origin], { windowsHide: true });
    const detail = JSON.parse((await run('detail', '--id', '42')).stdout);
    expect(detail.project.id).toBe('legacy/books');
    expect(detail.documents).toEqual(expect.arrayContaining([expect.objectContaining({ id: 42 })]));
    expect(calls.map(call => call.name)).toEqual(['memorix_session_start', 'memorix_detail']);
    const shortcut = await exec(process.execPath, [cli, 'search', 'Harbor', '--cwd', project, '--json'],
      { cwd: root, env, windowsHide: true, timeout: 12_000 });
    expect(JSON.parse(shortcut.stdout).retrieval.quality).toBe('balanced');
    const denied = async (...args: string[]) => {
      const error = await run(...args).then(() => null, failure => failure);
      expect(error?.code).toBe(1);
      expect(error.stdout).toBe('');
      expect(JSON.parse(error.stderr).error).toBeTruthy();
      expect(error.stderr.includes(token)).toBe(false);
    };
    calls.length = 0;
    await denied('search', '--query', 'password=' + 'synthetic'.repeat(3));
    expect(calls).toHaveLength(0);
    await denied('search', 'Harbor', '--quality', 'invalid');
    await denied('search', 'Harbor', '--scope', 'global');
    await denied('search', 'Harbor', '--as', 'someone-else');
    await denied('detail', '--id', 'obs:42@other/books');
    for (const failure of ['revoked', 'error', 'switched', 'local', 'redirect'] as const) {
      scenario = failure;
      calls.length = 0;
      await denied('search', '--query', 'Harbor');
      if (failure === 'local' || failure === 'redirect') expect(calls).toHaveLength(0);
    }
    await denied('store', '--text', 'must not persist');
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await denied('search', '--query', 'Harbor');
    expect(existsSync(dataDir)).toBe(false);
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
