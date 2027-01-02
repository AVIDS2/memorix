import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, isInitializeRequest, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { createMcpHandler, fromJsonSchema, McpServer } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { z } from 'zod/v4';
import { parseTcpPort } from '../cli/port.js';
import { getMcpServerInfo, createMcpStartupDiscoverResult, MCP_MODERN_PROTOCOL_VERSION } from './mcp-discovery.js';
import {
  bindRead, rankedPage, readBoundPage, stillAuthorized, validateReadFiles, type ReadBinding, type RemoteReadPaths,
} from './remote-read-access.js';
import { createSnapshotQuery } from './snapshot-query.js';

const definitions = {
  memorix_session_start: {
    description: 'Return the authorized project and read capabilities without recording a session.',
    schema: z.strictObject({ agent: z.string().min(1).max(128).optional() }),
  },
  memorix_search: {
    description: 'Project-only search. Omit mode and quality for legacy literal order, or request ranked retrieval.',
    schema: z.strictObject({
      query: z.string().trim().min(1).max(512).refine(value => !value.includes('\0')),
      limit: z.number().int().min(1).max(50).optional(),
      scope: z.literal('project').optional(),
      quality: z.enum(['fast', 'balanced', 'thorough']).optional(),
      mode: z.enum(['keyword', 'hybrid', 'vector']).optional(),
    }),
  },
  memorix_detail: {
    description: 'Read up to 20 visible project observations. Omit hidden or missing IDs.',
    schema: z.strictObject({ ids: z.array(z.number().int().positive().safe()).min(1).max(20) }),
  },
};

const tools: Tool[] = Object.entries(definitions).map(([name, entry]) => ({
  name, description: entry.description, annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: z.toJSONSchema(entry.schema, { target: 'draft-7', io: 'input' }) as Tool['inputSchema'],
}));

const modernTools = tools.map(tool => ({ ...tool, inputSchema: fromJsonSchema(tool.inputSchema) }));

function toolError(message: string) {
  return { isError: true, content: [{ type: 'text' as const, text: message }] };
}

async function call(paths: RemoteReadPaths, binding: ReadBinding, name: string, args: unknown) {
  try {
    let data, retrieval;
    if (name === 'memorix_search') {
      const parsed = definitions.memorix_search.schema.parse(args);
      if (parsed.mode || parsed.quality) {
        const page = await rankedPage(paths, binding, {
          query: parsed.query, limit: parsed.limit ?? 20, quality: parsed.quality ?? 'balanced',
          mode: parsed.mode ?? (parsed.quality === 'fast' ? 'keyword' : 'hybrid'),
        });
        if (!page) return toolError('Access denied');
        ({ data, retrieval } = page);
      } else {
        data = readBoundPage(paths, binding, { action: 'search', query: parsed.query, limit: parsed.limit ?? 20 });
      }
    } else if (name === 'memorix_detail') {
      const parsed = definitions.memorix_detail.schema.parse(args);
      data = readBoundPage(paths, binding, { action: 'detail', ids: parsed.ids });
    } else if (name === 'memorix_session_start') {
      definitions.memorix_session_start.schema.parse(args);
      data = stillAuthorized(paths, binding) ? [] : null;
    } else return toolError('Unsupported read operation');
    if (data === null) return toolError('Access denied');
    const result = {
      binding: { projectId: binding.projectId, origin: binding.origin, mode: 'read-only',
        capabilities: { search: 'literal', ranked: true, detail: true, global: false, write: false } },
      data, ...(retrieval ? { retrieval } : {}),
    };
    return { structuredContent: result, content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
  } catch (error) {
    return toolError(error instanceof z.ZodError ? 'Invalid read request' : 'Read store unavailable');
  }
}

function reject(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message } }));
}

interface Session {
  transport: StreamableHTTPServerTransport;
  binding: ReadBinding;
  touched: number;
  active: number;
}

export async function startRemoteReadMcp(options: {
  host: string;
  port?: string;
  timeoutMs: number;
  local: (host: string | undefined, origin: string | undefined) => boolean;
  parseBody: (req: IncomingMessage, limit: number) => Promise<unknown>;
  ensureAccept: (req: IncomingMessage) => void;
}) {
  const { host, timeoutMs } = options;
  const port = parseTcpPort(options.port, 3211);
  const dataDir = process.env.MEMORIX_REMOTE_DATA_DIR;
  const accessDir = process.env.MEMORIX_REMOTE_ACCESS_DIR;
  if (!dataDir || !accessDir || !isAbsolute(dataDir) || !isAbsolute(accessDir) ||
      realpathSync(dataDir) === realpathSync(accessDir)) {
    throw new Error('Set separate absolute MEMORIX_REMOTE_DATA_DIR and MEMORIX_REMOTE_ACCESS_DIR paths');
  }
  const paths = { dataDir, accessDir, queryProvider: createSnapshotQuery() };
  validateReadFiles(paths);
  const sessions = new Map<string, Session>();
  let pending = 0;

  function expire() {
    for (const [id, entry] of sessions) {
      if (entry.active || !timeoutMs || Date.now() - entry.touched < timeoutMs) continue;
      sessions.delete(id);
      void entry.transport.close().catch(() => {});
    }
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store');
    const headers = req.headersDistinct;
    if (headers.host?.length !== 1 || !options.local(req.headers.host, req.headers.origin)) {
      return reject(res, 403, 'Local transport required');
    }
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', mode: 'remote-read-only' }));
      return;
    }
    if (req.url !== '/mcp') return reject(res, 404, 'Not found');
    if (req.method !== 'POST' && req.method !== 'DELETE') return reject(res, 405, 'Method not allowed');
    const secret = /^Bearer ([a-zA-Z0-9_-]{43})$/i.exec(req.headers.authorization ?? '')?.[1];
    if (!secret || headers.authorization?.length !== 1) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return reject(res, 401, 'Device credential required');
    }
    if (headers['mcp-project-root'] || headers['mcp-project-handle'] ||
        (headers['mcp-session-id'] && headers['mcp-session-id'].length !== 1)) {
      return reject(res, 400, 'Ambiguous selector');
    }
    const origins = headers['mcp-project-origin'];
    if (origins?.length !== 1 || !origins[0]) return reject(res, 403, 'Access denied');
    const bound = bindRead(paths, secret, origins[0]);
    if (!bound) return reject(res, 403, 'Access denied');
    const body = req.method === 'POST' ? await options.parseBody(req, 65536) : undefined;
    if (!stillAuthorized(paths, bound)) return reject(res, 403, 'Access denied');
    options.ensureAccept(req);
    const id = headers['mcp-session-id']?.[0];
    const modern = req.headers['mcp-protocol-version'] === MCP_MODERN_PROTOCOL_VERSION || req.headers['mcp-stateless'] === 'true';
    expire();
    if (id !== undefined) {
      if (modern) return reject(res, 400, 'Stateless requests cannot use a session');
      const session = sessions.get(id);
      if (!session || session.binding.digest !== bound.digest || session.binding.origin !== bound.origin ||
          session.binding.projectId !== bound.projectId || session.binding.accountId !== bound.accountId ||
          session.binding.deviceId !== bound.deviceId) return reject(res, 404, 'Initialize a new session');
      session.active++;
      try {
        await session.transport.handleRequest(req, res, body);
      } finally {
        session.touched = Date.now();
        session.active--;
      }
      return;
    }
    if (req.method === 'DELETE') return reject(res, 400, 'Session ID required');
    const message = body as { method?: string; id?: unknown; params?: { _meta?: unknown } };
    if (message?.method === 'server/discover' && !modern && !message.params?._meta) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: createMcpStartupDiscoverResult(getMcpServerInfo()) }));
      return;
    }
    if (modern || message?.method === 'server/discover') {
      const handler = toNodeHandler(createMcpHandler(() => {
        const server = new McpServer(getMcpServerInfo());
        for (const tool of modernTools) {
          server.registerTool(tool.name, {
            description: tool.description, inputSchema: tool.inputSchema, annotations: tool.annotations,
          }, async args => call(paths, bound, tool.name, args));
        }
        return server;
      }, { legacy: 'reject', responseMode: 'auto' }));
      await handler(req, res, body);
      return;
    }
    if (!isInitializeRequest(body)) return reject(res, 400, 'Initialize a session first');
    if (sessions.size + pending >= 64) {
      for (const [key, entry] of sessions) {
        if (entry.active || stillAuthorized(paths, entry.binding)) continue;
        sessions.delete(key);
        void entry.transport.close().catch(() => {});
      }
      if (sessions.size + pending >= 64) return reject(res, 429, 'Session limit reached');
    }
    const server = new Server(getMcpServerInfo(), { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
    server.setRequestHandler(CallToolRequestSchema, ({ params }) => call(paths, bound, params.name, params.arguments ?? {}));
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID, enableJsonResponse: true,
      onsessioninitialized: key => { sessions.set(key, { binding: bound, transport, touched: Date.now(), active: 0 }); },
    });
    transport.onclose = () => { if (transport.sessionId) sessions.delete(transport.sessionId); };
    pending++;
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } finally {
      pending--;
      if (!transport.sessionId) await transport.close();
    }
  }

  const http = createServer((req, res) => {
    void route(req, res).catch(error => {
      if (res.headersSent) return res.destroy();
      if (error?.statusCode === 413) return reject(res, 413, 'Payload too large');
      if (error instanceof SyntaxError) return reject(res, 400, 'Invalid JSON');
      reject(res, 503, 'Read service unavailable');
    });
  });
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(port, host, () => { http.off('error', reject); resolve(); });
  });
  const sweep = timeoutMs ? setInterval(expire, Math.min(timeoutMs, 60_000)).unref() : undefined;
  const stop = () => {
    clearInterval(sweep);
    http.close();
    for (const session of sessions.values()) void session.transport.close().catch(() => {});
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  console.error('[memorix] Remote read-only MCP listening on port ' + port);
}
