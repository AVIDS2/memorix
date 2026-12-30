// Keep the installed discovery path independent of the storage, indexing and
// model graphs. The catalog is generated from the very same domain registrars.
import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server';
import { readFile } from 'node:fs/promises';
import { getMcpServerInfo } from '../server/mcp-discovery.js';
import { isToolInProfile } from '../server/tool-profile.js';
import type { ModernMcpBridgeOptions } from '../server/modern-mcp-bridge.js';
import type { StdioBridge } from './commands/serve-stdio.js';

type Library = typeof import('../server/modern-mcp-bridge.js');
type Runtime = Awaited<ReturnType<Library['createModernMcpRuntime']>>;
type Catalog = Awaited<ReturnType<Library['buildStdioCatalog']>>;

let sharedCatalog: Promise<Catalog> | undefined;
const schemas = new Map<string, ReturnType<typeof fromJsonSchema>>();
export let parkedRows: () => number | undefined = () => undefined;

export async function createLazyBridge(options: ModernMcpBridgeOptions): Promise<StdioBridge> {
  const catalog = await (sharedCatalog ??= readFile(new URL('./stdio-tools.json', import.meta.url), 'utf8')
    .then(raw => JSON.parse(raw) as Catalog)
    .catch(error => { sharedCatalog = undefined; throw error; }));
  const protocol = new McpServer(getMcpServerInfo());
  let pending: Promise<Runtime> | undefined;
  let runtime: Runtime | undefined;
  let closed = false;
  async function acquire(): Promise<Runtime> {
    if (closed) throw new Error('Memorix transport closed');
    pending ??= import(new URL('./stdio-runtime.js', import.meta.url).href)
      .then((library: Library) => {
        parkedRows = library.parkedRowCount;
        return library.withBusinessRuntimeQueue(() => library.createModernMcpRuntime(options));
      })
      .catch(error => { pending = undefined; throw error; });
    runtime = await pending;
    if (closed) throw new Error('Memorix transport closed');
    return runtime;
  }
  for (const { name, inputSchema: raw, ...config } of catalog) {
    if (!isToolInProfile(name, options.toolProfile ?? 'micro')) continue;
    let inputSchema = schemas.get(name);
    if (!inputSchema) schemas.set(name, inputSchema = fromJsonSchema(raw));
    protocol.registerTool(name, { ...config, inputSchema },
      async (args, request) => (await acquire()).invoke(name, args, request.mcpReq.signal) as never);
  }
  const bridge = Object.assign(protocol, {
    memorix: {
      isExplicitlyBound: () => runtime?.lifecycle.isExplicitlyBound() ?? false,
      switchProject: async (...args: Parameters<Runtime['lifecycle']['switchProject']>) =>
        (await acquire()).lifecycle.switchProject(...args),
    },
  });
  const close = protocol.close.bind(protocol);
  bridge.close = async () => {
    if (closed) return;
    closed = true;
    try { await close(); }
    finally { await (await pending?.catch(() => undefined))?.close(); }
  };
  return bridge;
}
