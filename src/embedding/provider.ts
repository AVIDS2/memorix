import { isIP } from 'node:net';
import { createRequire } from 'node:module';

/**
 * Embedding Provider — Abstraction Layer
 *
 * Extensible embedding interface. **Disabled by default** to minimize resource usage.
 *
 * Environment variable MEMORIX_EMBEDDING controls which provider to use:
 *   - MEMORIX_EMBEDDING=off (default) → no embedding, BM25 fulltext search only (~50MB RAM)
 *   - MEMORIX_EMBEDDING=fastembed     → local ONNX inference (384-dim bge-small, ~300MB RAM)
 *   - MEMORIX_EMBEDDING=transformers  → local Transformers.js inference (384-dim MiniLM)
 *   - MEMORIX_EMBEDDING=api           → remote API via OpenAI-compatible /v1/embeddings (zero local RAM)
 *   - MEMORIX_EMBEDDING=auto          → try configured API → fastembed → transformers → off
 *
 * API mode env vars (MEMORIX_EMBEDDING=api):
 *   - MEMORIX_EMBEDDING_API_KEY       → embedding API key
 *   - MEMORIX_EMBEDDING_BASE_URL      → base URL (default: https://api.openai.com/v1)
 *   - MEMORIX_EMBEDDING_MODEL         → model (default: text-embedding-3-small)
 *   - MEMORIX_EMBEDDING_DIMENSIONS    → optional dimension override
 *
 * Resource impact of local embedding:
 *   - First load: 90%+ CPU for 5-30 seconds (model initialization)
 *   - Steady state: 300-500MB RAM (model in memory)
 *   - Per-query: 10-50ms CPU (embedding generation)
 *
 * Most users don't need vector search — BM25 fulltext is sufficient for keyword matching.
 * Vector search is useful for semantic similarity (e.g., "auth" matches "authentication").
 *
 * Architecture inspired by Mem0's multi-provider embedding design.
 */

export interface EmbeddingRequestOptions {
  /** Give a recent persisted text query a bounded head start before a remote call. */
  preferCachedQuery?: boolean;
  /** Bound one remote embedding request without changing the provider default. */
  timeoutMs?: number;
  /** Disable provider retries for latency-sensitive best-effort work. */
  retry?: boolean;
  /** Do not switch embedding spaces between related calls. */
  pinProvider?: boolean;
  /** Persist successful small batches before a latency-sensitive caller exits. */
  checkpoint?: boolean;
  onCheckpointFailure?: () => void;
  /** Abort the request and any retry wait when the caller's budget expires. */
  signal?: AbortSignal;
}

export type EmbeddingModality = 'text' | 'image' | 'audio' | 'video' | 'document';
export type EmbeddingIntent = 'query' | 'document';

export type EmbeddingInput =
  | { modality: 'text'; text: string }
  | { modality: Exclude<EmbeddingModality, 'text'>; url: string; data?: never; mimeType?: string }
  | { modality: Exclude<EmbeddingModality, 'text'>; data: string; url?: never; mimeType: string };

export interface EmbeddingOptions extends EmbeddingRequestOptions {
  /** Retrieval role. Providers may use asymmetric query/document models or tasks. */
  intent?: EmbeddingIntent;
  /** Optional provider-specific retrieval instruction. Never persisted by the embedding cache. */
  instruction?: string;
}

export class EmbeddingInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmbeddingInputError';
  }
}

export class UnsupportedEmbeddingModalityError extends EmbeddingInputError {
  readonly modality: EmbeddingModality;
  readonly provider: string;

  constructor(provider: string, modality: EmbeddingModality) {
    super(`Embedding provider ${provider} does not support ${modality} input`);
    this.name = 'UnsupportedEmbeddingModalityError';
    this.provider = provider;
    this.modality = modality;
  }
}

/** Maximum encoded inline media accepted by the public API (5 MiB). */
export const MAX_INLINE_EMBEDDING_BYTES = 5 * 1024 * 1024;

function isNonGlobalIPv4(host: string): boolean {
  const parts = host.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  return parts[0] === 0 || parts[0] === 10 || parts[0] === 127 || parts[0] >= 224 ||
    (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) ||
    (parts[0] === 169 && parts[1] === 254) ||
    (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
    (parts[0] === 192 && parts[1] === 0 && parts[2] === 0) ||
    (parts[0] === 192 && parts[1] === 0 && parts[2] === 2) ||
    (parts[0] === 192 && parts[1] === 168) ||
    (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19 || parts[1] === 51 && parts[2] === 100)) ||
    (parts[0] === 203 && parts[1] === 0 && parts[2] === 113);
}

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (isIP(host) === 4) return isNonGlobalIPv4(host);
  if (isIP(host) !== 6) return false;

  // URL canonicalizes IPv4-mapped addresses to hexadecimal (for example
  // ::ffff:127.0.0.1 becomes ::ffff:7f00:1), so classify the mapped payload.
  if (host.startsWith('::ffff:')) {
    const groups = host.slice(7).split(':');
    if (groups.length === 2) {
      const high = parseInt(groups[0], 16);
      const low = parseInt(groups[1], 16);
      return isNonGlobalIPv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
    }
  }
  const first = parseInt(host.split(':')[0] || '0', 16);
  return host === '::' || host === '::1' || (first & 0xfe00) === 0xfc00 ||
    (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00 ||
    host.startsWith('2001:db8:');
}

/** Validate without reading or fetching the media. Returns the original typed input. */
export function validateEmbeddingInput(input: EmbeddingInput): EmbeddingInput {
  if (input.modality === 'text') {
    if (!input.text.trim()) throw new EmbeddingInputError('Embedding text must not be empty');
    return input;
  }
  if ('data' in input && input.data !== undefined) {
    if (!input.mimeType?.trim()) throw new EmbeddingInputError('Inline media requires a MIME type');
    if (Buffer.byteLength(input.data, 'utf8') > MAX_INLINE_EMBEDDING_BYTES) {
      throw new EmbeddingInputError(`Inline ${input.modality} payload is too large (maximum 5 MiB)`);
    }
    return input;
  }
  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    throw new EmbeddingInputError(`Invalid ${input.modality} URL`);
  }
  if (url.protocol !== 'https:') throw new EmbeddingInputError('Unsafe media URL scheme: only https is allowed');
  // Hostnames are not resolved here: the remote embedding provider performs the
  // fetch, so local DNS checks cannot prevent provider-side DNS rebinding.
  if (url.username || url.password || url.search || url.hash) {
    throw new EmbeddingInputError('Media URLs must not contain credentials, query parameters, or fragments');
  }
  if (isPrivateHost(url.hostname)) throw new EmbeddingInputError('Private or local media URLs are not allowed');
  return input;
}

export interface EmbeddingProvider {
  /** Optional local resource hook. Does not change the active model or its dimensions. */
  releaseIdle?: () => Promise<boolean>;
  /** True only for on-device or loopback providers. */
  readonly local?: boolean;
  /** Provider name for logging/cache keys */
  readonly name: string;
  /** Vector dimensions (e.g., 384 for bge-small) */
  readonly dimensions: number;
  /** Generate embedding for a single text. */
  embed(text: string, options?: EmbeddingRequestOptions): Promise<number[]>;
  /** Generate embeddings for multiple texts (batch). */
  embedBatch(texts: string[], options?: EmbeddingRequestOptions): Promise<number[][]>;
  /** Modalities accepted by the provider. Omitted means text-only. */
  readonly supportedModalities?: readonly EmbeddingModality[];
  /** Generate an embedding for typed text or media input. */
  embedInput?(input: EmbeddingInput, options?: EmbeddingOptions): Promise<number[]>;
  /** Generate embeddings for typed inputs. */
  embedInputs?(inputs: EmbeddingInput[], options?: EmbeddingOptions): Promise<number[][]>;
  /** Return already-persisted embeddings without generating new vectors. */
  getCachedEmbeddings?(texts: string[]): Promise<(number[] | null)[]>;
}

export interface GetEmbeddingProviderOptions {
  /** Avoid remote API dimension probes while preparing a startup index. */
  allowNetworkProbe?: boolean;
  /** Bound a remote API dimension probe for a latency-sensitive caller. */
  requestTimeoutMs?: number;
  /** Called only when a loopback API must probe missing dimensions. */
  localProbeBudget?: () => number;
  /** Suppress new remote calls when enriching an existing lexical result. */
  localOnly?: boolean;
  /** Share the caller's deadline with a cold API dimension probe. */
  signal?: AbortSignal;
  /** Disable retries while resolving a best-effort provider. */
  retry?: boolean;
}

/** Singleton provider instance (null = not available) */
let provider: EmbeddingProvider | null = null;
let initPromise: Promise<EmbeddingProvider | null> | null = null;

type EmbeddingMode = 'off' | 'fastembed' | 'transformers' | 'api' | 'auto';

export const localProfiles = {
  transformers: { name: 'transformers-minilm', dimensions: 384 },
  fastembed: { name: 'fastembed-bge-small', dimensions: 384 },
} as const;

// A cold index needs the exact model identity to match persisted vectors.
// Resolving a package does not initialize ONNX, read weights or contact a hub.
function deferredLocalProvider(mode: keyof typeof localProfiles): EmbeddingProvider | null {
  try {
    createRequire(import.meta.url).resolve(mode === 'transformers' ? '@huggingface/transformers' : 'fastembed');
  } catch { return null; }
  const profile = localProfiles[mode];
  async function ready() {
    const loaded = await getEmbeddingProvider();
    if (!loaded || loaded.name !== profile.name || loaded.dimensions !== profile.dimensions) {
      throw new Error('Configured local embedding model unavailable');
    }
    return loaded;
  }
  return {
    ...profile, local: true,
    embed: async (text, options) => (await ready()).embed(text, options),
    embedBatch: async (texts, options) => (await ready()).embedBatch(texts, options),
  };
}
let cachedEmbeddingMode: EmbeddingMode | null = null;
let cachedEmbeddingModeToken: string | null = null;
type ProviderKind = 'api' | 'fastembed' | 'transformers' | 'unknown';

export type EmbeddingRuntimeStatus = 'disabled' | 'uninitialized' | 'ready' | 'degraded';
export type EmbeddingFailureKind = 'authorization' | 'billing' | 'timeout' | 'upstream';

export interface EmbeddingRuntimeHealth {
  status: EmbeddingRuntimeStatus;
  provider?: { name: string; dimensions: number };
  failure?: {
    kind: EmbeddingFailureKind;
    occurredAt: string;
    retryAfterMs: number;
  };
}

/**
 * Tracks whether the last init attempt resulted in a temporary failure
 * (mode != 'off' but provider returned null). When true, the next
 * getEmbeddingProvider() call will retry instead of returning cached null.
 */
let lastInitWasTemporaryFailure = false;
let lastEmbeddingFailure: { kind: EmbeddingFailureKind; occurredAt: number } | null = null;
let lastEmbeddingWarning = '';
let lastEmbeddingWarningAt = 0;
const WARNING_COOLDOWN_MS = 30_000;

function warnOnce(message: string): void {
  const now = Date.now();
  if (message === lastEmbeddingWarning && now - lastEmbeddingWarningAt < WARNING_COOLDOWN_MS) {
    return;
  }
  lastEmbeddingWarning = message;
  lastEmbeddingWarningAt = now;
  console.error(message);
}

/**
 * Get configured embedding mode from environment.
 * Default is 'off' to minimize resource usage.
 */
function embeddingModeToken(): string {
  return process.env.MEMORIX_EMBEDDING?.toLowerCase()?.trim() ?? '';
}

function getEmbeddingMode(): EmbeddingMode {
  const token = embeddingModeToken();
  if (cachedEmbeddingMode && cachedEmbeddingModeToken === token) return cachedEmbeddingMode;
  // Unified: env vars > config.json > 'off'
  try {
    let cfg: { getEmbeddingMode: () => EmbeddingMode };
    try {
      cfg = require('../config.ts');
    } catch {
      cfg = require('../config.js');
    }
    const { getEmbeddingMode: cfgMode } = cfg;
    cachedEmbeddingMode = cfgMode();
    cachedEmbeddingModeToken = token;
    return cachedEmbeddingMode;
  } catch {
    // Fallback if config module not available
    if (token === 'fastembed' || token === 'transformers' || token === 'api' || token === 'auto') {
      cachedEmbeddingMode = token;
      cachedEmbeddingModeToken = token;
      return token;
    }
    if (token === 'litellm') {
      cachedEmbeddingMode = 'api';
      cachedEmbeddingModeToken = token;
      return 'api';
    }
    cachedEmbeddingMode = 'off';
    cachedEmbeddingModeToken = token;
    return 'off';
  }
}

function hasAPIEmbeddingConfig(): boolean {
  try {
    let cfg: {
      getEmbeddingApiKey: () => string | undefined;
      getEmbeddingBaseUrl: () => string | undefined;
      getEmbeddingModel: () => string | undefined;
      isEmbeddingApiKeyOptional?: () => boolean;
    };
    try {
      cfg = require('../config.ts');
    } catch {
      cfg = require('../config.js');
    }
    const {
      getEmbeddingApiKey,
      getEmbeddingBaseUrl,
      getEmbeddingModel,
      isEmbeddingApiKeyOptional,
    } = cfg;

    return Boolean(
      (getEmbeddingApiKey?.() || isEmbeddingApiKeyOptional?.()) &&
      getEmbeddingBaseUrl?.() &&
      getEmbeddingModel?.(),
    );
  } catch {
    return Boolean(process.env.MEMORIX_EMBEDDING_API_KEY) || embeddingModeToken() === 'litellm';
  }
}

function getProviderKind(candidate: EmbeddingProvider): ProviderKind {
  if (candidate.name.startsWith('api-')) return 'api';
  if (candidate.name.startsWith('fastembed-')) return 'fastembed';
  if (candidate.name.startsWith('transformers-')) return 'transformers';
  return 'unknown';
}

function isTemporaryEmbeddingFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    /embedding api error \(401\)/i.test(error.message) ||
    /invalid_api_key/i.test(error.message) ||
    /incorrect api key/i.test(error.message) ||
    /unauthorized/i.test(error.message) ||
    /embedding api timeout/i.test(error.message) ||
    /embedding api error \((402|429|5\d\d)\)/i.test(error.message) ||
    /quota exceeded/i.test(error.message) ||
    /account balance/i.test(error.message) ||
    /fetch failed/i.test(error.message) ||
    /econnreset/i.test(error.message) ||
    /econnrefused/i.test(error.message) ||
    /temporarily unavailable/i.test(error.message)
  );
}

function classifyEmbeddingFailure(error: unknown): EmbeddingFailureKind {
  const message = error instanceof Error ? error.message : String(error);
  if (/embedding api error \(401\)|invalid_api_key|incorrect api key|unauthorized/i.test(message)) {
    return 'authorization';
  }
  if (/embedding api error \(402\)|quota exceeded|account balance/i.test(message)) {
    return 'billing';
  }
  if (/embedding api timeout|abort/i.test(message)) {
    return 'timeout';
  }
  return 'upstream';
}

function markTemporaryFailure(reason: unknown): void {
  provider = null;
  initPromise = null;
  lastInitWasTemporaryFailure = true;
  lastFailureTimestamp = Date.now();
  lastEmbeddingFailure = {
    kind: classifyEmbeddingFailure(reason),
    occurredAt: lastFailureTimestamp,
  };
  const message = reason instanceof Error ? reason.message : String(reason);
  warnOnce(`[memorix] Embedding provider unavailable at runtime: ${message}`);
}

function markProviderReady(candidate: EmbeddingProvider): EmbeddingProvider {
  provider = wrapProvider(candidate);
  lastInitWasTemporaryFailure = false;
  lastEmbeddingFailure = null;
  return provider;
}

async function createFastEmbedProvider(): Promise<EmbeddingProvider | null> {
  try {
    const { FastEmbedProvider } = await import('./fastembed-provider.js');
    return await FastEmbedProvider.create();
  } catch (e) {
    warnOnce(`[memorix] Failed to load fastembed: ${e instanceof Error ? e.message : e}`);
    warnOnce('[memorix] Install with: npm install fastembed');
    return null;
  }
}

async function createTransformersProvider(): Promise<EmbeddingProvider | null> {
  try {
    const { TransformersProvider } = await import('./transformers-provider.js');
    return await TransformersProvider.create();
  } catch (e) {
    warnOnce(`[memorix] Failed to load transformers: ${e instanceof Error ? e.message : e}`);
    warnOnce('[memorix] Install with: npm install @huggingface/transformers');
    return null;
  }
}

async function createAPIProvider(options?: GetEmbeddingProviderOptions): Promise<EmbeddingProvider | null> {
  try {
    const { APIEmbeddingProvider } = await import('./api-provider.js');
    return await APIEmbeddingProvider.create(options ?? {});
  } catch (e) {
    warnOnce(`[memorix] Failed to init API embedding: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

async function createLocalFallbackProvider(): Promise<EmbeddingProvider | null> {
  const fastembed = await createFastEmbedProvider();
  if (fastembed) return fastembed;

  const transformers = await createTransformersProvider();
  if (transformers) return transformers;

  return null;
}

function wrapProvider(candidate: EmbeddingProvider): EmbeddingProvider {
  const kind = getProviderKind(candidate);

  return {
    name: candidate.name,
    local: candidate.local ?? (kind === 'fastembed' || kind === 'transformers'),
    ...(candidate.releaseIdle ? { releaseIdle: () => candidate.releaseIdle!() } : {}),
    dimensions: candidate.dimensions,
    async embed(text: string, options?: EmbeddingRequestOptions): Promise<number[]> {
      try {
        return await candidate.embed(text, options);
      } catch (error) {
        if (kind === 'api' && getEmbeddingMode() === 'auto' && isTemporaryEmbeddingFailure(error)) {
          warnOnce('[memorix] API embedding temporarily unavailable — switching to local fallback provider');
          const fallback = await createLocalFallbackProvider();
          if (fallback) {
            provider = wrapProvider(fallback);
            warnOnce(`[memorix] Embedding fallback activated: ${provider.name} (${provider.dimensions}d)`);
            return provider.embed(text, options);
          }
        }

        if (isTemporaryEmbeddingFailure(error)) {
          markTemporaryFailure(error);
        }
        throw error;
      }
    },
    async embedBatch(texts: string[], options?: EmbeddingRequestOptions): Promise<number[][]> {
      try {
        return await candidate.embedBatch(texts, options);
      } catch (error) {
        // A caller deadline is not a provider outage. Never compare cached
        // vectors with a batch produced by a different model in auto mode.
        if (options?.signal?.aborted || options?.pinProvider) throw error;
        if (kind === 'api' && getEmbeddingMode() === 'auto' && isTemporaryEmbeddingFailure(error)) {
          warnOnce('[memorix] API embedding temporarily unavailable — switching to local fallback provider');
          const fallback = await createLocalFallbackProvider();
          if (fallback) {
            provider = wrapProvider(fallback);
            warnOnce(`[memorix] Embedding fallback activated: ${provider.name} (${provider.dimensions}d)`);
            return provider.embedBatch(texts, options);
          }
        }

        if (isTemporaryEmbeddingFailure(error)) {
          markTemporaryFailure(error);
        }
        throw error;
      }
    },
    ...(candidate.getCachedEmbeddings
      ? {
          async getCachedEmbeddings(texts: string[]): Promise<(number[] | null)[]> {
            return candidate.getCachedEmbeddings!(texts);
          },
        }
      : {}),
  };
}

/** Minimum interval between retry attempts after a temporary failure (ms). */
const RETRY_COOLDOWN_MS = 30_000;
let lastFailureTimestamp = 0;

/**
 * Get the embedding provider. Returns null if disabled or unavailable.
 * Lazy-initialized on first call. Concurrent callers share the same Promise.
 *
 * Recovery semantics:
 *   - mode === 'off'  → permanently null (no retry)
 *   - mode === 'auto' and NO local provider installed → permanently null (no retry)
 *   - provider init failed due to network/API/temp error → retry after cooldown
 *
 * Controlled by MEMORIX_EMBEDDING environment variable (default: off).
 */
export async function getEmbeddingProvider(
  options: GetEmbeddingProviderOptions = {},
): Promise<EmbeddingProvider | null> {
  // If we already have a successfully initialized provider, return it immediately
  if (provider) return provider;

  // Startup hydration is allowed to use API vectors already described by local
  // dimension metadata, but it must never turn a missing cache into a network
  // probe. A normal retrieval/write path will initialize the provider later.
  if (options.allowNetworkProbe === false) {
    const mode = getEmbeddingMode();
    if (mode === 'transformers' || mode === 'fastembed') return deferredLocalProvider(mode);
    if (mode !== 'api' && !(mode === 'auto' && hasAPIEmbeddingConfig())) {
      return null;
    }
    const cached = await createAPIProvider({ allowNetworkProbe: false });
    return cached ? wrapProvider(cached) : null;
  }

  // If a previous attempt failed temporarily, allow retry after cooldown
  if (lastInitWasTemporaryFailure) {
    const elapsed = Date.now() - lastFailureTimestamp;
    if (elapsed < RETRY_COOLDOWN_MS) {
      // Still within cooldown — return cached null without retrying
      return null;
    }
    // Cooldown expired — clear cached promise to allow retry
    initPromise = null;
    lastInitWasTemporaryFailure = false;
  }

  if (initPromise) return initPromise;

  // A short-lived caller owns its probe. Sharing that signal with ordinary
  // callers would poison their initialization and start a global cooldown.
  if (options.signal) {
    const mode = getEmbeddingMode();
    if (mode === 'api' || (mode === 'auto' && hasAPIEmbeddingConfig())) {
      if (options.signal.aborted) return null;
      const scoped = await createAPIProvider(options);
      if (!scoped || options.signal.aborted) return null;
      // A regular initializer that started meanwhile owns the singleton.
      return initPromise ? wrapProvider(scoped) : markProviderReady(scoped);
    }
  }

  initPromise = (async () => {
    const mode = getEmbeddingMode();

    // Explicit OFF — skip all embedding initialization (permanent, no retry)
    if (mode === 'off') {
      warnOnce('[memorix] Embedding disabled (MEMORIX_EMBEDDING=off) — using BM25 fulltext search');
      return null;
    }

    // Explicit fastembed
    if (mode === 'fastembed') {
      const initialized = await createFastEmbedProvider();
      if (!initialized) return null;
      provider = markProviderReady(initialized);
      warnOnce(`[memorix] Embedding provider: ${provider.name} (${provider.dimensions}d)`);
      return provider;
    }

    // Explicit transformers
    if (mode === 'transformers') {
      const initialized = await createTransformersProvider();
      if (!initialized) return null;
      provider = markProviderReady(initialized);
      warnOnce(`[memorix] Embedding provider: ${provider.name} (${provider.dimensions}d)`);
      return provider;
    }

    // API mode: remote embedding via OpenAI-compatible endpoint
    if (mode === 'api') {
      const initialized = await createAPIProvider(options);
      if (!initialized) return null;
      provider = markProviderReady(initialized);
      warnOnce(`[memorix] Embedding provider: ${provider.name} (${provider.dimensions}d)`);
      return provider;
    }

    // Auto mode: try configured API first, then local fallbacks
    if (hasAPIEmbeddingConfig()) {
      const initialized = await createAPIProvider(options);
      if (initialized) {
        provider = markProviderReady(initialized);
        warnOnce(`[memorix] Embedding provider: ${provider.name} (${provider.dimensions}d)`);
        return provider;
      }
    }

    const localFallback = await createLocalFallbackProvider();
    if (localFallback) {
      provider = markProviderReady(localFallback);
      warnOnce(`[memorix] Embedding provider: ${provider.name} (${provider.dimensions}d)`);
      return provider;
    }

    warnOnce('[memorix] No embedding provider available — using BM25 fulltext search');
    return null;
  })();

  // After the init promise resolves, decide whether to cache or allow retry
  const result = await initPromise;
  if (result === null && !isEmbeddingExplicitlyDisabled()) {
    // Temporary failure — mark for retry and record timestamp
    const mode = getEmbeddingMode();
    // 'auto' mode with no local providers installed is permanent (not retryable)
    if (mode === 'api' || mode === 'fastembed' || mode === 'transformers') {
      lastInitWasTemporaryFailure = true;
      lastFailureTimestamp = Date.now();
      warnOnce(`[memorix] Embedding provider temporarily unavailable — will retry after ${RETRY_COOLDOWN_MS / 1000}s`);
    }
    // 'auto' with no providers → permanent null, no retry needed
  }

  return result;
}

/**
 * Check if vector search is available.
 */
export async function isVectorSearchAvailable(): Promise<boolean> {
  const p = await getEmbeddingProvider();
  return p !== null;
}

/**
 * Process-local embedding health, intentionally read-only and network-free.
 * It lets the control plane distinguish a configured provider from one that
 * has degraded after a live credential, billing, timeout, or upstream error.
 */
export function getEmbeddingRuntimeHealth(): EmbeddingRuntimeHealth {
  const mode = getEmbeddingMode();
  if (mode === 'off') return { status: 'disabled' };

  if (lastInitWasTemporaryFailure && lastEmbeddingFailure) {
    return {
      status: 'degraded',
      failure: {
        kind: lastEmbeddingFailure.kind,
        occurredAt: new Date(lastEmbeddingFailure.occurredAt).toISOString(),
        retryAfterMs: Math.max(0, RETRY_COOLDOWN_MS - (Date.now() - lastEmbeddingFailure.occurredAt)),
      },
    };
  }

  if (provider) {
    return {
      status: 'ready',
      provider: { name: provider.name, dimensions: provider.dimensions },
    };
  }

  return { status: 'uninitialized' };
}

/**
 * Check if embedding is explicitly disabled by configuration (mode === 'off').
 *
 * When true, there is no provider to backfill from and observations can be
 * safely removed from the vector-missing queue.
 *
 * When false, the provider MAY still be null due to initialization failure,
 * API error, or missing dependencies — in those cases the observation should
 * stay in the backfill queue for later retry.
 */
export function isEmbeddingExplicitlyDisabled(): boolean {
  return getEmbeddingMode() === 'off';
}

export async function releaseIdleEmbeddingModel(): Promise<boolean> {
  return provider?.releaseIdle?.() ?? false;
}

/**
 * Reset provider (for testing).
 */
export function resetProvider(): void {
  provider = null;
  initPromise = null;
  cachedEmbeddingMode = null;
  cachedEmbeddingModeToken = null;
  lastInitWasTemporaryFailure = false;
  lastFailureTimestamp = 0;
  lastEmbeddingFailure = null;
  lastEmbeddingWarning = '';
  lastEmbeddingWarningAt = 0;
}
