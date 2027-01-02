import { defineCommand } from 'citty';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { isAbsolute, join, relative, sep } from 'node:path';
import { createRequire } from 'node:module';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { createMcpHandler, fromJsonSchema, McpServer } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { z } from 'zod/v4';
import { getCliInvocation } from '../invocation.js';
import { parseTcpPort } from '../port.js';
import { parseJsonBody } from './serve-http.js';
import { withRemotePersonalGrant } from '../../project/personal-access.js';
import { personalInput, personalRequest, isMutation } from '../../remote/personal-contract.js';
import { runPersonalRequest } from '../../server/personal-memory.js';
import { getMcpServerInfo, MCP_MODERN_PROTOCOL_VERSION } from '../../server/mcp-discovery.js';

import { personalIds } from '../../remote/personal-admin.js';
import { reviewPersonalMemories, previewPersonalArchive, applyPersonalArchive } from '../../remote/personal-bulk.js';
import { previewPersonalErasure, applyPersonalErasure } from '../../remote/personal-erase.js';

type Config = {
  accessDir: string; dataDir: string; write: boolean; context: boolean;
  management?: boolean; erasure?: boolean;
};
const review = z.strictObject({
  before: z.iso.datetime().optional(), afterId: z.uuid().optional(),
  limit: z.int().min(1).max(100).optional(), archived: z.boolean().optional(),
});
const batch = z.strictObject({
  action: z.enum(['preview', 'apply']), mode: z.enum(['revoke', 'archive', 'erase']),
  ids: personalIds, except: z.array(z.uuid()).max(1000).optional(), digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
const reviewTool: Tool = {
  name: 'memorix_personal_review', description: 'Browse authorized personal records by ID. Age only filters review.',
  inputSchema: schema(review), annotations: { readOnlyHint: true, openWorldHint: false },
};
const batchTool: Tool = {
  name: 'memorix_personal_batch',
  description: 'Preview explicit IDs. Only after user approval apply that selection with its returned digest. Never auto-approve.',
  inputSchema: schema(batch), annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
};
const tools: Tool[] = [
  {
    name: 'memorix_personal_read', description: 'Inspect personal capabilities, list or show manual user memories.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: schema(personalInput.pick({ id: true, all: true, limit: true, activeOnly: true })
      .extend({ action: z.enum(['capabilities', 'list', 'show']) })),
  },
  {
    name: 'memorix_personal_context', description: 'Select relevant personal preferences for a task, preserving conditions.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: schema(z.strictObject({ action: z.literal('context'), task: z.string().min(1).max(4096) })),
  },
  {
    name: 'memorix_personal_write', description: 'Change a manual user memory only on explicit user instruction.',
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    inputSchema: schema(personalInput.omit({ all: true, limit: true, activeOnly: true, task: true })
      .extend({ action: z.enum(['add', 'replace', 'qualify', 'approve', 'archive', 'supersede']) })),
  },
];

function schema(input: z.ZodObject): Tool['inputSchema'] {
  return z.toJSONSchema(input, { target: 'draft-7', io: 'input' }) as Tool['inputSchema'];
}

const load = createRequire(import.meta.url);
function openStore(file: string, readOnly: boolean) {
  // Keep the Node-only prefix intact in the bundled CLI.
  const { DatabaseSync } = load('node:sqlite') as typeof import('node:sqlite');
  if (!lstatSync(file).isFile()) throw new Error('Expected a prepared personal memory store');
  const db = new DatabaseSync(file, { readOnly });
  try {
    db.exec('PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON');
    if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete') throw new Error('Expected rollback journal mode');
    if (!readOnly) db.exec('PRAGMA synchronous=FULL');
    for (const table of ['long_term_memories', 'long_term_memory_events', 'long_term_memory_evidence']) {
      db.prepare('SELECT id FROM ' + table + ' LIMIT 0');
    }
    return db;
  } catch (error) { db.close(); throw error; }
}

function reject(res: ServerResponse, status: number) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Personal request rejected' }));
}

export function createPersonalServer(config: Config) {
  const { accessDir, dataDir } = config;
  if (!isAbsolute(accessDir) || !isAbsolute(dataDir) || realpathSync(dataDir) === realpathSync(accessDir)) {
    throw new Error('Set separate absolute personal data and access directories');
  }
  const target = realpathSync(dataDir);
  for (const profile of [process.env.MEMORIX_DATA_DIR, join(homedir(), '.memorix')]) {
    if (!profile || !existsSync(profile)) continue;
    const tail = relative(realpathSync(profile), target);
    if (!isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep)) {
      throw new Error('Use a dedicated copy outside the local profile');
    }
  }
  const file = join(target, 'memorix.db');
  openStore(file, true).close();

  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store');
    const h = req.headersDistinct;
    if (h.host?.length !== 1 || !/^127\.0\.0\.1(?::\d{1,5})?$/.test(h.host[0]) ||
        h.origin || h['mcp-project-root'] || h['mcp-project-handle'] || h['mcp-session-id']) return reject(res, 403);
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ mode: 'remote-personal', version: 1 }));
      return;
    }
    if (req.url !== '/mcp' || req.method !== 'POST') return reject(res, 405);
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.headers.authorization ?? '')?.[1];
    const origins = h['mcp-project-origin'];
    if (!token || h.authorization?.length !== 1 || origins?.length !== 1) return reject(res, 403);
    const origin = origins[0];
    const body = await parseJsonBody(req, 256 * 1024);
    const bound = withRemotePersonalGrant(accessDir, token, origin, grant => grant);
    if (!bound) return reject(res, 403);
    const enabled = tools.filter(tool => tool.name === 'memorix_personal_read' ||
      (tool.name === 'memorix_personal_context' ? config.context : config.write && bound.canWrite));

    if (config.management) {
      enabled.push(reviewTool);
      if (config.write && bound.canWrite) enabled.push(config.erasure ? batchTool : {
        ...batchTool, inputSchema: schema(batch.extend({ mode: z.enum(['revoke', 'archive']) })),
      });
    }

    function call(name: string, args: unknown) {
      const error = (code: string) => ({ isError: true, structuredContent: { ok: false, code },
        content: [{ type: 'text' as const, text: code }] });
      if (name === reviewTool.name || name === batchTool.name) {
        if (!enabled.some(tool => tool.name === name)) return error('forbidden');
        // The SDK holds the live registry grant through its own synchronous
        // transaction. Do not nest a second grant or use the discovery snapshot.
        const ctx = { accessDir, dataDir: target, credential: token!, origin };
        const reply = (value: object) => {
          const data = { ok: true, origin, ...value };
          return { structuredContent: data, content: [{ type: 'text' as const, text: JSON.stringify(data) }] };
        };
        try {
          if (name === reviewTool.name) return reply(reviewPersonalMemories(ctx, review.parse(args)));
          const { action, mode, ids, except, digest } = batch.parse(args);
          if ((action === 'apply') !== (digest !== undefined)) return error('invalid_request');
          if (mode === 'erase') {
            if (!config.erasure || except !== undefined) return error('forbidden');
            return reply({ mode, ...(digest ? applyPersonalErasure(ctx, { ids }, digest) : previewPersonalErasure(ctx, { ids })) });
          }
          const selection = { ids, except, mode };
          return reply({ mode, ...(digest ? applyPersonalArchive(ctx, selection, digest) : previewPersonalArchive(ctx, selection)) });
        } catch (cause) {
          return error(cause instanceof z.ZodError ? 'invalid_request' : 'conflict');
        }
      }
      const parsed = personalRequest.safeParse(args);
      if (!parsed.success) return error('invalid_request');
      const mutation = isMutation(parsed.data);
      const required = mutation ? 'memorix_personal_write' :
        parsed.data.action === 'context' ? 'memorix_personal_context' : 'memorix_personal_read';
      if (name !== required || !enabled.some(tool => tool.name === name)) return error('forbidden');
      try {
        const result = withRemotePersonalGrant(accessDir, token!, origin, grant => {
          if (grant.ownerId !== bound!.ownerId || grant.projectId !== bound!.projectId) return null;
          const db = openStore(file, !mutation);
          try { return runPersonalRequest(db, grant, parsed.data, config); } finally { db.close(); }
        });
        if (!result?.ok) return error(result?.code ?? 'forbidden');
        const data = { ...result, origin };
        return { structuredContent: data, content: [{ type: 'text' as const, text: JSON.stringify(data) }] };
      } catch { return error('storage_error'); }
    }

    // Both SDKs are stateless here. No session can retain a device grant across requests.
    if (req.headers['mcp-protocol-version'] === MCP_MODERN_PROTOCOL_VERSION || req.headers['mcp-stateless'] === 'true') {
      const handler = toNodeHandler(createMcpHandler(() => {
        const server = new McpServer(getMcpServerInfo());
        for (const tool of enabled) {
          server.registerTool(tool.name, {
            description: tool.description, inputSchema: fromJsonSchema(tool.inputSchema), annotations: tool.annotations,
          }, async args => call(tool.name, args));
        }
        return server;
      }, { legacy: 'reject', responseMode: 'auto' }));
      await handler(req, res, body);
      return;
    }
    const server = new Server(getMcpServerInfo(), { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: enabled }));
    server.setRequestHandler(CallToolRequestSchema, ({ params }) => call(params.name, params.arguments));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once('close', () => { void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }
  return createServer((req, res) => {
    void handle(req, res).catch(error => {
      if (res.headersSent) return res.destroy();
      reject(res, error?.statusCode === 413 ? 413 : error instanceof SyntaxError ? 400 : 503);
    });
  });
}

export default defineCommand({
  meta: { name: 'serve-remote-personal', description: 'Serve verified personal memories over loopback HTTP MCP' },
  args: {
    port: { type: 'string', description: 'Loopback port' },
    'enable-writes': { type: 'boolean', description: 'Allow personal writes from explicitly authorized devices' },
    'enable-context': { type: 'boolean', description: 'Allow task-based personal briefs' },
    'enable-management': { type: 'boolean', description: 'Enable review and, with writes, batch withdrawal and archive' },
    'enable-erasure': { type: 'boolean', description: 'Also allow separately reviewed erasure of eligible archives' },
  },
  run: async ({ args }) => {
    const { actorId, projectRoot } = getCliInvocation();
    if (actorId || projectRoot) throw new Error('Personal service does not use local actors or checkouts');
    const port = parseTcpPort(args.port, 3213);
    const server = createPersonalServer({
      accessDir: process.env.MEMORIX_REMOTE_ACCESS_DIR ?? '',
      dataDir: process.env.MEMORIX_REMOTE_PERSONAL_DIR ?? '',
      write: args['enable-writes'] === true, context: args['enable-context'] === true,
      management: args['enable-management'] === true, erasure: args['enable-erasure'] === true,
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    process.once('SIGTERM', () => server.close());
    process.once('SIGINT', () => server.close());
    console.error('[memorix] Personal MCP listening on loopback port ' + port);
  },
});
