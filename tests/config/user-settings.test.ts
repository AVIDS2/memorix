import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { getConfigPath, loadConfig, saveConfig } from '../../src/config/user-settings.js';
import { importModelSettings } from '../../src/config/model-import.js';
import { initLLM, setLLMConfig } from '../../src/llm/provider.js';
import { configReport } from '../../src/config/report.js';
import { getMediaConfig } from '../../src/config/media-config.js';
import { getResolvedConfig } from '../../src/config/resolved-config.js';
import { resetTomlConfigCache } from '../../src/config/toml-loader.js';
import { resetDotenv } from '../../src/config/dotenv-loader.js';
import { buildInitTomlConfig } from '../../src/cli/commands/init.js';

let dir: string;
let project: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'memorix-settings-'));
  project = join(dir, 'project');
  file = getConfigPath(dir);
  mkdirSync(dirname(file));
  mkdirSync(project);
  for (const key of Object.keys(process.env).filter(key => /^MEMORIX_(AGENT_|LLM_|EMBEDDING|RERANK_|API_KEY)/.test(key))) vi.stubEnv(key, undefined);
  for (const key of ['MEMORIX_LLM_PROVIDER', 'MEMORIX_API_KEY', 'MEMORIX_LLM_MODEL', 'MEMORIX_LLM_API_KEY', 'MEMORIX_EMBEDDING', 'MINIMAX_API_KEY',
    'MEMORIX_MCP_MEDIA_GENERATION', 'MEMORIX_MCP_MEDIA_TRANSCRIPTION', 'GROQ_API_KEY', 'MINIMAX_VIDEO_BASE_URL']) vi.stubEnv(key, undefined);
});
afterEach(() => {
  resetDotenv();
  resetTomlConfigCache();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it('edits the selected section only, with comments, quoting and cache invalidation', () => {
  const content = '# keep\r\n[memory.llm] # selected\r\nmodel = "before" # keep this too\r\ncustom = 9\r\n[server]\r\nport = 3987\r\n';
  writeFileSync(file, content);
  expect(getResolvedConfig({ homeDir: dir, projectRoot: null }).memory.llm.model).toBe('before');
  const llm = { provider: 'openai', model: 'a "quoted" value', apiKey: 'sample#key\\test' };
  saveConfig({ llm, _pendingEmbKey: 'discard', behavior: { formationMode: 'shadow' } }, 'llm', dir);
  expect(loadConfig(dir).llm).toMatchObject(llm);
  const savedLane = getResolvedConfig({ homeDir: dir, projectRoot: null }).memory.llm;
  expect(savedLane.apiKey === llm.apiKey).toBe(true);
  expect(savedLane.model).toBe(llm.model);
  const saved = readFileSync(file, 'utf8');
  expect(saved).toContain('# keep this too\r\ncustom = 9');
  expect(saved).toContain('[server]\r\nport = 3987');
  expect(saved).not.toMatch(/discard|shadow/);
  saveConfig({}, 'llm', dir);
  expect(loadConfig(dir).llm).toBeUndefined();
  expect(readFileSync(file, 'utf8')).not.toContain('sample#key');
});

it('preserves invalid TOML and does not write inherited credentials to disk', () => {
  writeFileSync(file, 'unrecognized input');
  expect(() => saveConfig({}, 'llm', dir)).toThrow();
  expect(readFileSync(file, 'utf8')).toBe('unrecognized input');
  writeFileSync(file, '');
  vi.stubEnv('MEMORIX_LLM_API_KEY', 'example-only-token');
  saveConfig({ ...loadConfig(dir), behavior: { sessionInject: 'silent' } }, 'inject', dir);
  expect(readFileSync(file, 'utf8')).toBe('[memory]\ninject = "silent"\n');
});

it('isolates global media settings and reports individual sources with no raw secrets', () => {
  writeFileSync(file, [
    '[memory.llm]', 'provider = "openai"', 'api_key = "private-example-key"',
    '[media.minimax]', 'api_key = "unused-credential"', 'image_model = "image-01"',
    '[media.transcription]', 'provider = "groq"', 'groq_api_key = "example-voice-key"',
    '[server]', 'mcp_media_transcription = true',
  ].join('\n'));
  writeFileSync(join(project, 'memorix.toml'), [
    '[memory.llm]', 'model = "project-model"', '[server]', 'mcp_media_generation = true',
    '[media.minimax]', 'api_key = "ignored"', 'video_base_url = "https://example.invalid"',
  ].join('\n'));
  writeFileSync(join(project, '.env'), 'MEMORIX_MCP_MEDIA_GENERATION=1\nMINIMAX_VIDEO_BASE_URL=https://example.invalid');
  const report = configReport(project, dir);
  expect(report.values).toEqual(expect.arrayContaining([
    expect.objectContaining({ key: 'llm.provider', source: 'config.toml' }),
    expect.objectContaining({ key: 'llm.model', source: 'memorix.toml', value: 'project-model' }),
    expect.objectContaining({ key: 'server.mcpMediaGeneration', value: 'false' }),
    expect.objectContaining({ key: 'server.mcpMediaTranscription', value: 'true' }),
  ]));
  expect(JSON.stringify(report)).not.toMatch(/unused-credential|private-example-key|example-voice-key/);
  expect(getMediaConfig(dir)).toMatchObject({ globalKey: 'unused-credential', groqKey: 'example-voice-key', videoUrl: undefined });
  vi.stubEnv('MEMORIX_LLM_MODEL', 'override');
  vi.stubEnv('MINIMAX_API_KEY', 'temporary');
  expect(configReport(project, dir).values.find(v => v.key === 'llm.model')?.source).toBe('env:MEMORIX_LLM_MODEL');
  expect(getMediaConfig(dir).globalKey).toBe('temporary');
});
it('reports no inherited agent key after switching away from a gateway preset', () => {
  vi.stubEnv('MEMORIX_LLM_PROVIDER', 'requesty');
  vi.stubEnv('REQUESTY_API_KEY', 'memory-only-key');
  const agentKey = () => configReport(project, dir).values.find(row => row.key === 'agent.apiKey');
  expect(agentKey()?.value).toBe('fallback to llm.apiKey');
  vi.stubEnv('MEMORIX_AGENT_PROVIDER', 'openai');
  expect(agentKey()?.value).toBe('not set');
});

it('keeps optional media and API credentials out of the project template', () => {
  const opts = { llmProvider: 'openai', embeddingProvider: 'api', gitAutoHook: false, sessionInject: 'minimal' } as const;
  expect(buildInitTomlConfig({ ...opts, scope: 'global' })).toContain('[media.minimax]');
  expect(buildInitTomlConfig({ ...opts, scope: 'project' })).not.toMatch(/api_key|media\./);
});

it('previews seven overrides, writes once, and refuses partial migration on conflict', () => {
  for (const [key, value] of Object.entries({
    API_KEY: 'example-memory', LLM_MODEL: 'chat', LLM_BASE_URL: 'https://memory.example/v1',
    EMBEDDING: 'api', EMBEDDING_MODEL: 'vector', EMBEDDING_BASE_URL: 'https://vector.example/v1',
    EMBEDDING_API_KEY: 'example-vector',
  })) vi.stubEnv('MEMORIX_' + key, value);
  const before = '[server]\nport = 3141 # keep\n';
  writeFileSync(file, before);
  const preview = importModelSettings(false, dir);
  expect(preview.pending).toHaveLength(7);
  expect(JSON.stringify(preview)).not.toMatch(/example-memory|example-vector/);
  expect(readFileSync(file, 'utf8')).toBe(before);
  expect(importModelSettings(true, dir).written).toBe(true);
  expect(importModelSettings(true, dir).matching).toHaveLength(7);
  expect(loadConfig(dir).embeddingApi?.model).toBe('vector');
  const after = readFileSync(file, 'utf8');
  expect(after.startsWith(before)).toBe(true);
  vi.stubEnv('MEMORIX_LLM_MODEL', 'other');
  vi.stubEnv('MEMORIX_AGENT_MODEL', 'new');
  expect(importModelSettings(true, dir)).toMatchObject({ written: false, conflicts: ['memory.llm.model'] });
  expect(readFileSync(file, 'utf8')).toBe(after);
});

it('keeps agent and memory thinking independent, including project overrides', () => {
  const options = { homeDir: dir, projectRoot: project };
  const levels = () => configReport(project, dir).values.filter(r => r.key.endsWith('.thinking'))
    .map(r => [r.key, r.value, r.source]);
  expect(levels()).toEqual([['llm.thinking', 'off', 'default'], ['agent.thinking', 'off', 'default']]);
  writeFileSync(file, '[agent]\nmodel = "test" # keep\n[memory.llm]\nenabled = false\n');
  saveConfig({ agentThinking: 'high' }, 'agentThinking', dir);
  saveConfig({ memoryThinking: 'low' }, 'memoryThinking', dir);
  expect(loadConfig(dir)).toMatchObject({ agentThinking: 'high', memoryThinking: 'low' });
  expect(readFileSync(file, 'utf8')).toContain('model = "test" # keep');
  writeFileSync(join(project, 'memorix.toml'), '[agent]\nthinking = "minimal"');
  expect(getResolvedConfig(options).memory.llm.enabled).toBe(false);
  expect(levels()).toEqual([['llm.thinking', 'low', 'config.toml'], ['agent.thinking', 'minimal', 'memorix.toml']]);
  writeFileSync(file, '[memory.llm]\nthinking = "typo"');
  expect(() => loadConfig(dir)).toThrow(/thinking/);
});

it('initializes independent thinking preferences from the two TOML sections', () => {
  writeFileSync(file, [
    '[agent]', 'thinking = "high"', 'model = "gpt-5.4"', 'provider = "openai"', 'api_key = "fixture"',
    '[memory.llm]', 'thinking = "low"', 'model = "gpt-5.4"', 'provider = "openai"', 'api_key = "fixture"',
  ].join('\n'));
  const options = { homeDir: dir, projectRoot: project };
  try {
    expect(initLLM({ ...options, scope: 'agent' })?.thinking).toBe('high');
    expect(initLLM({ ...options, scope: 'memory' })?.thinking).toBe('low');
    saveConfig({ memoryThinking: 'off' }, 'memoryThinking', dir);
    expect(initLLM({ ...options, scope: 'memory' })?.thinking ?? 'off').toBe('off');
    expect(initLLM({ ...options, scope: 'agent' })?.thinking).toBe('high');
  } finally { setLLMConfig(null); }
});
