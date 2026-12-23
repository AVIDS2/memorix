import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { getGlobalConfigTomlPath } from './config-paths.js';
import { loadFileConfig } from './legacy-loader.js';
import { type ThinkingLevel, parseTomlConfig, resetTomlConfigCache } from './toml-loader.js';
import { loadYamlConfig } from './yaml-loader.js';

export interface UserSettings {
  agentThinking?: ThinkingLevel;
  memoryThinking?: ThinkingLevel;
  llm?: { provider?: string; apiKey?: string; model?: string; baseUrl?: string };
  embedding?: string;
  embeddingApi?: { apiKey?: string; baseUrl?: string; model?: string };
  behavior?: { sessionInject?: string; formationMode?: string };
  [key: string]: unknown;
}

export function getConfigPath(home = homedir()) {
  return getGlobalConfigTomlPath(home);
}

// The editor shows persistent user settings only. Never materialize a shell
// override or a repository credential when saving an unrelated preference.
export function loadConfig(home = homedir()): UserSettings {
  const file = getConfigPath(home);
  const toml = parseTomlConfig(existsSync(file) ? readFileSync(file, 'utf8') : '', file);
  const yaml = loadYamlConfig(null, { homeDir: home });
  const old = loadFileConfig(home);
  const llm = toml.memory?.llm;
  const provider = llm?.provider ?? yaml.llm?.provider ?? old.llm?.provider;
  const embedding = toml.embedding;
  return {
    agentThinking: toml.agent?.thinking ?? 'off',
    memoryThinking: llm?.thinking ?? 'off',
    llm: llm?.enabled === false || !provider ? undefined : {
      provider, model: llm?.model ?? yaml.llm?.model ?? old.llm?.model,
      apiKey: llm?.api_key ?? yaml.llm?.apiKey ?? old.llm?.apiKey,
      baseUrl: llm?.base_url ?? yaml.llm?.baseUrl ?? old.llm?.baseUrl,
    },
    embedding: embedding?.provider ?? yaml.embedding?.provider ?? old.embedding,
    embeddingApi: {
      apiKey: embedding?.api_key ?? yaml.embedding?.apiKey ?? old.embeddingApi?.apiKey,
      baseUrl: embedding?.base_url ?? yaml.embedding?.baseUrl ?? old.embeddingApi?.baseUrl,
      model: embedding?.model ?? yaml.embedding?.model ?? old.embeddingApi?.model,
    },
    behavior: {
      sessionInject: toml.memory?.inject ?? yaml.behavior?.sessionInject,
      formationMode: toml.memory?.formation ?? yaml.behavior?.formationMode,
    },
  };
}

export type Edit = 'agentThinking' | 'memoryThinking' | 'llm' | 'embedding' | 'inject' | 'formation';

export function saveConfig(config: UserSettings, edit: Edit, home = homedir()): void {
  const file = getConfigPath(home);
  const original = existsSync(file) ? readFileSync(file, 'utf8') : '';
  parseTomlConfig(original, file);
  if (edit === 'agentThinking' || edit === 'memoryThinking') {
    const table = edit === 'agentThinking' ? 'agent' : 'memory.llm';
    writeUserToml(file, original, patchSection(original, table, new Map([['thinking', config[edit] ?? 'off']])));
    return;
  }
  const section = edit === 'llm' ? 'memory.llm' : edit === 'embedding' ? 'embedding' : 'memory';
  const connection = (model: UserSettings['embeddingApi']) =>
    ({ model: model?.model, api_key: model?.apiKey, base_url: model?.baseUrl });
  const patch = new Map(Object.entries(edit === 'llm'
    ? { enabled: Boolean(config.llm), provider: config.llm?.provider, ...connection(config.llm) }
    : edit === 'embedding' ? { provider: config.embedding, ...connection(config.embeddingApi) }
    : edit === 'inject' ? { inject: config.behavior?.sessionInject } : { formation: config.behavior?.formationMode }));
  writeUserToml(file, original, patchSection(original, section, patch));
}

export function patchSection(original: string, section: string, patch: Map<string, string | boolean | number | undefined>) {
  const lines = original ? original.replace(/\r?\n$/, '').split(/\r?\n/) : [];
  const output: string[] = [];
  let active = false;
  let seen = false;
  const flush = () => {
    for (const [key, value] of patch) if (value !== undefined) output.push(key + ' = ' + JSON.stringify(value));
    patch.clear();
  };
  for (const line of lines) {
    const header = line.match(/^\s*\[([\w.-]+)\]/);
    if (header) {
      if (active) flush();
      active = header[1] === section;
      if (active && seen) throw new Error('Duplicate table in config.toml');
      seen ||= active;
    }
    const key = active && line.match(/^\s*([\w-]+)\s*=/)?.[1];
    if (!key || !patch.has(key)) { output.push(line); continue; }
    const value = patch.get(key);
    const comment = line.match(/^\s*[\w-]+\s*=\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^#]*?)(\s*#.*)$/)?.[1];
    if (value !== undefined) output.push(key + ' = ' + JSON.stringify(value) + (comment ?? ''));
    else if (comment) output.push(comment.trimStart());
    patch.delete(key);
  }
  if (!seen) output.push(...(output.length ? [''] : []), '[' + section + ']');
  flush();
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  const content = output.join(newline) + newline;
  return content;
}

export function writeUserToml(file: string, original: string, content: string) {
  parseTomlConfig(content, file);
  if ((existsSync(file) ? readFileSync(file, 'utf8') : '') !== original) {
    throw new Error('Configuration changed during editing. Retry.');
  }
  mkdirSync(dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
    renameSync(temp, file);
    resetTomlConfigCache();
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}
