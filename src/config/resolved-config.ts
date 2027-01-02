import { parseRerankCandidateLimit } from '../rerank/policy.js';
import type { ThinkingLevel } from './toml-loader.js';
import { getMediaConfig } from './media-config.js';
import { homedir } from 'node:os';
import { existsSync } from 'node:fs';
import { getGitRoot } from '../project/detector.js';
import {
  getGlobalConfigTomlPath,
  getGlobalYamlPath,
  getLegacyConfigJsonPath,
  getProjectConfigTomlPath,
  getProjectYamlPath,
} from './config-paths.js';
import { loadFileConfig } from './legacy-loader.js';
import { loadTomlConfig, type MemorixTomlConfig } from './toml-loader.js';
import { loadYamlConfig, type MemorixYamlConfig } from './yaml-loader.js';
import { loadDotenv } from './dotenv-loader.js';
import { firstRetrievalStrategy, type RetrievalStrategy } from './retrieval-strategy.js';
import { getProviderSpec, normalizeProviderId, PROVIDER_REGISTRY } from './provider-registry.js';
import { isLiteLLMProvider } from '../llm/litellm.js';
import { parseFormationTimeoutMs } from '../server/formation-timeout.js';

export interface ResolvedLaneOptions {
  projectRoot?: string | null;
  homeDir?: string;
}

export interface ResolvedMemorixConfig {
  agent: {
    thinking?: ThinkingLevel;
    provider?: string;
    model?: string;
    baseUrl?: string;
    apiKey?: string;
  };
  memory: {
    inject?: 'full' | 'minimal' | 'silent' | 'auto';
    formation?: 'active' | 'shadow' | 'fallback';
    formationTimeoutMs: number;
    oramaHydrationThreshold?: number;
    userId?: string;
    autoCleanup?: boolean;
    syncAdvisory?: boolean;
    llm: {
      thinking?: ThinkingLevel;
      enabled?: boolean;
      provider?: string;
      model?: string;
      baseUrl?: string;
      apiKey?: string;
    };
  };
  embedding: {
    provider?: 'off' | 'fastembed' | 'transformers' | 'api' | 'auto' | string;
    model?: string;
    baseUrl?: string;
    apiKey?: string;
    dimensions?: number;
  };
  retrieval: {
    cjk: RetrievalStrategy;
    ascii: RetrievalStrategy;
  };
  rerank: {
    provider: 'off' | 'http';
    candidateLimit: number;
    model?: string;
    baseUrl?: string;
    apiKey?: string;
    /** False when a Memory LLM key exists and the rerank URL is a different host without a dedicated key. */
    canSendRequest: boolean;
  };
  git: {
    autoHook?: boolean;
    ingestOnCommit?: boolean;
    maxDiffSize?: number;
    skipMergeCommits?: boolean;
    excludePatterns?: string[];
    noiseKeywords?: string[];
  };
  codegraph: {
    excludePatterns?: string[];
    maxFileBytes?: number;
    autoRefresh: 'auto' | 'always' | 'never';
    externalContext: 'auto' | 'off';
    externalCommand?: string;
    externalTimeoutMs?: number;
  };
  server: {
    transport?: 'stdio' | 'http';
    dashboard?: boolean;
    dashboardPort?: number;
    port?: number;
    mcpMediaGeneration: boolean;
    mcpMediaTranscription: boolean;
  };
  sources: {
    toml: string[];
    legacy: string[];
    env: string[];
  };
}

export function getResolvedConfig(options: ResolvedLaneOptions = {}): ResolvedMemorixConfig {
  const homeDir = options.homeDir ?? homedir();
  const projectRoot = options.projectRoot === undefined ? getGitRoot() : options.projectRoot;

  // Make .env a first-class config source so every consumer of this resolved
  // config (embedding API key, LLM base URL, etc.) sees values from
  // ~/.memorix/.env / <project>/.env. loadDotenv() is idempotent — guarded by
  // a module-level `dotenvLoaded` flag — so repeat calls within one process
  // are essentially free, and it never overrides an already-set process env.
  loadDotenv(projectRoot === null ? undefined : projectRoot ?? undefined, { userHomeDir: homeDir });

  const toml = loadTomlConfig({ projectRoot: projectRoot ?? null, homeDir });
  const yaml = loadYamlConfig(projectRoot ?? null, { homeDir });
  const legacy = loadFileConfig(homeDir);
  const embeddingBaseUrl = first(process.env.MEMORIX_EMBEDDING_BASE_URL, toml.embedding?.base_url, yaml.embedding?.baseUrl, legacy.embeddingApi?.baseUrl);
  const openRouterEmbeddingApiKey = isOpenRouterUrl(embeddingBaseUrl) ? process.env.OPENROUTER_API_KEY : undefined;
  const requestyEmbeddingApiKey = isRequestyUrl(embeddingBaseUrl) ? process.env.REQUESTY_API_KEY : undefined;
  const embeddingProvider = first(process.env.MEMORIX_EMBEDDING, toml.embedding?.provider, yaml.embedding?.provider, legacy.embedding, 'off');
  // The proxy key reaches the embedding lane only when that lane is LiteLLM.
  const liteLLMEmbeddingApiKey = isLiteLLMProvider(embeddingProvider) ? process.env.LITELLM_API_KEY : undefined;
  const memoryLlmProvider = first(
    process.env.MEMORIX_LLM_PROVIDER,
    toml.memory?.llm?.provider,
    yaml.llm?.provider,
    legacy.llm?.provider,
  );
  const memoryLlmModel = first(
    process.env.MEMORIX_LLM_MODEL,
    toml.memory?.llm?.model,
    yaml.llm?.model,
    legacy.llm?.model,
  );
  const memoryLlmBaseUrl = firstNonBlank(
    process.env.MEMORIX_LLM_BASE_URL,
    toml.memory?.llm?.base_url,
    yaml.llm?.baseUrl,
    legacy.llm?.baseUrl,
  );
  const normalizedMemoryLlmProvider = normalizeProviderId(memoryLlmProvider);
  const memoryProviderSpec = getProviderSpec(normalizedMemoryLlmProvider);
  const usesPresetKeyOnly = memoryProviderSpec?.usesPresetKeyOnly ?? false;
  // A custom Xindu proxy needs its own explicit key. Other presets already
  // support regional or self-hosted URLs with their dedicated variables.
  const usePresetKey = memoryProviderSpec?.id !== 'xindu' || !memoryLlmBaseUrl
    || sameLlmEndpoint(memoryLlmBaseUrl, memoryProviderSpec.defaultBaseUrl);
  const dedicatedPresetKey = usePresetKey && usesPresetKeyOnly && memoryProviderSpec?.apiKeyEnv
    ? process.env[memoryProviderSpec.apiKeyEnv]
    : undefined;
  const openRouterMemoryLlmApiKey = isOpenRouterMemoryLane(normalizedMemoryLlmProvider, memoryLlmBaseUrl)
    ? process.env.OPENROUTER_API_KEY
    : undefined;
  const memoryLlmApiKey = toml.memory?.llm?.enabled === false ? undefined : firstNonBlank(
    process.env.MEMORIX_LLM_API_KEY,
    process.env.MEMORIX_API_KEY,
    toml.memory?.llm?.api_key,
    yaml.llm?.apiKey,
    legacy.llm?.apiKey,
    // Never borrow another provider's credentials for gateway presets.
    usesPresetKeyOnly ? dedicatedPresetKey : process.env.OPENAI_API_KEY,
    usesPresetKeyOnly ? undefined : process.env.ANTHROPIC_API_KEY,
    usesPresetKeyOnly ? undefined : openRouterMemoryLlmApiKey,
  );

  const resolved: ResolvedMemorixConfig = {
    agent: {
      thinking: toml.agent?.thinking ?? 'off',
      provider: first(
        process.env.MEMORIX_AGENT_PROVIDER,
        process.env.MEMORIX_AGENT_LLM_PROVIDER,
        toml.agent?.provider,
        yaml.agent?.provider,
        legacy.agent?.provider,
      ),
      model: first(
        process.env.MEMORIX_AGENT_MODEL,
        process.env.MEMORIX_AGENT_LLM_MODEL,
        toml.agent?.model,
        yaml.agent?.model,
        legacy.agent?.model,
      ),
      baseUrl: firstNonBlank(
        process.env.MEMORIX_AGENT_BASE_URL,
        process.env.MEMORIX_AGENT_LLM_BASE_URL,
        toml.agent?.base_url,
        yaml.agent?.baseUrl,
        legacy.agent?.baseUrl,
      ),
      apiKey: firstNonBlank(
        process.env.MEMORIX_AGENT_API_KEY,
        process.env.MEMORIX_AGENT_LLM_API_KEY,
        toml.agent?.api_key,
        yaml.agent?.apiKey,
        legacy.agent?.apiKey,
      ),
    },
    memory: {
      inject: first(toml.memory?.inject, yaml.behavior?.sessionInject),
      formation: first(
        normalizeFormationMode(process.env.MEMORIX_FORMATION_MODE),
        toml.memory?.formation,
        yaml.behavior?.formationMode,
      ),
      formationTimeoutMs: parseFormationTimeoutMs(process.env.MEMORIX_FORMATION_TIMEOUT_MS),
      oramaHydrationThreshold: parseNumber(process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD),
      userId: first(process.env.MEMORIX_USER_ID),
      autoCleanup: firstBool(toml.memory?.auto_cleanup, yaml.behavior?.autoCleanup),
      syncAdvisory: firstBool(toml.memory?.sync_advisory, yaml.behavior?.syncAdvisory),
      llm: {
        thinking: toml.memory?.llm?.thinking ?? 'off',
        enabled: toml.memory?.llm?.enabled,
        provider: memoryLlmProvider,
        model: memoryLlmModel,
        baseUrl: memoryLlmBaseUrl,
        apiKey: memoryLlmApiKey,
      },
    },
    embedding: {
      provider: embeddingProvider,
      model: first(process.env.MEMORIX_EMBEDDING_MODEL, toml.embedding?.model, yaml.embedding?.model, legacy.embeddingApi?.model),
      baseUrl: embeddingBaseUrl,
      apiKey: first(process.env.MEMORIX_EMBEDDING_API_KEY, toml.embedding?.api_key, yaml.embedding?.apiKey, legacy.embeddingApi?.apiKey, openRouterEmbeddingApiKey, requestyEmbeddingApiKey, liteLLMEmbeddingApiKey),
      dimensions: firstNumber(parseNumber(process.env.MEMORIX_EMBEDDING_DIMENSIONS), toml.embedding?.dimensions, yaml.embedding?.dimensions, legacy.embeddingApi?.dimensions),
    },
    retrieval: {
      cjk: firstRetrievalStrategy('vector', process.env.MEMORIX_RETRIEVAL_CJK, toml.retrieval?.cjk, yaml.retrieval?.cjk),
      ascii: firstRetrievalStrategy('hybrid', process.env.MEMORIX_RETRIEVAL_ASCII, toml.retrieval?.ascii, yaml.retrieval?.ascii),
    },
    rerank: resolveRerankLane({
      toml,
      yaml,
      memoryLlmApiKey,
      memoryLlmBaseUrl,
    }),
    git: {
      autoHook: firstBool(toml.git?.auto_hook, yaml.git?.autoHook),
      ingestOnCommit: firstBool(toml.git?.ingest_on_commit, yaml.git?.ingestOnCommit),
      maxDiffSize: firstNumber(toml.git?.max_diff_size, yaml.git?.maxDiffSize),
      skipMergeCommits: firstBool(toml.git?.skip_merge_commits, yaml.git?.skipMergeCommits),
      excludePatterns: firstArray(toml.git?.exclude_patterns, yaml.git?.excludePatterns),
      noiseKeywords: firstArray(toml.git?.noise_keywords, yaml.git?.noiseKeywords),
    },
    codegraph: {
      excludePatterns: firstArray(toml.codegraph?.exclude_patterns, yaml.codegraph?.excludePatterns),
      maxFileBytes: firstNumber(toml.codegraph?.max_file_bytes, yaml.codegraph?.maxFileBytes),
      autoRefresh: first(toml.codegraph?.auto_refresh, yaml.codegraph?.autoRefresh, 'auto')!,
      externalContext: first(
        normalizeExternalContext(process.env.MEMORIX_CODEGRAPH_EXTERNAL_CONTEXT),
        toml.codegraph?.external_context,
        yaml.codegraph?.externalContext,
        'auto',
      )!,
      externalCommand: first(
        process.env.MEMORIX_CODEGRAPH_EXTERNAL_COMMAND,
        toml.codegraph?.external_command,
        yaml.codegraph?.externalCommand,
      ),
      externalTimeoutMs: firstNumber(
        parseNumber(process.env.MEMORIX_CODEGRAPH_EXTERNAL_TIMEOUT_MS),
        toml.codegraph?.external_timeout_ms,
        yaml.codegraph?.externalTimeoutMs,
      ),
    },
    server: {
      transport: first(toml.server?.transport, yaml.server?.transport),
      dashboard: firstBool(toml.server?.dashboard, yaml.server?.dashboard),
      dashboardPort: firstNumber(toml.server?.dashboard_port, yaml.server?.dashboardPort),
      port: firstNumber(toml.server?.port, yaml.server?.port),
      mcpMediaGeneration: getMediaConfig(homeDir).generation,
      mcpMediaTranscription: getMediaConfig(homeDir).transcription,
    },
    sources: {
      toml: getExistingConfigSources([
        getGlobalConfigTomlPath(homeDir),
        ...(projectRoot ? [getProjectConfigTomlPath(projectRoot)] : []),
      ]),
      legacy: getExistingConfigSources([
        getGlobalYamlPath(homeDir),
        ...(projectRoot ? [getProjectYamlPath(projectRoot)] : []),
        getLegacyConfigJsonPath(homeDir),
      ]),
      env: getEnvSourceNames(),
    },
  };

  return resolved;
}

export function getResolvedConfigForCwd(cwd = process.cwd()): ResolvedMemorixConfig {
  return getResolvedConfig({ projectRoot: getGitRoot(cwd) });
}

/** Use the same provider inference when deciding whether two lanes can share settings. */
export function resolveMemoryProvider(provider?: string): string {
  const selected = normalizeProviderId(provider);
  if (selected) return selected;
  if (!process.env.OPENAI_API_KEY?.trim()) {
    if (process.env.ANTHROPIC_API_KEY?.trim()) return 'anthropic';
    if (process.env.OPENROUTER_API_KEY?.trim()) return 'openrouter';
  }
  return 'openai';
}

// The OpenAI-compatible transport treats a bare origin as /v1. Unlike
// reranking, an LLM endpoint never strips a trailing /rerank.
function sameLlmEndpoint(left: string, right?: string): boolean {
  if (!right) return false;
  const root = (value: string) => {
    const url = new URL(value);
    url.pathname = url.pathname.replace(/\/+$/, '') || '/v1';
    return url.href;
  };
  try {
    return root(left) === root(right);
  } catch {
    return false;
  }
}

export function canInheritMemoryKey({ agent, memory }: ResolvedMemorixConfig): boolean {
  const provider = resolveMemoryProvider(memory.llm.provider);
  const agentProvider = normalizeProviderId(agent.provider);
  if (agentProvider && agentProvider !== provider) return false;
  return !agent.baseUrl || sameLlmEndpoint(agent.baseUrl, memory.llm.baseUrl ?? getProviderSpec(provider)?.defaultBaseUrl);
}

export function getResolvedAgentLane(options: ResolvedLaneOptions = {}): ResolvedMemorixConfig['agent'] {
  const resolved = getResolvedConfig(options);
  const { agent, memory } = resolved;
  // An agent key must not be paired with another provider's address.
  const shared = canInheritMemoryKey(resolved) ? memory.llm : undefined;
  return {
    ...agent,
    provider: agent.provider ?? memory.llm.provider,
    model: agent.model ?? shared?.model,
    baseUrl: agent.baseUrl ?? shared?.baseUrl,
    apiKey: agent.apiKey ?? shared?.apiKey,
  };
}

export function getResolvedMemoryLane(options: ResolvedLaneOptions = {}): ResolvedMemorixConfig['memory'] {
  return getResolvedConfig(options).memory;
}

export function getResolvedEmbeddingLane(options: ResolvedLaneOptions = {}): ResolvedMemorixConfig['embedding'] {
  return getResolvedConfig(options).embedding;
}

export function getResolvedRerankLane(options: ResolvedLaneOptions = {}): ResolvedMemorixConfig['rerank'] {
  return getResolvedConfig(options).rerank;
}

export function resetResolvedConfigCache(): void {
  // Kept as a public test helper. File-level caches live in individual loaders.
}

function first<T>(...values: Array<T | null | undefined | ''>): T | undefined {
  return values.find((value): value is T => value !== undefined && value !== null && value !== '');
}

function firstNonBlank(...values: Array<string | null | undefined>): string | undefined {
  return values.map(value => value?.trim()).find(Boolean);
}

function firstBool(...values: Array<boolean | undefined>): boolean | undefined {
  return values.find((value): value is boolean => value !== undefined);
}

function firstNumber(...values: Array<number | undefined | null>): number | undefined {
  return values.find((value): value is number => value !== undefined && value !== null && Number.isFinite(value));
}

function firstArray<T>(...values: Array<T[] | undefined>): T[] | undefined {
  return values.find((value): value is T[] => Array.isArray(value));
}

function parseNumber(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function getExistingConfigSources(paths: string[]): string[] {
  return paths.filter((filePath) => existsSync(filePath));
}

function getEnvSourceNames(): string[] {
  return [
    'MEMORIX_AGENT_PROVIDER',
    'MEMORIX_AGENT_MODEL',
    'MEMORIX_AGENT_API_KEY',
    'MEMORIX_AGENT_BASE_URL',
    'MEMORIX_AGENT_LLM_PROVIDER',
    'MEMORIX_AGENT_LLM_MODEL',
    'MEMORIX_AGENT_LLM_API_KEY',
    'MEMORIX_AGENT_LLM_BASE_URL',
    'MEMORIX_LLM_PROVIDER',
    'MEMORIX_LLM_MODEL',
    'MEMORIX_LLM_API_KEY',
    'MEMORIX_LLM_BASE_URL',
    'MEMORIX_API_KEY',
    'MEMORIX_EMBEDDING',
    'MEMORIX_EMBEDDING_API_KEY',
    'MEMORIX_EMBEDDING_BASE_URL',
    'MEMORIX_EMBEDDING_MODEL',
    'MEMORIX_EMBEDDING_DIMENSIONS',
    'MEMORIX_RETRIEVAL_CJK',
    'MEMORIX_RETRIEVAL_ASCII',
    'MEMORIX_RERANK_PROVIDER',
    'MEMORIX_RERANK_CANDIDATE_LIMIT',
    'MEMORIX_RERANK_MODEL',
    'MEMORIX_RERANK_BASE_URL',
    'MEMORIX_RERANK_API_KEY',
    'MEMORIX_CODEGRAPH_EXTERNAL_CONTEXT',
    'MEMORIX_CODEGRAPH_EXTERNAL_COMMAND',
    'MEMORIX_CODEGRAPH_EXTERNAL_TIMEOUT_MS',
    'MEMORIX_FORMATION_MODE',
    'MEMORIX_FORMATION_TIMEOUT_MS',
    'MEMORIX_ORAMA_HYDRATION_THRESHOLD',
    'MEMORIX_USER_ID',
    'MEMORIX_MCP_MEDIA_GENERATION',
    'MEMORIX_MCP_MEDIA_TRANSCRIPTION',
    'MEMORIX_TRANSCRIPTION_PROVIDER', 'MEMORIX_TRANSCRIPTION_MODEL',
    'MINIMAX_API_KEY', 'MINIMAX_CN_API_KEY', 'MINIMAX_REGION',
    'MINIMAX_IMAGE_MODEL', 'MINIMAX_IMAGE_BASE_URL', 'MINIMAX_VIDEO_MODEL', 'MINIMAX_VIDEO_BASE_URL',
    'GROQ_API_KEY',
    ...Object.values(PROVIDER_REGISTRY).flatMap(spec => spec.apiKeyEnv ? [spec.apiKeyEnv] : []),
  ].filter((name) => process.env[name]);
}

function isOpenRouterUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.hostname.toLowerCase() === 'openrouter.ai' || url.hostname.toLowerCase().endsWith('.openrouter.ai');
  } catch {
    return /(^|\.)openrouter\.ai(?::|\/|$)/i.test(value);
  }
}

function isRequestyUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.hostname.toLowerCase() === 'requesty.ai' || url.hostname.toLowerCase().endsWith('.requesty.ai');
  } catch {
    return /(^|\.)requesty\.ai(?::|\/|$)/i.test(value);
  }
}

function isOpenRouterMemoryLane(provider: string | undefined, baseUrl: string | undefined): boolean {
  return provider?.trim().toLowerCase() === 'openrouter' || isOpenRouterUrl(baseUrl);
}

function normalizeExternalContext(value: string | undefined): 'auto' | 'off' | undefined {
  const normalized = value?.trim().toLowerCase();
  if (normalized === 'auto' || normalized === 'off') return normalized;
  return undefined;
}

function normalizeRerankProvider(value: string | undefined): 'off' | 'http' {
  const normalized = value?.trim().toLowerCase();
  if (normalized === 'http') return 'http';
  return 'off';
}

function resolveRerankLane(args: {
  toml: MemorixTomlConfig;
  yaml: MemorixYamlConfig;
  memoryLlmApiKey?: string;
  memoryLlmBaseUrl?: string;
}): ResolvedMemorixConfig['rerank'] {
  const provider = normalizeRerankProvider(first(
    process.env.MEMORIX_RERANK_PROVIDER,
    args.toml.rerank?.provider,
    args.yaml.rerank?.provider,
    'off',
  ));
  const model = first(
    process.env.MEMORIX_RERANK_MODEL,
    args.toml.rerank?.model,
    args.yaml.rerank?.model,
  );
  const explicitBaseUrl = first(
    process.env.MEMORIX_RERANK_BASE_URL,
    args.toml.rerank?.base_url,
    args.yaml.rerank?.baseUrl,
  );
  const baseUrl = provider === 'http'
    ? first(explicitBaseUrl, args.memoryLlmBaseUrl)
    : explicitBaseUrl;
  const dedicatedApiKey = first(
    process.env.MEMORIX_RERANK_API_KEY,
    args.toml.rerank?.api_key,
    args.yaml.rerank?.apiKey,
  );
  const sameEndpoint = provider === 'http' && sameTrustedEndpoint(baseUrl, args.memoryLlmBaseUrl);
  const inheritedApiKey = sameEndpoint ? args.memoryLlmApiKey : undefined;
  const apiKey = first(dedicatedApiKey, inheritedApiKey);
  const canSendRequest = provider === 'http' && Boolean(baseUrl)
    && (Boolean(apiKey) || !args.memoryLlmApiKey || sameEndpoint);

  const candidateLimit = parseRerankCandidateLimit(process.env.MEMORIX_RERANK_CANDIDATE_LIMIT);
  return { provider, model, baseUrl, apiKey, canSendRequest, candidateLimit };
}

/**
 * True when two API roots are the same host+path after trailing-slash
 * and optional `/rerank` normalization. Used so a Memory LLM bearer is
 * never sent to a different rerank provider.
 */
function sameTrustedEndpoint(left?: string, right?: string): boolean {
  const a = normalizeTrustedEndpoint(left);
  const b = normalizeTrustedEndpoint(right);
  return Boolean(a && b && a === b);
}

function normalizeFormationMode(value?: string): 'active' | 'shadow' | 'fallback' | undefined {
  const normalized = value?.trim().toLowerCase();
  if (normalized === 'active' || normalized === 'shadow' || normalized === 'fallback') {
    return normalized;
  }
  return undefined;
}

function normalizeTrustedEndpoint(value?: string): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    const protocol = url.protocol.toLowerCase();
    const hostname = url.hostname.toLowerCase();
    const port = url.port;
    let pathname = url.pathname.replace(/\/+$/, '');
    if (pathname.toLowerCase().endsWith('/rerank')) {
      pathname = pathname.slice(0, -'/rerank'.length).replace(/\/+$/, '');
    }
    return `${protocol}//${hostname}${port ? `:${port}` : ''}${pathname}`;
  } catch {
    const fallback = trimmed.replace(/\/+$/, '').replace(/\/rerank$/i, '').replace(/\/+$/, '');
    return fallback.toLowerCase() || undefined;
  }
}
