/**
 * Native MCP v2 server runtime and request-scoped bridge.
 *
 * Registers Memorix's canonical domain tool modules directly onto the official
 * `@modelcontextprotocol/server` v2 `McpServer`, sharing `MemorixRuntime`
 * without instantiating a legacy v1 client/server `InMemoryTransport` loopback.
 */

import {
  fromJsonSchema,
  McpServer as ModernMcpServer,
} from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import { getMcpServerInfo } from './mcp-discovery.js';
import { isToolInProfile } from './tool-profile.js';
import {
  shouldAwaitProjectRuntime,
  type CreateMemorixServerOptions,
  type ToolRegistrar,
  type ZodRawShapeV4,
} from './server-context.js';
import { createMemorixRuntime } from './server-runtime.js';
import { registerAllMemorixTools } from './tools/index.js';
import type { ProjectBindingSource } from './request-context.js';

export interface ModernMcpBridgeOptions extends CreateMemorixServerOptions {
  projectRoot: string;
}

/**
 * Lifecycle hooks kept beside the v2 facade so transport adapters do not lose
 * Memorix-specific project binding and deferred maintenance behavior.
 */
export interface ModernMcpBridgeLifecycle {
  projectId: string;
  deferredInit: () => Promise<void>;
  activateProjectRuntime: () => Promise<void>;
  switchProject: (newCwd: string, source?: ProjectBindingSource) => Promise<boolean>;
  getProjectDataDir: () => string;
  isExplicitlyBound: () => boolean;
  handleTransportClose: () => void;
}

export type ModernMcpBridge = ModernMcpServer & {
  memorix: ModernMcpBridgeLifecycle;
};

let businessRuntimeQueue: Promise<unknown> = Promise.resolve();

/** Serialize access to the process-global store facade across concurrent HTTP requests. */
export function withBusinessRuntimeQueue<T>(work: () => Promise<T>): Promise<T> {
  const result = businessRuntimeQueue.then(work);
  businessRuntimeQueue = result.catch(() => undefined);
  return result;
}

export interface ModernMcpRuntime {
  projectId: string;
  getProjectDataDir: () => string;
  createBridge: () => ModernMcpBridge;
  close: () => Promise<void>;
}

interface RuntimePoolEntry {
  runtime: ModernMcpRuntime;
  refs: number;
  lastUsedAt: number;
}

interface CompiledModernTool {
  name: string;
  v2Config: {
    title?: string;
    description?: string;
    inputSchema: ReturnType<typeof fromJsonSchema>;
  };
  parseArgs: (rawArgs: unknown) => Record<string, unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: (args: any, signal?: AbortSignal) => Promise<any>;
}

/**
 * Reuses the project-scoped MemorixRuntime and pre-compiled tool schemas while
 * giving each v2 HTTP request a fresh protocol server instance, as required by
 * the official MCP v2 SDK.
 */
export class ModernMcpRuntimePool {
  private readonly entries = new Map<string, RuntimePoolEntry>();
  private readonly pending = new Map<string, Promise<RuntimePoolEntry>>();

  constructor(private readonly maxEntries = 32) {}

  async createBridge(
    key: string,
    create: () => Promise<ModernMcpRuntime>,
  ): Promise<ModernMcpBridge> {
    let entry = this.entries.get(key);
    if (!entry) {
      let pending = this.pending.get(key);
      if (!pending) {
        pending = create().then(runtime => {
          const created: RuntimePoolEntry = { runtime, refs: 0, lastUsedAt: Date.now() };
          this.entries.set(key, created);
          return created;
        });
        this.pending.set(key, pending);
      }
      try {
        entry = await pending;
      } finally {
        this.pending.delete(key);
      }
    }

    entry.refs++;
    entry.lastUsedAt = Date.now();
    const bridge = entry.runtime.createBridge();
    const close = bridge.close.bind(bridge);
    let released = false;
    bridge.close = async () => {
      try {
        await close();
      } finally {
        if (!released) {
          released = true;
          entry!.refs = Math.max(0, entry!.refs - 1);
          entry!.lastUsedAt = Date.now();
        }
      }
    };
    return bridge;
  }

  async evictIdle(): Promise<number> {
    let closed = 0;
    const idle = [...this.entries.entries()]
      .filter(([, entry]) => entry.refs === 0)
      .sort(([, left], [, right]) => left.lastUsedAt - right.lastUsedAt);
    for (const [key, entry] of idle) {
      if (this.entries.size <= this.maxEntries || entry.refs > 0) continue;
      this.entries.delete(key);
      await entry.runtime.close();
      closed++;
    }
    return closed;
  }

  async close(): Promise<void> {
    const entries = [...this.entries.values()];
    this.entries.clear();
    await Promise.all(entries.map(entry => entry.runtime.close().catch(() => undefined)));
  }

  stats(): { entries: number; activeRefs: number; pending: number } {
    return {
      entries: this.entries.size,
      activeRefs: [...this.entries.values()].reduce((sum, entry) => sum + entry.refs, 0),
      pending: this.pending.size,
    };
  }
}

/**
 * Compile a domain tool's zod/v4 input shape once into a Draft-07 JSON Schema
 * accepted by `@modelcontextprotocol/server`'s `fromJsonSchema`, avoiding
 * cross-instance Zod v3/v4 mismatches and per-request schema compilation.
 */
function compileModernTool(
  name: string,
  config: { title?: string; description?: string; inputSchema?: ZodRawShapeV4 },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: (args: any, signal?: AbortSignal) => Promise<any>,
): CompiledModernTool {
  const shape = config.inputSchema ?? {};
  const zodObject = z.object(shape);
  const jsonSchema = z.toJSONSchema(zodObject, {
    target: 'draft-7',
    unrepresentable: 'any',
    io: 'input',
  }) as Record<string, unknown>;

  return {
    name,
    v2Config: {
      ...(config.title ? { title: config.title } : {}),
      ...(config.description ? { description: config.description } : {}),
      inputSchema: fromJsonSchema(jsonSchema),
    },
    parseArgs: (rawArgs: unknown) => zodObject.parse(rawArgs ?? {}),
    handler,
  };
}

/**
 * Build a native MCP v2 runtime whose tools bind directly to Memorix's domain
 * handlers and canonical `MemorixRuntime` — no legacy v1 server/client bridge.
 */
export async function createModernMcpRuntime(
  options: ModernMcpBridgeOptions,
): Promise<ModernMcpRuntime> {
  const runtime = await createMemorixRuntime(
    options.projectRoot,
    undefined,
    {
      ...options,
      allowUntrackedFallback: options.allowUntrackedFallback ?? false,
      deferProjectInitUntilBound: options.deferProjectInitUntilBound ?? true,
      deferProjectRuntimeInit: options.deferProjectRuntimeInit ?? true,
    },
  );

  const compiledTools: CompiledModernTool[] = [];
  const collector: ToolRegistrar = {
    registerTool(
      name: string,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      config: any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      handler: (args: any, signal?: AbortSignal) => Promise<any>,
    ) {
      if (!isToolInProfile(name, runtime.context.toolProfile)) {
        return;
      }
      compiledTools.push(compileModernTool(name, config, handler));
    },
  };
  await registerAllMemorixTools(collector, runtime.context);

  const lifecycle: ModernMcpBridgeLifecycle = {
    get projectId() {
      return runtime.projectId;
    },
    deferredInit: runtime.deferredInit,
    activateProjectRuntime: runtime.activateProjectRuntime,
    switchProject: runtime.switchProject,
    getProjectDataDir: runtime.getProjectDataDir,
    isExplicitlyBound: runtime.isExplicitlyBound,
    handleTransportClose: runtime.handleTransportClose,
  };

  let closed = false;
  return {
    get projectId() {
      return runtime.projectId;
    },
    getProjectDataDir: runtime.getProjectDataDir,
    createBridge: () => {
      const requestServer = new ModernMcpServer(getMcpServerInfo()) as ModernMcpBridge;
      for (const tool of compiledTools) {
        requestServer.registerTool(
          tool.name,
          tool.v2Config,
          async (rawArgs, request) =>
            await withBusinessRuntimeQueue(async () => {
              await runtime.activateProjectRuntime();
              if (shouldAwaitProjectRuntime(tool.name)) {
                await runtime.context.ensureProjectRuntimeInitialized();
              }
              const parsedArgs = tool.parseArgs(rawArgs);
              return await tool.handler(parsedArgs, request.mcpReq.signal);
            }) as never,
        );
      }
      requestServer.memorix = lifecycle;
      return requestServer;
    },
    close: async () => {
      if (closed) return;
      closed = true;
      runtime.handleTransportClose();
    },
  };
}

export async function createModernMcpBridge(
  options: ModernMcpBridgeOptions,
): Promise<ModernMcpBridge> {
  const runtime = await createModernMcpRuntime(options);
  const bridge = runtime.createBridge();
  const close = bridge.close.bind(bridge);
  let closed = false;
  bridge.close = async () => {
    if (closed) return;
    closed = true;
    await close();
    await runtime.close();
  };
  return bridge;
}
