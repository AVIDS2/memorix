/**
 * HTTP Transport Integration Tests
 *
 * Tests the MCP Streamable HTTP transport (serve-http command).
 * Verifies session management, tool listing, and multi-session support.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CURRENT_MCP_PROTOCOL_VERSION, LEGACY_MCP_PROTOCOL_VERSION, getMcpDiagnostics } from '../../src/server/mcp-diagnostics.js';

describe('MCP protocol diagnostics', () => {
  it('describes current and legacy contracts without claiming tasks support', () => {
    const diagnostics = getMcpDiagnostics();
    expect(diagnostics.protocol.current).toBe(CURRENT_MCP_PROTOCOL_VERSION);
    expect(diagnostics.protocol.legacy).toBe(LEGACY_MCP_PROTOCOL_VERSION);
    expect(diagnostics.protocol.statefulStreamableHttp).toBe('supported');
    expect(diagnostics.protocol.discovery).toBe('supported');
    expect(diagnostics.protocol.versionlessRequests).toBe('legacy-compatible');
    expect(diagnostics.protocol.modernResultMetadata).toBe('supported');
    expect(diagnostics.protocol.statelessRequests).toBe('supported');
    expect(diagnostics.capabilities.tasks).toBe('unsupported');
    expect(diagnostics.capabilities.polling).toBe('unsupported');
    expect(diagnostics.capabilities.subscriptions).toBe('supported');
    expect(diagnostics.capabilities.listCache).toBe('protocol-hints-only');
  });
});

vi.mock('../../src/embedding/provider.js', () => ({
  getEmbeddingProvider: async () => null,
  isVectorSearchAvailable: async () => false,
  isEmbeddingExplicitlyDisabled: () => true,
  resetProvider: () => {},
}));

vi.mock('../../src/llm/provider.js', () => ({
  initLLM: () => null,
  isLLMEnabled: () => false,
  getLLMConfig: () => null,
}));

// Dynamic imports to avoid bundling issues
let StreamableHTTPServerTransport: any;
let StreamableHTTPClientTransport: any;
let Client: any;
let isInitializeRequest: any;
let createMemorixServer: any;
let createProjectBindingController: any;
let initTeamStore: any;
let CallToolResultSchema: any;
let ListRootsRequestSchema: any;

const TEST_PORT = 13211; // Use high port to avoid conflicts
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;

let httpServer: Server;
let tempHomeDir: string;
let testDir: string;
let projectADir: string;
let projectBDir: string;
const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const originalHomePath = process.env.HOMEPATH;
const sessions = new Map<string, { transport: any; server: any; switchProject: any; binding: any }>();

async function createFakeGitRepo(root: string, remote?: string) {
  await fs.mkdir(path.join(root, '.git'), { recursive: true });
  const config = remote
    ? `[remote "origin"]\n\turl = ${remote}\n`
    : '';
  await fs.writeFile(path.join(root, '.git', 'config'), config, 'utf8');
}

/**
 * Helper: send a JSON-RPC request to the MCP HTTP endpoint
 */
async function mcpPost(body: unknown, sessionId?: string): Promise<{ status: number; headers: Headers; text: string; json?: any }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream',
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;

  const res = await fetch(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });

  const text = await res.text();
  let json: any;

  // Parse SSE response
  const dataLines = text.split('\n').filter(l => l.startsWith('data:'));
  if (dataLines.length > 0) {
    try {
      json = JSON.parse(dataLines[0].replace('data: ', ''));
    } catch { /* not JSON */ }
  }

  // Try plain JSON
  if (!json && res.headers.get('content-type')?.includes('application/json')) {
    try { json = JSON.parse(text); } catch { /* not JSON */ }
  }

  return { status: res.status, headers: res.headers, text, json };
}

/**
 * Helper: initialize a new MCP session
 */
async function initSession(): Promise<string> {
  const res = await mcpPost({
    jsonrpc: '2.0',
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-agent', version: '1.0' },
    },
    id: 1,
  });

  const sid = res.headers.get('mcp-session-id');
  if (!sid) throw new Error('No session ID returned');

  // Send initialized notification
  await fetch(`${BASE_URL}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'Mcp-Session-Id': sid,
    },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });

  return sid;
}

beforeAll(async () => {
  tempHomeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memorix-http-home-'));
  process.env.HOME = tempHomeDir;
  process.env.USERPROFILE = tempHomeDir;
  process.env.HOMEPATH = tempHomeDir;

  // Import dependencies
  const streamMod = await import('@modelcontextprotocol/sdk/server/streamableHttp.js');
  StreamableHTTPServerTransport = streamMod.StreamableHTTPServerTransport;
  const clientTransportMod = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  StreamableHTTPClientTransport = clientTransportMod.StreamableHTTPClientTransport;
  const clientMod = await import('@modelcontextprotocol/sdk/client/index.js');
  Client = clientMod.Client;
  const typesMod = await import('@modelcontextprotocol/sdk/types.js');
  isInitializeRequest = typesMod.isInitializeRequest;
  CallToolResultSchema = typesMod.CallToolResultSchema;
  ListRootsRequestSchema = typesMod.ListRootsRequestSchema;
  const serverMod = await import('../../src/server.js');
  createMemorixServer = serverMod.createMemorixServer;
  const bindingMod = await import('../../src/server/request-context.js');
  createProjectBindingController = bindingMod.createProjectBindingController;
  const teamMod = await import('../../src/team/team-store.js');
  initTeamStore = teamMod.initTeamStore;

  // Create temp directory for test project
  testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memorix-http-test-'));
  projectADir = path.join(testDir, 'project-a');
  projectBDir = path.join(testDir, 'project-b');
  await fs.mkdir(projectADir, { recursive: true });
  await fs.mkdir(projectBDir, { recursive: true });
  await createFakeGitRepo(projectADir, 'https://github.com/AVIDS2/http-project-a.git');
  await createFakeGitRepo(projectBDir, 'https://github.com/AVIDS2/http-project-b.git');
  const sharedTeamStore = await initTeamStore(path.join(tempHomeDir, '.memorix', 'data'));

  // Start test HTTP server (same logic as serve-http.ts)
  httpServer = createServer(async (req, res) => {
    // Mirror production CORS: localhost-only, not wildcard
    const ALLOWED_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
    const origin = req.headers['origin'];
    if (origin && ALLOWED_ORIGIN_RE.test(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Mcp-Session-Id, Last-Event-Id');
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');

    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    const url = new URL(req.url || '/', `http://localhost:${TEST_PORT}`);
    if (url.pathname !== '/mcp') {
      res.writeHead(404); res.end('Not found'); return;
    }

    try {
      if (req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        const sessionId = req.headers['mcp-session-id'] as string | undefined;

        if (sessionId && sessions.has(sessionId)) {
          await sessions.get(sessionId)!.transport.handleRequest(req, res, body);
        } else if (!sessionId && isInitializeRequest(body)) {
          let createdState: { transport: any; server: any; switchProject: any; binding: any } | null = null;
          let handleTransportClose = () => {};
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (sid: string) => {
              if (createdState) sessions.set(sid, createdState);
            },
          });
          transport.onclose = () => {
            const sid = transport.sessionId;
            if (sid) sessions.delete(sid);
            handleTransportClose();
          };
          const binding = createProjectBindingController(testDir);
          const { server, switchProject, handleTransportClose: onTransportClose } = await createMemorixServer(
            testDir,
            undefined,
            { teamStore: sharedTeamStore },
            {
              allowUntrackedFallback: false,
              deferProjectInitUntilBound: true,
              toolProfile: 'team',
              bindingTransport: 'legacy-http',
              projectBinding: binding,
            },
          );
          handleTransportClose = onTransportClose;
          createdState = { transport, server, switchProject, binding };
          await server.connect(transport);

          const tryRootsSwitch = async () => {
            try {
              // Guard: explicit projectRoot binding prevents roots override
              if (binding.isExplicit()) return;
              const { roots } = await server.server.listRoots();
              if (!roots || roots.length === 0) return;
              for (const root of roots) {
                if (!root.uri.startsWith('file://')) continue;
                const rootPath = fileURLToPath(root.uri);
                const switched = await switchProject(rootPath);
                if (switched) return;
              }
            } catch { /* roots unsupported */ }
          };

          try {
            const { RootsListChangedNotificationSchema } = await import('@modelcontextprotocol/sdk/types.js');
            server.server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
              await tryRootsSwitch();
            });
          } catch { /* optional */ }

          await transport.handleRequest(req, res, body);
          queueMicrotask(() => {
            tryRootsSwitch().catch(() => {});
          });
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Bad Request: No valid session ID provided or initialize request required' },
            id: null,
          }));
        }
      } else if (req.method === 'GET') {
        const sessionId = req.headers['mcp-session-id'] as string | undefined;
        if (!sessionId || !sessions.has(sessionId)) {
          res.writeHead(400); res.end('Invalid session'); return;
        }
        await sessions.get(sessionId)!.transport.handleRequest(req, res);
      } else if (req.method === 'DELETE') {
        const sessionId = req.headers['mcp-session-id'] as string | undefined;
        if (!sessionId || !sessions.has(sessionId)) {
          res.writeHead(400); res.end('Invalid session'); return;
        }
        await sessions.get(sessionId)!.transport.handleRequest(req, res);
      } else {
        res.writeHead(405); res.end('Method not allowed');
      }
    } catch (err) {
      console.error('[test-server] Error:', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: String(err) }, id: null }));
      }
    }
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(TEST_PORT, '127.0.0.1', () => resolve());
  });
}, 30_000);

afterAll(async () => {
  for (const [, state] of sessions) {
    try { await state.transport.close(); } catch { /* ignore */ }
  }
  sessions.clear();
  await new Promise<void>((resolve) => {
    httpServer.close(() => resolve());
  });
  process.env.HOME = originalHome;
  process.env.USERPROFILE = originalUserProfile;
  process.env.HOMEPATH = originalHomePath;
});

describe('HTTP Transport', () => {
  it('should return 404 for non-/mcp paths', async () => {
    const res = await fetch(`${BASE_URL}/other`);
    expect(res.status).toBe(404);
  });

  it('should reject POST without session ID or initialize', async () => {
    const res = await mcpPost({ jsonrpc: '2.0', method: 'tools/list', id: 1 });
    expect(res.status).toBe(400);
    expect(res.json?.error?.message).toContain('No valid session ID');
    expect(res.json?.error?.message).toContain('initialize');
  });

  it('should initialize a new MCP session', async () => {
    const res = await mcpPost({
      jsonrpc: '2.0',
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0' },
      },
      id: 1,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('mcp-session-id')).toBeTruthy();
    expect(res.json?.result?.protocolVersion).toBe('2024-11-05');
    expect(res.json?.result?.capabilities?.tools).toBeDefined();
  });

  it('should keep unresolved HTTP probe sessions lightweight', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await initSession();
      const logs = errorSpy.mock.calls.map(call => call.join(' ')).join('\n');
      // The 'awaiting binding' log was removed for noise reduction.
      // Verify the session is lightweight: no reindexing, no LLM, no project init.
      expect(logs).not.toContain('Reindexed');
      expect(logs).not.toContain('LLM enhanced mode');
      expect(logs).not.toContain('Project: __unresolved__');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('should list all Memorix tools via an initialized session', async () => {
    const sid = await initSession();

    const res = await mcpPost({ jsonrpc: '2.0', method: 'tools/list', id: 2 }, sid);

    expect(res.status).toBe(200);
    expect(res.json?.result?.tools).toBeDefined();
    const toolNames = res.json.result.tools.map((t: any) => t.name);
    expect(toolNames).toContain('memorix_store');
    expect(toolNames).toContain('memorix_search');
    expect(toolNames).toContain('memorix_detail');
    expect(toolNames).toContain('memorix_graph_context');
    expect(toolNames.length).toBeGreaterThanOrEqual(20);
  });

  it('should support multiple concurrent sessions', async () => {
    const sid1 = await initSession();
    const sid2 = await initSession();

    expect(sid1).not.toBe(sid2);

    // Both sessions should respond to tools/list
    const [res1, res2] = await Promise.all([
      mcpPost({ jsonrpc: '2.0', method: 'tools/list', id: 3 }, sid1),
      mcpPost({ jsonrpc: '2.0', method: 'tools/list', id: 4 }, sid2),
    ]);

    expect(res1.json?.result?.tools?.length).toBeGreaterThanOrEqual(20);
    expect(res2.json?.result?.tools?.length).toBeGreaterThanOrEqual(20);
  });

  it('should isolate project context per HTTP session via roots', async () => {
    const clientA = new Client(
      { name: 'roots-client-a', version: '1.0.0' },
      { capabilities: { roots: { listChanged: true } } },
    );
    const clientB = new Client(
      { name: 'roots-client-b', version: '1.0.0' },
      { capabilities: { roots: { listChanged: true } } },
    );

    clientA.setRequestHandler(ListRootsRequestSchema, async () => ({
      roots: [{ uri: pathToFileURL(projectADir).href, name: 'project-a' }],
    }));
    clientB.setRequestHandler(ListRootsRequestSchema, async () => ({
      roots: [{ uri: pathToFileURL(projectBDir).href, name: 'project-b' }],
    }));

    const transportA = new StreamableHTTPClientTransport(new URL(`${BASE_URL}/mcp`));
    const transportB = new StreamableHTTPClientTransport(new URL(`${BASE_URL}/mcp`));

      try {
        await clientA.connect(transportA);
        await clientB.connect(transportB);
        await clientA.sendRootsListChanged();
        await clientB.sendRootsListChanged();
        const waitForBoundSessionText = async (
          client: any,
          agent: string,
          expectedProjectName: string,
          expectedProjectId: string,
        ): Promise<string> => {
          let lastText = '';
          for (let attempt = 0; attempt < 20; attempt++) {
            const result = await client.request({
              method: 'tools/call',
              params: {
                name: 'memorix_session_start',
                arguments: { agent },
              },
            }, CallToolResultSchema);
            const text = result.content?.[0]?.text ?? '';
            lastText = text;
            if (text.includes(`Project: ${expectedProjectName}`) && text.includes(expectedProjectId)) {
              return text;
            }
            await new Promise(resolve => setTimeout(resolve, 200));
          }
          return lastText;
        };

        const textA = await waitForBoundSessionText(clientA, 'http-roots-a', 'http-project-a', 'AVIDS2/http-project-a');
        const textB = await waitForBoundSessionText(clientB, 'http-roots-b', 'http-project-b', 'AVIDS2/http-project-b');
        expect(textA).toContain('Project: http-project-a');
        expect(textA).toContain('AVIDS2/http-project-a');
        expect(textB).toContain('Project: http-project-b');
      expect(textB).toContain('AVIDS2/http-project-b');
    } finally {
      await transportA.close();
      await transportB.close();
    }
  });

  it('fails closed when the client does not provide roots or projectRoot', async () => {
    const sessionId = await initSession();

    const response = await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'memorix_session_start',
        arguments: {},
      },
      id: 99,
    }, sessionId);

    expect(response.status).toBe(200);
    const toolResult = CallToolResultSchema.parse(response.json?.result);
    expect(toolResult.isError).toBe(true);
    const textContent = toolResult.content.map((part: any) => part.text ?? '').join('\n');
    expect(textContent).toContain('Cannot start a project session');
    expect(textContent).toContain('projectRoot');
    expect(textContent).not.toContain('Project:');
  });

  it('should bind session to project via explicit projectRoot', async () => {
    const sessionId = await initSession();

    const response = await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'memorix_session_start',
        arguments: { agent: 'test-explicit', projectRoot: projectADir },
      },
      id: 100,
    }, sessionId);

    expect(response.status).toBe(200);
    const toolResult = CallToolResultSchema.parse(response.json?.result);
    expect(toolResult.isError).toBeFalsy();
    const text = toolResult.content.map((part: any) => part.text ?? '').join('\n');
    expect(text).toContain('Session started');
    expect(text).toContain('AVIDS2/http-project-a');
    expect(text).toContain('Project:');
    expect(toolResult.structuredContent?.binding).toMatchObject({
      version: '1',
      state: 'resolved',
      source: 'explicit-project-root',
      explicit: true,
      projectId: 'AVIDS2/http-project-a',
      transport: 'legacy-http',
    });
    expect(toolResult.structuredContent.binding.projectRootHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(toolResult.structuredContent.binding.dataDirHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(text).not.toContain('Agent ID:');
  });

  it('should only add an HTTP session to the team roster when joinTeam is true', async () => {
    const sessionId = await initSession();

    const startResponse = await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'memorix_session_start',
        arguments: { agent: 'team-opt-in', agentType: 'windsurf', projectRoot: projectADir },
      },
      id: 110,
    }, sessionId);

    const startResult = CallToolResultSchema.parse(startResponse.json?.result);
    expect(startResult.isError).toBeFalsy();
    const startText = startResult.content.map((part: any) => part.text ?? '').join('\n');
    expect(startText).not.toContain('Agent ID:');

    const statusWithoutJoin = await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'team_manage',
        arguments: { action: 'status' },
      },
      id: 111,
    }, sessionId);
    const statusWithoutJoinResult = CallToolResultSchema.parse(statusWithoutJoin.json?.result);
    const statusWithoutJoinText = statusWithoutJoinResult.content.map((part: any) => part.text ?? '').join('\n');
    expect(statusWithoutJoinText).toContain('No agents registered');

    const joinResponse = await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'memorix_session_start',
        arguments: {
          agent: 'team-opt-in',
          agentType: 'windsurf',
          projectRoot: projectADir,
          joinTeam: true,
        },
      },
      id: 112,
    }, sessionId);

    const joinResult = CallToolResultSchema.parse(joinResponse.json?.result);
    expect(joinResult.isError).toBeFalsy();
    const joinText = joinResult.content.map((part: any) => part.text ?? '').join('\n');
    expect(joinText).toContain('Agent ID:');

    const statusWithJoin = await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'team_manage',
        arguments: { action: 'status' },
      },
      id: 113,
    }, sessionId);
    const statusWithJoinResult = CallToolResultSchema.parse(statusWithJoin.json?.result);
    const statusWithJoinText = statusWithJoinResult.content.map((part: any) => part.text ?? '').join('\n');
    expect(statusWithJoinText).toContain('1 active / 1 total');
    expect(statusWithJoinText).toContain('team-opt-in');
  });

  it('should support dual session parallel binding to different projects', async () => {
    const sidA = await initSession();
    const sidB = await initSession();

    // Session A binds to project-a
    const resA = await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'memorix_session_start',
        arguments: { agent: 'parallel-a', projectRoot: projectADir },
      },
      id: 201,
    }, sidA);

    // Session B binds to project-b
    const resB = await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'memorix_session_start',
        arguments: { agent: 'parallel-b', projectRoot: projectBDir },
      },
      id: 202,
    }, sidB);

    const resultA = CallToolResultSchema.parse(resA.json?.result);
    const resultB = CallToolResultSchema.parse(resB.json?.result);

    expect(resultA.isError).toBeFalsy();
    expect(resultB.isError).toBeFalsy();

    const textA = resultA.content.map((part: any) => part.text ?? '').join('\n');
    const textB = resultB.content.map((part: any) => part.text ?? '').join('\n');

    // Each session should be in its own project bucket
    expect(textA).toContain('AVIDS2/http-project-a');
    expect(textB).toContain('AVIDS2/http-project-b');
    // No cross-contamination
    expect(textA).not.toContain('http-project-b');
    expect(textB).not.toContain('http-project-a');
  });

  it('names the only nested repository and refuses an ambiguous parent (#473)', async () => {
    const outer = path.join(testDir, 'multi-root');
    const alpha = path.join(outer, 'alpha');
    await createFakeGitRepo(alpha, 'https://github.com/example/nested-alpha.git');
    const bind = async (session: string, projectRoot: string) => {
      const res = await mcpPost({ jsonrpc: '2.0', id: 317, method: 'tools/call',
        params: { name: 'memorix_session_start', arguments: { projectRoot } } }, session);
      return CallToolResultSchema.parse(res.json.result);
    };
    const session = await initSession();
    const single = await bind(session, outer);
    expect(single.isError).toBeFalsy();
    expect(single.content[0].text).toContain(alpha);
    expect((await bind(session, outer)).isError).toBeFalsy();
    await createFakeGitRepo(path.join(outer, 'zeta'), 'https://github.com/example/nested-zeta.git');
    const ambiguous = await bind(await initSession(), outer);
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.content[0].text).toMatch(/alpha.*zeta/s);
    expect((await bind(session, outer)).isError).toBe(true);
    expect((await bind(session, alpha)).isError).toBeFalsy();
  });

  it('tells the caller when a named update restores an archived memory (#474)', async () => {
    const session = await initSession();
    let id = 321;
    async function call(name: string, args: Record<string, unknown>) {
      const res = await mcpPost({ jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name, arguments: args } }, session);
      const result = CallToolResultSchema.parse(res.json.result);
      expect(result.isError).toBeFalsy();
      return String(result.content[0].text);
    }
    await call('memorix_session_start', { projectRoot: projectADir });
    const settings = { entityName: 'build', topicKey: 'build/cache-474', type: 'decision',
      title: 'Build cache directory', narrative: 'Use volume A for local build cache.' };
    const first = await call('memorix_store', settings);
    const obs = Number(first.match(/observation #(\d+)/i)?.[1]);
    expect(obs).toBeGreaterThan(0);
    await call('memorix_resolve', { ids: [obs], status: 'archived' });
    const restored = await call('memorix_store', { ...settings, narrative: 'Use volume B for local build cache.' });
    expect(restored).toContain('restored from archived');
    expect(restored).toContain('#' + obs);
    expect(await call('memorix_store', { ...settings, narrative: 'Use volume C for local build cache.' })).not.toContain('restored');
  });

  it('should fail binding when projectRoot has no git repo', async () => {
    const noGitDir = path.join(testDir, 'no-git-here');
    await fs.mkdir(noGitDir, { recursive: true });

    const sessionId = await initSession();

    const response = await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'memorix_session_start',
        arguments: { agent: 'test-nogit', projectRoot: noGitDir },
      },
      id: 300,
    }, sessionId);

    const toolResult = CallToolResultSchema.parse(response.json?.result);
    expect(toolResult.isError).toBe(true);
    const text = toolResult.content.map((part: any) => part.text ?? '').join('\n');
    expect(text).toContain('Cannot bind session to project');
    expect(text).toContain('No git repository found');
  });

  it('should use bound project context for memorix_store after session_start', async () => {
    const sessionId = await initSession();

    // Bind to project A
    await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'memorix_session_start',
        arguments: { agent: 'store-test', projectRoot: projectADir },
      },
      id: 401,
    }, sessionId);

    // Store an observation — should go into project A's context
    const storeRes = await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'memorix_store',
        arguments: {
          entityName: 'http-bind-test',
          type: 'discovery',
          title: 'HTTP binding test observation',
          narrative: 'This observation should be stored in project A context',
        },
      },
      id: 402,
    }, sessionId);

    const storeResult = CallToolResultSchema.parse(storeRes.json?.result);
    expect(storeResult.isError).toBeFalsy();
    const storeText = storeResult.content.map((part: any) => part.text ?? '').join('\n');
    expect(storeText).toContain('AVIDS2/http-project-a');

    // Search should also be scoped to project A
    const searchRes = await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'memorix_search',
        arguments: { query: 'HTTP binding test' },
      },
      id: 403,
    }, sessionId);

    const searchResult = CallToolResultSchema.parse(searchRes.json?.result);
    expect(searchResult.isError).toBeFalsy();
    const searchText = searchResult.content.map((part: any) => part.text ?? '').join('\n');
    expect(searchText).toContain('HTTP binding test');
  }, 30000);

  it('should mark explicitly joined agent inactive on transport close', async () => {
    const sessionId = await initSession();

    const startRes = await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'memorix_session_start',
        arguments: { agent: 'close-cleanup-test', projectRoot: projectADir, joinTeam: true },
      },
      id: 450,
    }, sessionId);

    const startResult = CallToolResultSchema.parse(startRes.json?.result);
    expect(startResult.isError).toBeFalsy();
    const startText = startResult.content.map((part: any) => part.text ?? '').join('\n');
    const agentIdMatch = startText.match(/Agent ID: ([^\s]+) \(instance:/);
    expect(agentIdMatch).toBeTruthy();
    const agentId = agentIdMatch![1];

    const statusBefore = await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'team_manage',
        arguments: { action: 'status' },
      },
      id: 451,
    }, sessionId);
    const statusBeforeResult = CallToolResultSchema.parse(statusBefore.json?.result);
    const statusBeforeText = statusBeforeResult.content.map((part: any) => part.text ?? '').join('\n');
    expect(statusBeforeText).toContain('[active] close-cleanup-test');

    const deleteRes = await fetch(`${BASE_URL}/mcp`, {
      method: 'DELETE',
      headers: {
        'Accept': 'application/json, text/event-stream',
        'Mcp-Session-Id': sessionId,
      },
    });
    expect(deleteRes.status).toBe(200);

    await new Promise(resolve => setTimeout(resolve, 100));

    const observerSessionId = await initSession();
    await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'memorix_session_start',
        arguments: { agent: 'close-cleanup-observer', projectRoot: projectADir },
      },
      id: 452,
    }, observerSessionId);

    const statusAfter = await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'team_manage',
        arguments: { action: 'status' },
      },
      id: 453,
    }, observerSessionId);
    const statusAfterResult = CallToolResultSchema.parse(statusAfter.json?.result);
    const statusAfterText = statusAfterResult.content.map((part: any) => part.text ?? '').join('\n');
    expect(statusAfterText).toContain(`[inactive] close-cleanup-test (${agentId.slice(0, 8)})`);
  });

  it('should treat team_manage join as the current session identity source', async () => {
    const sessionId = await initSession();

    const startRes = await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'memorix_session_start',
        arguments: { agent: 'manual-join-session', projectRoot: projectADir },
      },
      id: 454,
    }, sessionId);
    const startResult = CallToolResultSchema.parse(startRes.json?.result);
    expect(startResult.isError).toBeFalsy();
    const startText = startResult.content.map((part: any) => part.text ?? '').join('\n');
    expect(startText).not.toContain('Agent ID:');

    const joinRes = await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'team_manage',
        arguments: {
          action: 'join',
          name: 'manual-join-session',
          agentType: 'windsurf',
          instanceId: 'manual-join-instance',
        },
      },
      id: 455,
    }, sessionId);
    const joinResult = CallToolResultSchema.parse(joinRes.json?.result);
    expect(joinResult.isError).toBeFalsy();
    const joinText = joinResult.content.map((part: any) => part.text ?? '').join('\n');
    const joinAgentIdMatch = joinText.match(/ID: ([^\)\n]+)/);
    expect(joinAgentIdMatch).toBeTruthy();
    const joinAgentId = joinAgentIdMatch![1];

    const deleteRes = await fetch(`${BASE_URL}/mcp`, {
      method: 'DELETE',
      headers: {
        'Accept': 'application/json, text/event-stream',
        'Mcp-Session-Id': sessionId,
      },
    });
    expect(deleteRes.status).toBe(200);
    await new Promise(resolve => setTimeout(resolve, 100));

    const observerSessionId = await initSession();
    await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'memorix_session_start',
        arguments: { agent: 'manual-join-observer', projectRoot: projectADir, joinTeam: true },
      },
      id: 456,
    }, observerSessionId);

    const statusAfter = await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'team_manage',
        arguments: { action: 'status' },
      },
      id: 457,
    }, observerSessionId);
    const statusAfterResult = CallToolResultSchema.parse(statusAfter.json?.result);
    const statusAfterText = statusAfterResult.content.map((part: any) => part.text ?? '').join('\n');
    expect(statusAfterText).toContain(`manual-join-session (${joinAgentId.slice(0, 8)}`);
  }, 30000);

  it('should fail closed when already bound + bad projectRoot is given', async () => {
    const sessionId = await initSession();

    // First: successfully bind to project A
    const bindRes = await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'memorix_session_start',
        arguments: { agent: 'rebind-test', projectRoot: projectADir },
      },
      id: 601,
    }, sessionId);
    const bindResult = CallToolResultSchema.parse(bindRes.json?.result);
    expect(bindResult.isError).toBeFalsy();
    const bindText = bindResult.content.map((part: any) => part.text ?? '').join('\n');
    expect(bindText).toContain('AVIDS2/http-project-a');

    // Second: attempt to re-bind with a path that has NO git repo
    const noGitDir = path.join(testDir, 'stale-path-no-git');
    await fs.mkdir(noGitDir, { recursive: true });

    const rebindRes = await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'memorix_session_start',
        arguments: { agent: 'rebind-test', projectRoot: noGitDir },
      },
      id: 602,
    }, sessionId);

    const rebindResult = CallToolResultSchema.parse(rebindRes.json?.result);
    // Must fail — must NOT silently reuse old project-a binding
    expect(rebindResult.isError).toBe(true);
    const rebindText = rebindResult.content.map((part: any) => part.text ?? '').join('\n');
    expect(rebindText).toContain('Cannot bind session to project');
    expect(rebindText).toContain('Refusing to silently reuse the old binding');
  });

  it('should not override explicit projectRoot binding via roots notification', async () => {
    // Use the MCP Client SDK so we can send roots notifications
    const client = new Client(
      { name: 'roots-override-test', version: '1.0.0' },
      { capabilities: { roots: { listChanged: true } } },
    );

    // Client advertises project-b as root
    client.setRequestHandler(ListRootsRequestSchema, async () => ({
      roots: [{ uri: pathToFileURL(projectBDir).href, name: 'project-b' }],
    }));

    const transport = new StreamableHTTPClientTransport(new URL(`${BASE_URL}/mcp`));

    try {
      await client.connect(transport);

      // Step 1: Explicitly bind to project-a via projectRoot
      const bindRes = await client.request({
        method: 'tools/call',
        params: {
          name: 'memorix_session_start',
          arguments: { agent: 'roots-override-test', projectRoot: projectADir },
        },
      }, CallToolResultSchema);

      const bindText = bindRes.content?.[0]?.text ?? '';
      expect(bindText).toContain('AVIDS2/http-project-a');

      // Step 2: Fire roots changed notification (advertising project-b)
      await client.sendRootsListChanged();
      await new Promise(resolve => setTimeout(resolve, 200));

      // Step 3: Call session_start again WITHOUT projectRoot — its response always
      // shows "Project: <name> (<id>)" which directly proves the bound context.
      const verifyRes = await client.request({
        method: 'tools/call',
        params: {
          name: 'memorix_session_start',
          arguments: { agent: 'roots-override-verify' },
        },
      }, CallToolResultSchema);

      const verifyText = verifyRes.content?.[0]?.text ?? '';
      // Project context must still be project-a, NOT switched to project-b by roots
      expect(verifyText).toContain('AVIDS2/http-project-a');
      expect(verifyText).not.toContain('http-project-b');
    } finally {
      await transport.close();
    }
  });

  it('should succeed when rebinding via alias path (same canonical project)', async () => {
    // Create an alias directory with the same git remote as project-a
    const projectAAliasDir = path.join(testDir, 'project-a-alias');
    await fs.mkdir(projectAAliasDir, { recursive: true });
    await createFakeGitRepo(projectAAliasDir, 'https://github.com/AVIDS2/http-project-a.git');

    const sessionId = await initSession();

    // First: bind to project-a
    const bindRes = await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'memorix_session_start',
        arguments: { agent: 'alias-rebind', projectRoot: projectADir },
      },
      id: 701,
    }, sessionId);
    const bindResult = CallToolResultSchema.parse(bindRes.json?.result);
    expect(bindResult.isError).toBeFalsy();
    const bindText = bindResult.content.map((part: any) => part.text ?? '').join('\n');
    expect(bindText).toContain('AVIDS2/http-project-a');

    // Second: rebind via alias path (different directory, same git remote = same canonical)
    // switchProject returns false (same canonical, no-op) → fallback path checks canonical ID match → success
    const rebindRes = await mcpPost({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        name: 'memorix_session_start',
        arguments: { agent: 'alias-rebind', projectRoot: projectAAliasDir },
      },
      id: 702,
    }, sessionId);

    const rebindResult = CallToolResultSchema.parse(rebindRes.json?.result);
    // Should succeed — same canonical project, just a different path
    expect(rebindResult.isError).toBeFalsy();
    const rebindText = rebindResult.content.map((part: any) => part.text ?? '').join('\n');
    expect(rebindText).toContain('AVIDS2/http-project-a');
  });

  it('should reject requests with invalid session ID', async () => {
    const res = await mcpPost(
      { jsonrpc: '2.0', method: 'tools/list', id: 5 },
      'nonexistent-session-id',
    );
    // Should get 400 because session doesn't exist and it's not an initialize request
    expect(res.status).toBe(400);
  });

  it('should handle CORS preflight', async () => {
    // Preflight with localhost origin should echo it back (localhost-only policy)
    const res = await fetch(`${BASE_URL}/mcp`, {
      method: 'OPTIONS',
      headers: { 'Origin': `http://127.0.0.1:${TEST_PORT}` },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(`http://127.0.0.1:${TEST_PORT}`);
    expect(res.headers.get('access-control-allow-methods')).toContain('POST');
  });
});
