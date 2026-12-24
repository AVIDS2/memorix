/**
 * Memorix MCP Server
 *
 * Thin assembly entrypoint that binds the canonical MemorixRuntime and all
 * domain tool modules (src/server/tools/*) onto a legacy MCP v1 McpServer.
 *
 * The native MCP v2 path (src/server/modern-mcp-bridge.ts) reuses the exact
 * same runtime and domain tool modules directly without a v1↔v2 loopback bridge.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { KnowledgeGraphManager } from './memory/graph.js';
import { isToolInProfile } from './server/tool-profile.js';
import { getMcpServerInfo, registerMcpDiscovery } from './server/mcp-compat.js';
import type { MemorixRequestContext, ProjectBindingSource } from './server/request-context.js';
import {
  BOOTSTRAP_SAFE_TOOL_NAMES,
  shouldAwaitProjectRuntime,
  type CreateMemorixServerOptions,
  type ServerContext,
  type SharedTeamStore,
  type ToolRegistrar,
} from './server/server-context.js';
import { createMemorixRuntime } from './server/server-runtime.js';
import { registerAllMemorixTools } from './server/tools/index.js';

export {
  BOOTSTRAP_SAFE_TOOL_NAMES,
  shouldAwaitProjectRuntime,
  type CreateMemorixServerOptions,
  type SharedTeamStore,
};

/**
 * Profile-filtered and lazy-runtime-aware ToolRegistrar backed by MCP SDK v1.
 * Replaces the previous monkey-patch on `server.registerTool`.
 */
function createV1ToolRegistrar(server: McpServer, ctx: ServerContext): ToolRegistrar {
  return {
    registerTool(
      name: string,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      config: any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      handler: (args: any, signal?: AbortSignal) => Promise<any>,
    ) {
      if (!isToolInProfile(name, ctx.toolProfile)) {
        return;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const wrappedHandler = async (args: any, extra?: { signal?: AbortSignal }) => {
        if (shouldAwaitProjectRuntime(name)) {
          await ctx.ensureProjectRuntimeInitialized();
        }
        return await handler(args, extra?.signal);
      };
      // @modelcontextprotocol/sdk v1 accepts zod/v4 raw shapes at runtime.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (server.registerTool as (...args: any[]) => unknown)(name, config, wrappedHandler);
    },
  };
}

/**
 * Create and configure the Memorix MCP Server.
 */
export async function createMemorixServer(
  cwd?: string,
  existingServer?: McpServer,
  sharedTeam?: SharedTeamStore,
  options: CreateMemorixServerOptions = {},
): Promise<{
  server: McpServer;
  graphManager: KnowledgeGraphManager;
  projectId: string;
  deferredInit: () => Promise<void>;
  activateProjectRuntime: () => Promise<void>;
  switchProject: (newCwd: string, source?: ProjectBindingSource) => Promise<boolean>;
  getProjectDataDir: () => string;
  isExplicitlyBound: () => boolean;
  getRequestContext: () => MemorixRequestContext;
  handleTransportClose: () => void;
}> {
  const runtime = await createMemorixRuntime(cwd, sharedTeam, options);
  const serverInfo = getMcpServerInfo();
  const server = existingServer ?? new McpServer(serverInfo);
  registerMcpDiscovery(server, serverInfo);

  const registrar = createV1ToolRegistrar(server, runtime.context);
  await registerAllMemorixTools(registrar, runtime.context);

  return {
    server,
    get graphManager() {
      return runtime.graphManager;
    },
    get projectId() {
      return runtime.projectId;
    },
    deferredInit: runtime.deferredInit,
    activateProjectRuntime: runtime.activateProjectRuntime,
    switchProject: runtime.switchProject,
    getProjectDataDir: runtime.getProjectDataDir,
    isExplicitlyBound: runtime.isExplicitlyBound,
    getRequestContext: runtime.getRequestContext,
    handleTransportClose: runtime.handleTransportClose,
  };
}
