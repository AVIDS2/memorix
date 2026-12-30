/**
 * Shared server context and transport-agnostic tool registration contracts.
 *
 * Domain tool modules register against `ToolRegistrar` and read mutable project/session
 * state through `ServerContext`, keeping tool definitions completely decoupled from
 * MCP SDK v1 vs v2 transport mechanics.
 */

import type { z } from 'zod/v4';
import type { KnowledgeGraphManager } from '../memory/graph.js';
import type { RuntimeContext } from '../core/runtime-context.js';
import type { DerivedViewStatus } from '../core/derived-view.js';
import type { ObservationReader, ProjectInfo } from '../types.js';
import type { ToolProfile } from './tool-profile.js';
import type {
  MemorixRequestContext,
  ProjectBindingController,
  ProjectBindingHandle,
  ProjectBindingSource,
  ProjectBindingTransport,
} from './request-context.js';

/** Optional shared TeamStore — passed by serve-http so all sessions share state */
export interface SharedTeamStore {
  teamStore: import('../team/team-store.js').TeamStore;
}

export interface CreateMemorixServerOptions {
  allowUntrackedFallback?: boolean;
  deferProjectInitUntilBound?: boolean;
  /**
   * Register tools and return before loading the full project memory runtime.
   * Intended for stdio clients and registries where MCP initialize/tools/list must
   * complete quickly even when the local memory corpus is large.
   */
  deferProjectRuntimeInit?: boolean;
  dashboardMode?: 'standalone' | 'control-plane';
  dashboardPort?: number;
  toolProfile?: ToolProfile;
  /**
   * Product-scoped project binding. HTTP transports may keep it beside a
   * legacy session adapter today; no project operation reads session headers.
   */
  projectBinding?: ProjectBindingController;
  /** Transport label used only in the privacy-safe binding receipt. */
  bindingTransport?: ProjectBindingTransport;
  /** Shared process, separate SDK connections and project bindings. */
  sharedStdio?: boolean;
  /** Active stateless project handle metadata used only for diagnostics. */
  bindingHandle?: ProjectBindingHandle;
}

/**
 * These read-only tools operate directly on the project-scoped SQLite stores.
 * They are safe before the in-memory observation/Orama runtime is hydrated,
 * which keeps the first MCP request from turning deferred initialization into
 * a hidden synchronous barrier.
 */
export const BOOTSTRAP_SAFE_TOOL_NAMES = new Set([
  'memorix_project_context',
  'memorix_codegraph_status',
  'memorix_graph_context',
  'memorix_context_pack',
  'memorix_session_start',
]);

export function shouldAwaitProjectRuntime(toolName: string): boolean {
  return !BOOTSTRAP_SAFE_TOOL_NAMES.has(toolName);
}

export interface AutopilotRetrievalBoundary {
  projectId: string;
  issuedAt: number;
  coveredObservationIds: Set<number>;
  readOnly: boolean;
}

export type ToolTextResponse = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
};

export type ZodRawShapeV4 = Record<string, z.ZodTypeAny>;

export interface ToolRegistrationConfig<TShape extends ZodRawShapeV4 = ZodRawShapeV4> {
  title?: string;
  description?: string;
  inputSchema?: TShape;
}

export interface ToolRegistrar {
  registerTool<TShape extends ZodRawShapeV4>(
    name: string,
    config: ToolRegistrationConfig<TShape> & { inputSchema: TShape },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handler: (args: z.infer<z.ZodObject<TShape>>, signal?: AbortSignal) => Promise<any>,
  ): void;
  registerTool(
    name: string,
    config: { title?: string; description?: string },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handler: (args: Record<string, never>) => Promise<any>,
  ): void;
}

export interface ServerContext {
  readonly project: ProjectInfo;
  readonly projectDir: string;
  readonly projectResolved: boolean;
  readonly projectResolutionError: string | null;
  readonly graphManager: KnowledgeGraphManager;
  readonly runtimeContext: RuntimeContext;
  readonly teamStore: import('../team/team-store.js').TeamStore;
  readonly teamFeaturesEnabled: boolean;
  readonly toolProfile: ToolProfile;
  readonly dashboardMode: 'standalone' | 'control-plane';
  readonly configuredDashboardPort: number;
  readonly projectBinding: ProjectBindingController;
  readonly bindingTransport?: ProjectBindingTransport;
  readonly bindingHandle?: ProjectBindingHandle;

  readonly currentAgentId: string | undefined;
  setCurrentAgentId(agentId: string | undefined): void;

  getActiveAutopilotRetrievalBoundary(): AutopilotRetrievalBoundary | null;
  setAutopilotRetrievalBoundary(boundary: AutopilotRetrievalBoundary | null): void;

  requireResolvedProject(action: string): ToolTextResponse | null;
  getRequestContext(): MemorixRequestContext;
  getObservationReader(scope?: 'project' | 'global'): ObservationReader;
  requireExplicitAutopilotExpansion(toolName: string, purpose?: string): ToolTextResponse | null;
  blockCoveredAutopilotEvidence(toolName: string, observationIds: number[], force?: boolean): ToolTextResponse | null;
  blockReadOnlyAutopilotWrite(overrideReadOnly?: boolean): ToolTextResponse | null;

  ensureProjectRuntimeInitialized(): Promise<void>;
  switchProject(newCwd: string, source?: ProjectBindingSource): Promise<boolean>;
  getDerivedViewsStatus(): Promise<Record<string, DerivedViewStatus>>;
}
