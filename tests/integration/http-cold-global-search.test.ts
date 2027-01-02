import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { CURRENT_MCP_PROTOCOL_VERSION as version } from '../../src/server/mcp-diagnostics.js';

// Seed outside the server process. Loading observations in the process under
// test would prime the very state this regression needs to exercise.
const seed = `
  const { createMemoryClient, createWorkspaceMemoryAnchor } = await import(process.argv[1]);
  const anchor = createWorkspaceMemoryAnchor({ workspaceId: 'birch57', rootPath: process.cwd() });
  const client = await createMemoryClient({ anchor, silent: true });
  try {
    for (const name of ['coral57', 'retired57', 'personal', 'team']) {
      const visibility = ['personal', 'team'].includes(name) ? name : 'project';
      const { observation } = await client.store({
        entityName: 'trial', type: 'decision', source: 'manual', topicKey: 'release/' + name,
        visibility, createdByAgentId: 'fixture-owner',
        title: 'Lumen57 release channel ' + name, narrative: 'Lumen57 channel is ' + name + ' round270',
      });
      if (observation.visibility !== visibility) throw new Error('Incorrect fixture visibility');
      if (name === 'retired57') await client.resolve([observation.id]);
    }
    await client.store({
      entityName: '青岚书屋', type: 'decision', source: 'manual', topicKey: 'books/auth-round27',
      title: '青岚书屋 OAuth2认证流程', narrative: '统一身份认证和令牌刷新策略',
    });
  } finally {
    await client.close();
  }
`;

async function freePort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  await new Promise<void>((done) => probe.close(() => done()));
  if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
  return address.port;
}

// Keep each transport and index path in a separate process: binding any other
// client can warm the process-global search index and hide the cold-start bug.
it.each([
  { mode: 'legacy', backend: 'default' },
  { mode: 'stateless', backend: 'default' },
  { mode: 'stateless', backend: 'bootstrap' },
  { mode: 'legacy', backend: 'persistent' },
  { mode: 'stateless', backend: 'persistent' },
])('searches global memory before Git binding ($mode, $backend)', async ({ mode, backend }) => {
  const root = await mkdtemp(join(tmpdir(), 'mx-global-'));
  const cwd = join(root, 'unbound');
  const project = join(root, 'control');
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    HOME: root, USERPROFILE: root, TMP: root, TEMP: root, TMPDIR: root,
    MEMORIX_DATA_DIR: join(root, 'db'), MEMORIX_EMBEDDING: 'off', MEMORIX_LLM: 'off',
    __MEMORIX_HEAP: '1', // Track the real server PID instead of its heap wrapper.
    ...(backend === 'persistent' ? { MEMORIX_ORAMA_HYDRATION_THRESHOLD: '1' } : {}),
  };
  try {
    await mkdir(cwd);
    await mkdir(project);
    await promisify(execFile)('git', ['init', '-q'], { cwd: project, env });
    await promisify(execFile)(process.execPath, [
      '--input-type=module', '-e', seed, pathToFileURL(resolve('dist/sdk.js')).href,
    ], { cwd, env });
    const port = await freePort();
    const url = 'http://127.0.0.1:' + port;
    const child = spawn(process.execPath, [
      resolve('dist/cli/index.js'), 'serve-http', '--host', '127.0.0.1', '--port', String(port), '--cwd', cwd,
    ], { cwd, env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    const closed = once(child, 'close');
    let log = '';
    child.stderr.on('data', chunk => { log += chunk; });
    try {
      await expect.poll(() => log, { timeout: 15_000 }).toContain('MCP Server listening');
      const health = await (await fetch(url + '/health')).json() as { projectId: string };
      expect(health.projectId).toBe('__unresolved__');
      const info = { name: 'cold-test', version: '1' };
      let id = 0;
      async function post(method: string, params: object, headers: Record<string, string>) {
        const response = await fetch(url + '/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
          body: JSON.stringify({ jsonrpc: '2.0', method, params, id: method.startsWith('notifications/') ? undefined : ++id }),
          signal: AbortSignal.timeout(5000),
        });
        const body = await response.text();
        expect(response.ok, body).toBe(true);
        const data = body.split('\n').find(line => line.startsWith('data:'))?.slice(5) ?? body;
        const rpc = data ? JSON.parse(data) : {};
        expect(rpc.error).toBeUndefined();
        return { headers: response.headers, result: rpc.result };
      }
      let boundSession: string | undefined;
      async function call(name: string, args: object, bind = false) {
        const headers: Record<string, string> = {};
        const params = { name, arguments: args };
        if (mode === 'legacy') {
          if (bind && boundSession) {
            headers['mcp-session-id'] = boundSession;
          } else {
            const init = await post('initialize', { protocolVersion: '2025-06-18', clientInfo: info, capabilities: {} }, {});
            const sid = init.headers.get('mcp-session-id');
            if (!sid) throw new Error('No MCP session id');
            headers['mcp-session-id'] = sid;
            if (bind) boundSession = sid;
            await post('notifications/initialized', {}, headers);
          }
        } else {
          headers['mcp-protocol-version'] = version;
          headers['mcp-method'] = 'tools/call';
          headers['mcp-name'] = name;
          if (bind) headers['mcp-project-root'] = project;
          Object.assign(params, { _meta: {
            'io.modelcontextprotocol/protocolVersion': version,
            'io.modelcontextprotocol/clientInfo': info,
            'io.modelcontextprotocol/clientCapabilities': {},
          } });
        }
        return (await post('tools/call', params, headers)).result;
      }
      const query = { query: 'Lumen57', quality: 'fast', scope: 'global' };
      if (backend === 'bootstrap') {
        // A different client can activate the shared data directory without
        // preparing the search index. The next request has no project header.
        const start = await call('memorix_session_start', { agent: 'cold-test', projectRoot: project }, true);
        expect(start.isError).not.toBe(true);
      }
      const cold = await call('memorix_search', query);
      const balanced = await call('memorix_search', { ...query, quality: 'balanced' });
      const chinese = await call('memorix_search', { ...query, query: '身份认证' });
      const mixed = await call('memorix_search', { ...query, query: 'OAuth2认证' });
      const identifier = await call('memorix_search', { ...query, query: 'round27' });
      const numberedCjk = await call('memorix_search', { ...query, query: '青岚书屋 round27' });
      const browse = await call('memorix_search', { ...query, query: '' });
      const missing = await call('memorix_search', { ...query, query: 'absentvortex97' });
      const prefix = await call('memorix_search', { ...query, query: 'Lumen' });
      const fragment = await call('memorix_search', { ...query, query: '认证流' });
      const denied = await call('memorix_search', { ...query, scope: 'project' });
      const binding = await call('memorix_session_start', { agent: 'cold-test', projectRoot: project }, true);
      // Exercise a bound reader before repeating the original global query.
      const bound = await call('memorix_search', query, true);
      const scoped = await call('memorix_search', { ...query, scope: 'project' }, true);
      const warm = await call('memorix_search', query);
      const warmPrefix = await call('memorix_search', { ...query, query: 'Lumen' });
      const warmFragment = await call('memorix_search', { ...query, query: '认证流' });
      expect(browse.isError).not.toBe(true);
      expect(browse.structuredContent.results.map((row: { title: string }) => row.title).sort())
        .toEqual(['Lumen57 release channel coral57', '青岚书屋 OAuth2认证流程']);
      expect(denied.isError).toBe(true);
      expect(denied.content[0].text).toContain('Cannot search the current project');
      expect(binding.isError).not.toBe(true);
      for (const result of [scoped, missing]) {
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent.results).toEqual([]);
      }
      for (const [label, result] of Object.entries({ chinese, mixed, fragment, warmFragment, identifier, numberedCjk })) {
        expect(result.isError, label).not.toBe(true);
        expect.soft(result.structuredContent.results, label).toMatchObject([
          { title: '青岚书屋 OAuth2认证流程' },
        ]);
      }
      for (const [label, result] of Object.entries({ bound, warm, cold, balanced, prefix, warmPrefix })) {
        expect(result.isError, label).not.toBe(true);
        expect.soft(result.structuredContent.results, label).toMatchObject([
          { title: 'Lumen57 release channel coral57' },
        ]);
        expect.soft(result.structuredContent.retrieval.resultCount, label).toBe(1);
      }
    } finally {
      child.kill();
      await closed;
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}, 30_000);
