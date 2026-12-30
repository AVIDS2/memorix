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
  type ServerContext,
  type ZodRawShapeV4,
} from './server-context.js';
import { createMemorixRuntime, hasActiveMaintenance } from './server-runtime.js';
import { parkObservationIndex, parkedRowCount, wakeObservationIndex } from '../memory/observations.js';
import { shrinkIdlePages } from '../store/sqlite-db.js';
import { releaseIdleSemanticIndexes } from '../search/semantic-index.js';
import { releaseIdleEmbeddingModel } from '../embedding/provider.js';
import { resourcePolicy } from '../config/resources.js';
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
let standbyTimer: ReturnType<typeof setTimeout> | undefined;
let activity = 0;
export { parkedRowCount };

// Sleep in the same serialized queue as tool calls. Never close a session,
// discard a binding or interrupt an in-flight tool to free memory.
function scheduleStandby(ticket: number) {
  if (ticket !== activity) return;
  const delay = resourcePolicy().standbyMs;
  if (!delay) return;
  standbyTimer = setTimeout(() => {
    const sleep = businessRuntimeQueue.then(async () => {
      if (ticket !== activity) return;
      if (hasActiveMaintenance()) return scheduleStandby(ticket);
      await parkObservationIndex();
      await releaseIdleSemanticIndexes();
      await releaseIdleEmbeddingModel();
      shrinkIdlePages();
    });
    businessRuntimeQueue = sleep.catch(() => {});
  }, Math.max(6000, delay)).unref();
}

function sharedWork<T>(work: () => Promise<T>) {
  const ticket = ++activity;
  clearTimeout(standbyTimer);
  return withBusinessRuntimeQueue(async () => {
    if (parkedRowCount() !== undefined) await wakeObservationIndex();
    return work();
  }).finally(() => scheduleStandby(ticket));
}

/** Serialize access to the process-global store facade across concurrent HTTP requests. */
export function withBusinessRuntimeQueue<T>(work: () => Promise<T>): Promise<T> {
  const result = businessRuntimeQueue.then(work);
  // The queue must not retain the last (potentially large) tool response while idle.
  businessRuntimeQueue = result.then(() => undefined, () => undefined);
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
  jsonSchema: Record<string, unknown>;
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

    const bridge = entry.runtime.createBridge();
    entry.refs++;
    entry.lastUsedAt = Date.now();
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
type ToolSchema = Omit<CompiledModernTool, 'handler'>;
// Only immutable domain schema definitions are shared. Never cache a handler,
// project context, SDK session, or user-provided tool name.
const stdioSchemas = new Map<string, ToolSchema>();

function compileModernTool(
  name: string,
  config: { title?: string; description?: string; inputSchema?: ZodRawShapeV4 },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: (args: any, signal?: AbortSignal) => Promise<any>,
): CompiledModernTool {
  return { ...compileSchema(name, config), handler };
}

function compileSchema(name: string, config: Parameters<typeof compileModernTool>[1]): ToolSchema {
  const shape = config.inputSchema ?? {};
  const zodObject = z.object(shape);
  const jsonSchema = z.toJSONSchema(zodObject, {
    target: 'draft-7',
    unrepresentable: 'any',
    io: 'input',
  }) as Record<string, unknown>;

  return {
    name,
    jsonSchema,
    v2Config: {
      ...(config.title ? { title: config.title } : {}),
      ...(config.description ? { description: config.description } : {}),
      inputSchema: fromJsonSchema(jsonSchema),
    },
    parseArgs: (rawArgs: unknown) => zodObject.parse(rawArgs ?? {}),
  };
}

// Only called by the package builder. Registrars describe their input shapes
// without running any handlers, opening databases or inspecting a workspace.
export async function buildStdioCatalog() {
  const catalog: Array<{ name: string; title?: string; description?: string; inputSchema: Record<string, unknown> }> = [];
  await registerAllMemorixTools({
    registerTool(...[name, config, handler]: Parameters<typeof compileModernTool>) {
      const { jsonSchema } = compileModernTool(name, config, handler);
      catalog.push({ name, title: config.title, description: config.description, inputSchema: jsonSchema });
    },
  }, {toolProfile: 'full'} as ServerContext);
  return catalog;
}

/**
 * Build a native MCP v2 runtime whose tools bind directly to Memorix's domain
 * handlers and canonical `MemorixRuntime` — no legacy v1 server/client bridge.
 */
export async function createModernMcpRuntime(
  options: ModernMcpBridgeOptions,
): Promise<ModernMcpRuntime & {
  lifecycle: ModernMcpBridgeLifecycle;
  invoke(name: string, args: unknown, signal?: AbortSignal): Promise<unknown>;
}> {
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
      if (options.sharedStdio) {
        let schema = stdioSchemas.get(name);
        if (!schema) stdioSchemas.set(name, schema = compileSchema(name, config));
        compiledTools.push({ ...schema, handler });
      } else {
        compiledTools.push(compileModernTool(name, config, handler));
      }
    },
  };
  await registerAllMemorixTools(collector, runtime.context);

  const lifecycle: ModernMcpBridgeLifecycle = {
    get projectId() {
      return runtime.projectId;
    },
    deferredInit: runtime.deferredInit,
    activateProjectRuntime: runtime.activateProjectRuntime,
    switchProject: options.sharedStdio
      ? (...args) => sharedWork(async () => !closed && runtime.switchProject(...args))
      : runtime.switchProject,
    getProjectDataDir: runtime.getProjectDataDir,
    isExplicitlyBound: runtime.isExplicitlyBound,
    handleTransportClose: runtime.handleTransportClose,
  };

  const byName = new Map(compiledTools.map(tool => [tool.name, tool]));
  const enqueue = options.sharedStdio ? sharedWork : withBusinessRuntimeQueue;
  const invoke = (name: string, rawArgs: unknown, signal?: AbortSignal) => enqueue(async () => {
    const tool = byName.get(name);
    if (!tool || closed) throw new Error('Unavailable Memorix tool: ' + name);
    await runtime.activateProjectRuntime();
    if (shouldAwaitProjectRuntime(name)) await runtime.context.ensureProjectRuntimeInitialized();
    return tool.handler(tool.parseArgs(rawArgs), signal);
  });
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function onFirstCall() {
    if (timer || closed || options.bindingTransport !== 'stdio') return;
    timer = setTimeout(() => {
      const init = options.sharedStdio ? sharedWork(async () => {
        if (closed) return;
        await runtime.activateProjectRuntime();
        await lifecycle.deferredInit();
      }) : lifecycle.deferredInit();
      init.catch(error => console.error('[memorix] Deferred init error:', error));
    }, 5000);
    timer.unref?.();
  }
  const dispatch = (name: string, args: unknown, signal?: AbortSignal) => {
    onFirstCall();
    return invoke(name, args, signal);
  };
  return {
    lifecycle,
    invoke: dispatch,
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
          async (rawArgs, request) => await dispatch(tool.name, rawArgs, request.mcpReq.signal) as never,
        );
      }
      requestServer.memorix = lifecycle;
      return requestServer;
    },
    close: async () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      if (options.sharedStdio) await withBusinessRuntimeQueue(async () => runtime.handleTransportClose());
      else runtime.handleTransportClose();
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
