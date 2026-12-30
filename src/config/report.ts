import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import * as paths from './config-paths.js';
import { getLoadedEnvFiles, getLoadedEnvValue, withDotenvScope } from './dotenv-loader.js';
import { canInheritMemoryKey, getResolvedConfig } from './resolved-config.js';
import { parseTomlConfig } from './toml-loader.js';
import { getMediaConfig } from './media-config.js';
import { getDashboardMemoryKeyEnvs } from './provider-registry.js';
import { getBehaviorConfig } from './behavior.js';

interface Value { key: string; value: string; source: string; sensitive?: boolean }
function readField(doc: unknown, key: string): unknown {
  for (const name of key.split('.')) {
    if (!doc || typeof doc !== 'object' || !Object.hasOwn(doc, name)) return;
    doc = (doc as Record<string, unknown>)[name];
  }
  return doc;
}

export function configReport(projectRoot: string | null, home = homedir()) {
  return withDotenvScope(() => {
    const config = getResolvedConfig({ projectRoot, homeDir: home });
    const locations: Record<string, string | null> = {
      'user config.toml': paths.getGlobalConfigTomlPath(home),
      'project memorix.toml': projectRoot && paths.getProjectConfigTomlPath(projectRoot),
      'user memorix.yml': paths.getGlobalYamlPath(home),
      'project memorix.yml': projectRoot && paths.getProjectYamlPath(projectRoot),
      'legacy config.json': paths.getLegacyConfigJsonPath(home),
      'user .env': paths.getGlobalDotenvPath(home),
      'project .env': projectRoot && paths.getProjectDotenvPath(projectRoot),
    };
    const files = Object.fromEntries(Object.entries(locations).map(([key, file]) => [
      key, file ? { path: file, exists: existsSync(file) } : { path: 'unavailable', exists: false, unavailable: true },
    ]));
    const toml = (file: string | null) => file && existsSync(file) ? parseTomlConfig(readFileSync(file, 'utf8'), file) : {};
    const user = toml(locations['user config.toml']);
    const project = toml(locations['project memorix.toml']);
    const values: Value[] = [];
    function row(key: string, value: unknown, env: string[] = [], fallback = 'default', field = key) {
      const secret = /Key$/.test(key);
      const dotted = field.replace(/^llm\./, 'memory.llm.').replace(/[A-Z]/g, c => '_' + c.toLowerCase());
      const name = env.find(e => process.env[e] && ((secret ? process.env[e]?.trim() : process.env[e]) === String(value)
        || (typeof value === 'boolean' && (process.env[e] === '1') === value)));
      const globalOnly = dotted.startsWith('media.') || dotted.startsWith('server.mcp_media_');
      const source = name ? getLoadedEnvValue(name) === process.env[name] ? '.env' : 'env:' + name
        : !globalOnly && readField(project, dotted) !== undefined ? 'memorix.toml'
        : readField(user, dotted) !== undefined ? 'config.toml'
        : !globalOnly && !key.endsWith('.thinking') && value !== undefined && config.sources.legacy.length && fallback === 'default'
          ? 'legacy config' : fallback;
      let text = String(value ?? '');
      // An endpoint may contain a user name, key, private path or query parameters.
      if (text && key.endsWith('Url')) {
        try { text = new URL(text).origin; } catch { text = 'configured'; }
      }
      values.push({ key, source: text ? source : 'none',
        value: !text ? 'not set' : secret ? '****' + (text.length > 8 ? text.slice(-4) : '') : text,
        ...(secret && text ? { sensitive: true } : {}) });
      return source;
    }
    const llm = config.memory.llm;
    const memoryKeys = getDashboardMemoryKeyEnvs(llm.provider, llm.baseUrl);
    const media = getMediaConfig(home);
    let keySource = 'none';
    for (const [name, lane, prefix] of [
      ['llm', llm, 'MEMORIX_LLM'], ['agent', config.agent, 'MEMORIX_AGENT'],
      ['embedding', config.embedding, 'MEMORIX_EMBEDDING'], ['rerank', config.rerank, 'MEMORIX_RERANK'],
    ] as const) {
      const env = (field: string) => [prefix + '_' + field, ...(name === 'agent' ? ['MEMORIX_AGENT_LLM_' + field] : [])];
      row(name + '.provider', lane.provider, name === 'embedding' ? [prefix] : env('PROVIDER'));
      row(name + '.model', lane.model, env('MODEL'));
      row(name + '.baseUrl', lane.baseUrl, env('BASE_URL'));
      if (name === 'embedding') row('embedding.dimensions', config.embedding.dimensions, ['MEMORIX_EMBEDDING_DIMENSIONS']);
      if (name === 'agent' && !lane.apiKey && llm.apiKey && canInheritMemoryKey(config)) {
        values.push({ key: 'agent.apiKey', value: 'fallback to llm.apiKey', source: keySource });
      } else {
        const source = row(name + '.apiKey', lane.apiKey, name === 'llm' ? memoryKeys
          : name === 'embedding' ? [...env('API_KEY'), 'LITELLM_API_KEY', 'OPENROUTER_API_KEY', 'REQUESTY_API_KEY']
          : env('API_KEY'), name === 'rerank' && lane.apiKey && lane.apiKey === llm.apiKey ? 'memory.llm' : 'default');
        if (name === 'llm') keySource = source;
      }
    }
    row('llm.thinking', llm.thinking ?? 'off', [], 'default');
    row('agent.thinking', config.agent.thinking ?? 'off', [], 'default');
    row('llm.enabled', llm.enabled ?? true);
    row('media.minimax.region', media.region ?? 'global', ['MINIMAX_REGION']);
    row('media.minimax.imageModel', media.imageModel, ['MINIMAX_IMAGE_MODEL']);
    row('media.minimax.videoModel', media.videoModel, ['MINIMAX_VIDEO_MODEL']);
    row('media.minimax.imageBaseUrl', media.imageUrl, ['MINIMAX_IMAGE_BASE_URL']);
    row('media.minimax.videoBaseUrl', media.videoUrl, ['MINIMAX_VIDEO_BASE_URL']);
    row('media.minimax.apiKey', media.globalKey, ['MINIMAX_API_KEY']);
    row('media.minimax.cnApiKey', media.cnKey, ['MINIMAX_CN_API_KEY']);
    row('media.transcription.provider', media.audioProvider ?? 'openai', ['MEMORIX_TRANSCRIPTION_PROVIDER']);
    row('media.transcription.model', media.audioModel, ['MEMORIX_TRANSCRIPTION_MODEL']);
    row('media.transcription.openaiApiKey', media.openaiKey, ['OPENAI_API_KEY']);
    row('media.transcription.groqApiKey', media.groqKey, ['GROQ_API_KEY']);
    row('server.mcpMediaGeneration', media.generation, ['MEMORIX_MCP_MEDIA_GENERATION']);
    row('server.mcpMediaTranscription', media.transcription, ['MEMORIX_MCP_MEDIA_TRANSCRIPTION']);
    row('git.autoHook', config.git.autoHook ?? false);
    row('git.skipMergeCommits', config.git.skipMergeCommits ?? true);
    row('server.transport', config.server.transport ?? 'stdio');
    row('server.dashboard', config.server.dashboard ?? true);
    row('behavior.formationMode', config.memory.formation, ['MEMORIX_FORMATION_MODE'], 'default', 'memory.formation');
    row('behavior.sessionInject', config.memory.inject, [], 'default', 'memory.inject');
    const { sessionInject, autoCleanup, formationMode } = getBehaviorConfig({ projectRoot, homeDir: home });
    return { files, values, loadedEnvFiles: [...getLoadedEnvFiles()], overrides: config.sources.env,
      memoryPolicy: { sessionInject, autoCleanup, formationMode } };
  });
}
