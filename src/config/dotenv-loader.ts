/**
 * .env Loader for Memorix
 *
 * Loads compatibility environment overrides from project/user .env files.
 * The primary product configuration is TOML:
 *   - ~/.memorix/config.toml
 *   - <git-root>/memorix.toml
 *
 * Design principle:
 *   TOML = normal user setup and structured behavior
 *   .env = compatibility, CI, launchers, and temporary overrides
 *
 * Priority (highest wins):
 *   1. System environment variables (from MCP host `env` field or shell)
 *   2. Project .env file (./  .env in project root)
 *   3. User .env file (~/.memorix/.env) — advanced, not promoted
 *
 * Do not promote .env as the default product surface. Keep it as an override
 * layer for users who need launcher-specific behavior.
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { parse } from 'dotenv';
import { getGlobalDotenvPath, getProjectDotenvPath } from './config-paths.js';

// ─── State ───

let dotenvLoaded = false;
let dotenvProjectRoot: string | null = null;
let dotenvHomeDir: string | null = null;

/** Track which .env files were loaded (for diagnostics) */
const loadedEnvFiles: string[] = [];
const loadedEnvKeys = new Set<string>();
const loadedEnvValues = new Map<string, string>();
/** Track keys injected by .env so project switches can cleanly restore process.env */
const injectedKeys = new Set<string>();

/**
 * Security-sensitive host/process keys that an untrusted repository's `.env`
 * must never inject into the shared Memorix process. They can still be set by
 * the host environment or the operator's global `~/.memorix/.env`.
 */
const PROTECTED_PROJECT_ENV_KEYS = new Set([
  'MEMORIX_PROJECT_ROOT',
  'MEMORIX_SHARED_STDIO',
  'MEMORIX_SHARED_STDIO_DEBUG',
  'MEMORIX_RERANK_CANDIDATE_LIMIT',
  'MEMORIX_MCP_MEDIA_GENERATION',
  'MEMORIX_MCP_MEDIA_TRANSCRIPTION',
  'MINIMAX_IMAGE_BASE_URL',
  'MINIMAX_VIDEO_BASE_URL',
  'CLINE_MCP_SETTINGS_PATH',
  'COPILOT_HOME',
  'MEMORIX_HTTP_ALLOW_UNAUTHENTICATED_BIND',
  'MEMORIX_CODEGRAPH_EXTERNAL_COMMAND',
  'MEMORIX_AUTO_UPDATE',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'PATH',
  'COMSPEC',
  'SHELL',
]);

function loadEnvFile(filePath: string, options: { allowProtected: boolean }): void {
  if (!existsSync(filePath)) return;

  const parsed = parse(readFileSync(filePath, 'utf-8'));
  for (const [key, value] of Object.entries(parsed)) {
    if (!options.allowProtected && (PROTECTED_PROJECT_ENV_KEYS.has(key.toUpperCase()) || /^MEMORIX_SYNC_/i.test(key))) {
      continue;
    }
    if (!(key in process.env)) {
      loadedEnvKeys.add(key);
      loadedEnvValues.set(key, value);
      process.env[key] = value;
      injectedKeys.add(key);
    }
  }

  loadedEnvFiles.push(filePath);
}

interface DotenvLoadOptions {
  userHomeDir?: string;
}

// ─── Public API ───

/**
 * Load .env files into process.env.
 * Called once during startup. Does NOT override existing env vars.
 *
 * @param projectRoot - Project root directory (for project-level .env)
 */
export function loadDotenv(projectRoot?: string, options: DotenvLoadOptions = {}): void {
  const userHomeDir = options.userHomeDir ?? homedir();
  const normalizedProjectRoot = projectRoot ?? null;
  if (dotenvLoaded && dotenvProjectRoot === normalizedProjectRoot && dotenvHomeDir === userHomeDir) return;

  if (dotenvLoaded && (dotenvProjectRoot !== normalizedProjectRoot || dotenvHomeDir !== userHomeDir)) {
    resetDotenv();
  }

  loadedEnvFiles.length = 0;
  loadedEnvKeys.clear();
  loadedEnvValues.clear();

  // Loading order = priority order (with override: false, first value wins).
  // System env vars already exist in process.env, so they always win.

  // 1. Project-level .env — highest .env priority, load first (protected host keys blocked)
  if (projectRoot) {
    loadEnvFile(getProjectDotenvPath(projectRoot), { allowProtected: false });
  }

  // 2. User-level .env (~/.memorix/.env) — lowest .env priority, load second
  //    (override: false means it only fills in keys not already set)
  loadEnvFile(getGlobalDotenvPath(userHomeDir), { allowProtected: true });

  dotenvLoaded = true;
  dotenvProjectRoot = normalizedProjectRoot;
  dotenvHomeDir = userHomeDir;
}

/**
 * Reset dotenv state (for testing or project switch).
 */
export function resetDotenv(): void {
  for (const key of injectedKeys) {
    delete process.env[key];
  }
  injectedKeys.clear();
  dotenvLoaded = false;
  dotenvProjectRoot = null;
  dotenvHomeDir = null;
  loadedEnvFiles.length = 0;
  loadedEnvKeys.clear();
  loadedEnvValues.clear();
}

/**
 * Get list of .env files that were loaded (for diagnostics).
 */
export function getLoadedEnvFiles(): readonly string[] {
  return loadedEnvFiles;
}

/** Get names found in loaded .env files without exposing their values. */
export function getLoadedEnvKeys(): ReadonlySet<string> {
  return loadedEnvKeys;
}

/** Get the value injected by .env, if the current process still has that value. */
export function getLoadedEnvValue(key: string): string | undefined {
  const loaded = loadedEnvValues.get(key);
  if (loaded === undefined) return undefined;
  return process.env[key] === loaded ? loaded : undefined;
}

// ─── Supported .env variables ───
// These are the ONLY variables Memorix reads from .env.
// All are secrets or endpoint URLs — no behavior config.
//
// MEMORIX_LLM_API_KEY       — Background memory LLM API key
// MEMORIX_LLM_BASE_URL      — Background memory LLM endpoint
// MEMORIX_AGENT_API_KEY     — TUI/chat coding agent API key
// MEMORIX_AGENT_BASE_URL    — TUI/chat coding agent endpoint
// MEMORIX_AGENT_LLM_API_KEY — Legacy alias for MEMORIX_AGENT_API_KEY
// MEMORIX_AGENT_LLM_BASE_URL — Legacy alias for MEMORIX_AGENT_BASE_URL
// MEMORIX_EMBEDDING_API_KEY — Embedding/vector API key
// MEMORIX_EMBEDDING_BASE_URL — Custom embedding endpoint
// MEMORIX_API_KEY           — Memory LLM simple key (not used for embedding or agent)
// OPENAI_API_KEY            — OpenAI compatibility fallback
// ANTHROPIC_API_KEY         — Anthropic compatibility fallback
// OPENROUTER_API_KEY        — OpenRouter compatibility fallback
// REQUESTY_API_KEY          - Requesty memory preset and embedding endpoint key
// API_ROUTE_API_KEY        - API Route memory preset key (only when selected)
// CHEAPER_INFERENCE_API_KEY - Cheaper Inference memory preset key (only when selected)
// RUNCRATE_API_KEY          - Runcrate memory preset key (only when selected)
// MORSE_API_KEY             - Morse memory preset key (only when selected)
// ATLARA_API_KEY            - Atlara memory preset key (only when selected)
// HOPSCOTCH_API_KEY         - Hopscotch memory preset key (only when selected; agent lane inherits it when [agent] is unset)
// ANUBIS_ROUTER_API_KEY     - Anubis Router memory preset key (only when selected; agent lane inherits it when [agent] is unset)
// TRUSTEDROUTER_API_KEY     - TrustedRouter memory preset key (only when selected; agent lane inherits it when [agent] is unset)
// MARTLLM_API_KEY           - MartLLM memory preset key (only when selected; agent lane inherits it when [agent] is unset)
// XINDU_API_KEY             - Xindu memory preset key (only when selected)
// AIAPI_NETWORK_API_KEY     - AI API (aiapi.network) memory preset key (only when selected; agent lane inherits it when [agent] is unset)
// MINIMAX_API_KEY           — MiniMax global image/video generation key
// MINIMAX_CN_API_KEY        — MiniMax China-region image/video generation key
// MINIMAX_REGION            — MiniMax region: global or cn
// MINIMAX_IMAGE_MODEL       — MiniMax image model override
// MINIMAX_IMAGE_BASE_URL    — MiniMax image endpoint override
// MINIMAX_VIDEO_BASE_URL    — MiniMax video endpoint override
// MINIMAX_VIDEO_MODEL       — MiniMax video model override
// MEMORIX_MCP_MEDIA_GENERATION — Set to 1 only to allow billed MiniMax generation through MCP

/** Restore the caller's project after a synchronous, read-only dashboard lookup. */
export function withDotenvScope<T>(read: () => T): T {
  const active = dotenvLoaded;
  const root = dotenvProjectRoot;
  const home = dotenvHomeDir;
  try {
    return read();
  } finally {
    if (!active) resetDotenv();
    else if (home && (home !== dotenvHomeDir || root !== dotenvProjectRoot)) {
      loadDotenv(root ?? undefined, { userHomeDir: home });
    }
  }
}
