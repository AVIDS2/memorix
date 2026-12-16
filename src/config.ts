/**
 * Unified Configuration Reader
 *
 * Priority chain (highest wins):
 *   1. Environment variables (from MCP JSON `env` field or system env)
 *   2. memorix.toml / ~/.memorix/config.toml
 *   3. memorix.yml / ~/.memorix/memorix.yml compatibility files
 *   4. ~/.memorix/config.json legacy file
 *   5. Hardcoded defaults
 */

import { loadYamlConfig, type MemorixYamlConfig } from './config/yaml-loader.js';
import {
  getResolvedAgentLane,
  getResolvedConfig,
  getResolvedEmbeddingLane,
  getResolvedMemoryLane,
  type ResolvedLaneOptions,
} from './config/resolved-config.js';
import { normalizeProviderId } from './config/provider-registry.js';
import { isLiteLLMProvider, LITELLM_DEFAULT_BASE_URL } from './llm/litellm.js';
export { loadDotenv, resetDotenv, getLoadedEnvFiles } from './config/dotenv-loader.js';
export { loadFileConfig, resetConfigCache, type MemorixConfig } from './config/legacy-loader.js';

// ─── Resolved Getters ────────────────────────────────────────────────

/** Memory/background LLM API key: env > memorix.yml > config.json > provider env fallbacks */
export function getLLMApiKey(options: ResolvedLaneOptions = {}): string | undefined {
  return getResolvedMemoryLane(options).llm.apiKey;
}

/** LLM provider: env > memorix.yml > config.json > auto-detect */
export function getLLMProvider(options: ResolvedLaneOptions = {}): string {
  const provider = normalizeProviderId(getResolvedMemoryLane(options).llm.provider);
  if (provider) return provider;
  // Auto-detect from env var names
  if (process.env.ANTHROPIC_API_KEY && !process.env.OPENAI_API_KEY) return 'anthropic';
  if (process.env.OPENROUTER_API_KEY && !process.env.OPENAI_API_KEY) return 'openrouter';
  return 'openai';
}

/** LLM model: env > memorix.yml > config.json > provider default */
export function getLLMModel(providerDefault: string, options: ResolvedLaneOptions = {}): string {
  return getResolvedMemoryLane(options).llm.model || providerDefault;
}

/** LLM base URL: env > memorix.yml > config.json > provider default */
export function getLLMBaseUrl(providerDefault: string, options: ResolvedLaneOptions = {}): string {
  return getResolvedMemoryLane(options).llm.baseUrl || providerDefault;
}

/** TUI/chat agent API key: agent env > agent config > memory LLM fallback */
export function getAgentLLMApiKey(options: ResolvedLaneOptions = {}): string | undefined {
  return getResolvedAgentLane(options).apiKey;
}

/** TUI/chat agent provider: agent env > agent config > memory LLM fallback */
export function getAgentLLMProvider(options: ResolvedLaneOptions = {}): string {
  const provider = normalizeProviderId(getResolvedAgentLane(options).provider);
  return provider || getLLMProvider(options);
}

/** TUI/chat agent model: agent env > agent config > memory LLM fallback */
export function getAgentLLMModel(providerDefault: string, options: ResolvedLaneOptions = {}): string {
  return getResolvedAgentLane(options).model || getLLMModel(providerDefault, options);
}

/** TUI/chat agent base URL: agent env > agent config > memory LLM fallback */
export function getAgentLLMBaseUrl(providerDefault: string, options: ResolvedLaneOptions = {}): string {
  return getResolvedAgentLane(options).baseUrl || getLLMBaseUrl(providerDefault, options);
}

/** Embedding mode: env > memorix.yml > config.json > 'off' */
export function getEmbeddingMode(): 'off' | 'fastembed' | 'transformers' | 'api' | 'auto' {
  const provider = getResolvedEmbeddingLane().provider?.toLowerCase()?.trim();
  if (provider === 'fastembed' || provider === 'transformers' || provider === 'api' || provider === 'auto') return provider;
  // A LiteLLM proxy is an OpenAI-compatible /embeddings endpoint with its own defaults.
  if (isLiteLLMProvider(provider)) return 'api';
  return 'off';
}

/** A LiteLLM proxy without a master key needs no embedding key. */
export function isEmbeddingApiKeyOptional(): boolean {
  return isLiteLLMProvider(getResolvedEmbeddingLane().provider);
}

/** Embedding API key: embedding lane only. Do not borrow memory LLM or agent keys. */
export function getEmbeddingApiKey(): string | undefined {
  return getResolvedEmbeddingLane().apiKey;
}

/** Embedding base URL: env > memorix.yml > config.json > provider default */
export function getEmbeddingBaseUrl(): string {
  const lane = getResolvedEmbeddingLane();
  return lane.baseUrl || (isLiteLLMProvider(lane.provider) ? LITELLM_DEFAULT_BASE_URL : 'https://api.openai.com/v1');
}

/** Embedding model: env > memorix.yml > config.json > provider-aware default */
export function getEmbeddingModel(): string {
  const lane = getResolvedEmbeddingLane();
  return defaultEmbeddingModelFor(lane.baseUrl, lane.model);
}

/**
 * Provider-aware embedding model default: OpenRouter serves many providers,
 * and the OpenAI-only default does not fit it. Qwen3-Embedding-8B is a
 * strong multilingual default there. Requesty expects vendor-prefixed ids,
 * so it gets the prefixed OpenAI model. Everywhere else keep the OpenAI model.
 * An explicitly configured model always wins.
 */
export function defaultEmbeddingModelFor(
  baseUrl: string | undefined,
  explicitModel: string | undefined,
): string {
  if (explicitModel) return explicitModel;
  try {
    const url = baseUrl ? new URL(baseUrl) : null;
    if (url && (url.hostname === 'openrouter.ai' || url.hostname.endsWith('.openrouter.ai'))) {
      return 'qwen/qwen3-embedding-8b';
    }
    if (url && (url.hostname === 'requesty.ai' || url.hostname.endsWith('.requesty.ai'))) {
      return 'openai/text-embedding-3-small';
    }
  } catch { /* treat unparsable base URLs as non-OpenRouter */ }
  return 'text-embedding-3-small';
}

/** Embedding dimensions override: env > memorix.yml > config.json > null (auto-detect) */
export function getEmbeddingDimensions(): number | null {
  return getResolvedEmbeddingLane().dimensions ?? null;
}

// ─── YAML-specific getters (new config sections) ────────────────────

/** Git-Memory pipeline config */
export function getGitConfig(options: ResolvedLaneOptions = {}): NonNullable<MemorixYamlConfig['git']> {
  const git = getResolvedConfig(options).git;
  return {
    autoHook: git.autoHook,
    ingestOnCommit: git.ingestOnCommit,
    maxDiffSize: git.maxDiffSize,
    skipMergeCommits: git.skipMergeCommits,
    excludePatterns: git.excludePatterns,
    noiseKeywords: git.noiseKeywords,
  };
}

/** Server config */
export function getServerConfig(): NonNullable<MemorixYamlConfig['server']> {
  const server = getResolvedConfig().server;
  return {
    transport: server.transport,
    dashboard: server.dashboard,
    dashboardPort: server.dashboardPort,
    port: server.port,
  };
}

/** Get the full resolved YAML config (for status display) */
export { loadYamlConfig } from './config/yaml-loader.js';
