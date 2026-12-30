import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { getGlobalConfigTomlPath, getProjectConfigTomlPath } from './config-paths.js';

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const;
export type ThinkingLevel = typeof THINKING_LEVELS[number];

export interface MemorixTomlConfig {
  resources?: {
    profile?: 'low' | 'auto' | 'performance'; auto_clean?: boolean;
    standby_seconds?: number; log_mib?: number; vector_disk_mib?: number;
  };
  agent?: {
    thinking?: ThinkingLevel;
    provider?: string;
    model?: string;
    base_url?: string;
    api_key?: string;
  };
  memory?: {
    inject?: 'full' | 'minimal' | 'silent' | 'auto';
    formation?: 'active' | 'shadow' | 'fallback';
    auto_cleanup?: boolean;
    sync_advisory?: boolean;
    llm?: {
      thinking?: ThinkingLevel;
      enabled?: boolean;
      provider?: string;
      model?: string;
      base_url?: string;
      api_key?: string;
    };
  };
  embedding?: {
    provider?: 'off' | 'api' | 'fastembed' | 'transformers' | 'auto' | string;
    model?: string;
    base_url?: string;
    api_key?: string;
    dimensions?: number;
  };
  retrieval?: {
    cjk?: 'vector' | 'hybrid' | string;
    ascii?: 'vector' | 'hybrid' | string;
  };
  /** Optional HTTP rerank against a compatible /rerank API. */
  rerank?: {
    provider?: 'off' | 'http' | string;
    model?: string;
    base_url?: string;
    api_key?: string;
  };
  hooks?: {
    native_memcode?: boolean;
    external_agents?: boolean;
    host_timeout_seconds?: number;
  };
  git?: {
    auto_hook?: boolean;
    ingest_on_commit?: boolean;
    max_diff_size?: number;
    skip_merge_commits?: boolean;
    exclude_patterns?: string[];
    noise_keywords?: string[];
  };
  codegraph?: {
    exclude_patterns?: string[];
    max_file_bytes?: number;
    auto_refresh?: 'auto' | 'always' | 'never';
    external_context?: 'auto' | 'off';
    external_command?: string;
    external_timeout_ms?: number;
  };
  media?: {
    minimax?: {
      region?: string;
      api_key?: string;
      cn_api_key?: string;
      image_model?: string;
      image_base_url?: string;
      video_model?: string;
      video_base_url?: string;
    };
    transcription?: {
      provider?: string;
      model?: string;
      openai_api_key?: string;
      groq_api_key?: string;
    };
  };
  server?: {
    mcp_media_generation?: boolean;
    mcp_media_transcription?: boolean;
    transport?: 'stdio' | 'http';
    mcp_url?: string;
    dashboard?: boolean;
    dashboard_port?: number;
    port?: number;
  };
}

interface LoadTomlOptions {
  projectRoot?: string | null;
  homeDir?: string;
}

const configCache = new Map<string, MemorixTomlConfig>();

export function loadTomlConfig(options: LoadTomlOptions = {}): MemorixTomlConfig {
  const homeDir = options.homeDir ?? homedir();
  const projectRoot = options.projectRoot ?? null;
  const cacheKey = `${homeDir}\0${projectRoot ?? ''}`;
  const cached = configCache.get(cacheKey);
  if (cached) return cached;

  const userToml = getGlobalConfigTomlPath(homeDir);
  const projectToml = projectRoot ? getProjectConfigTomlPath(projectRoot) : null;

  const userConfig = existsSync(userToml) ? parseTomlConfig(readFileSync(userToml, 'utf8'), userToml) : {};
  const projectConfig = projectToml && existsSync(projectToml)
    ? parseTomlConfig(readFileSync(projectToml, 'utf8'), projectToml)
    : {};

  const merged = mergeTomlConfig(userConfig, projectConfig);
  configCache.set(cacheKey, merged);
  return merged;
}

export function resetTomlConfigCache(): void {
  configCache.clear();
}

function mergeTomlConfig(base: MemorixTomlConfig, override: MemorixTomlConfig): MemorixTomlConfig {
  return {
    ...base,
    ...override,
    agent: { ...base.agent, ...override.agent },
    memory: {
      ...base.memory,
      ...override.memory,
      llm: { ...base.memory?.llm, ...override.memory?.llm },
    },
    embedding: { ...base.embedding, ...override.embedding },
    retrieval: { ...base.retrieval, ...override.retrieval },
    rerank: { ...base.rerank, ...override.rerank },
    hooks: { ...base.hooks, ...override.hooks },
    git: { ...base.git, ...override.git },
    codegraph: { ...base.codegraph, ...override.codegraph },
    server: { ...base.server, ...override.server },
  };
}

export function parseTomlConfig(content: string, filePath: string): MemorixTomlConfig {
  const root: Record<string, unknown> = {};
  let current: Record<string, unknown> = root;

  for (const [index, rawLine] of content.split(/\r?\n/).entries()) {
    const line = stripComment(rawLine).trim();
    if (!line) continue;

    const tableMatch = line.match(/^\[([A-Za-z0-9_.-]+)\]$/);
    if (tableMatch) {
      current = ensureTable(root, tableMatch[1].split('.'), filePath, index + 1);
      continue;
    }

    const assignment = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!assignment) {
      throw new Error(`Invalid TOML syntax in ${filePath}:${index + 1}`);
    }
    const key = assignment[1];
    if (FORBIDDEN_TOML_KEYS.has(key)) {
      throw new Error(`Forbidden TOML key "${key}" in ${filePath}:${index + 1}`);
    }
    current[key] = parseTomlValue(assignment[2].trim(), filePath, index + 1);
  }

  const config = root as MemorixTomlConfig;
  const mode = config.resources?.profile;
  for (const [key, min, max] of [
    ['standby_seconds', 0, 86400], ['log_mib', 1, 256], ['vector_disk_mib', 1, 16384],
  ] as const) {
    const value = config.resources?.[key];
    if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) {
      throw new Error(`Invalid resources.${key}. Expected an integer from ${min} to ${max}.`);
    }
  }
  if (config.resources?.auto_clean !== undefined && typeof config.resources.auto_clean !== 'boolean') {
    throw new Error('Invalid resources.auto_clean. Expected true or false.');
  }
  if (mode !== undefined && !['low', 'auto', 'performance'].includes(mode)) {
    throw new Error('Invalid resources.profile. Choose low, auto or performance.');
  }
  for (const [name, lane] of [['agent', config.agent], ['memory.llm', config.memory?.llm]] as const) {
    if (lane?.thinking !== undefined && !THINKING_LEVELS.includes(lane.thinking)) {
      throw new Error(`Invalid ${name}.thinking in ${filePath}. Choose ${THINKING_LEVELS.join(', ')}.`);
    }
  }
  return config;
}

const FORBIDDEN_TOML_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function ensureTable(
  root: Record<string, unknown>,
  path: string[],
  filePath: string,
  line: number,
): Record<string, unknown> {
  let cursor = root;
  for (const part of path) {
    if (FORBIDDEN_TOML_KEYS.has(part)) {
      throw new Error(`Forbidden TOML table segment "${part}" in ${filePath}:${line}`);
    }
    const value = Object.hasOwn(cursor, part) ? cursor[part] : undefined;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      cursor[part] = {};
    }
    cursor = cursor[part] as Record<string, unknown>;
  }
  return cursor;
}

const TOML_ESCAPES: Record<string, string> = {
  '\\': '\\',
  '"': '"',
  n: '\n',
  r: '\r',
  t: '\t',
  b: '\b',
  f: '\f',
};

function unescapeBasicString(raw: string): string {
  return raw.replace(/\\(.)/g, (_, ch: string) => TOML_ESCAPES[ch] ?? `\\${ch}`);
}

function splitTomlArray(body: string, filePath: string, line: number): string[] {
  const entries: string[] = [];
  let start = 0;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let depth = 0;

  for (let i = 0; i < body.length; i++) {
    const char = body[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\' && quote === '"') {
      escaped = true;
      continue;
    }
    if (char === '"' || char === "'") {
      if (quote === char) quote = null;
      else if (quote === null) quote = char;
      continue;
    }
    if (quote !== null) continue;
    if (char === '[') depth++;
    else if (char === ']') depth--;
    else if (char === ',' && depth === 0) {
      const part = body.slice(start, i).trim();
      if (!part) throw new Error(`Unsupported TOML value in ${filePath}:${line}`);
      entries.push(part);
      start = i + 1;
    }
  }

  if (quote !== null || escaped || depth !== 0) {
    throw new Error(`Unsupported TOML value in ${filePath}:${line}`);
  }
  const tail = body.slice(start).trim();
  if (tail) entries.push(tail);
  return entries;
}

function parseTomlValue(raw: string, filePath: string, line: number): unknown {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    return unescapeBasicString(raw.slice(1, -1));
  }
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
    return raw.slice(1, -1);
  }
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^-?\d+$/.test(raw)) return Number.parseInt(raw, 10);
  if (/^-?\d+\.\d+$/.test(raw)) return Number.parseFloat(raw);
  if (raw.startsWith('[') && raw.endsWith(']')) {
    const body = raw.slice(1, -1).trim();
    if (!body) return [];
    return splitTomlArray(body, filePath, line).map((entry) => parseTomlValue(entry, filePath, line));
  }
  throw new Error(`Unsupported TOML value in ${filePath}:${line}`);
}

function stripComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\' && quote === '"') {
      escaped = true;
      continue;
    }
    if (char === '"' || char === "'") {
      if (quote === char) quote = null;
      else if (quote === null) quote = char;
      continue;
    }
    if (char === '#' && quote === null) {
      return line.slice(0, i);
    }
  }
  return line;
}
