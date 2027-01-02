import { createTestDir } from '../utils/temp-dir.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  getResolvedAgentLane,
  getResolvedConfig,
  getResolvedConfigForCwd,
  getResolvedEmbeddingLane,
  getResolvedMemoryLane,
  getResolvedRerankLane,
  resetResolvedConfigCache,
} from '../../src/config/resolved-config.js';
import { resetTomlConfigCache } from '../../src/config/toml-loader.js';
import { resetYamlConfigCache } from '../../src/config/yaml-loader.js';
import { resetDotenv } from '../../src/config/dotenv-loader.js';
import { getGitConfig, resetConfigCache } from '../../src/config.js';

const TMP = createTestDir();
const HOME = join(TMP, 'home');
const PROJECT = join(TMP, 'project');

const ENV_KEYS = [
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
  'MEMORIX_RERANK_PROVIDER',
  'MEMORIX_RERANK_MODEL',
  'MEMORIX_RERANK_BASE_URL',
  'MEMORIX_RERANK_API_KEY',
  'MEMORIX_CODEGRAPH_EXTERNAL_CONTEXT',
  'MEMORIX_CODEGRAPH_EXTERNAL_COMMAND',
  'MEMORIX_CODEGRAPH_EXTERNAL_TIMEOUT_MS',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
  'REQUESTY_API_KEY',
  'API_ROUTE_API_KEY',
  'CHEAPER_INFERENCE_API_KEY',
  'RUNCRATE_API_KEY',
  'MORSE_API_KEY',
  'ATLASCLOUD_API_KEY',
  'ATLARA_API_KEY',
  'HOPSCOTCH_API_KEY',
  'ANUBIS_ROUTER_API_KEY',
  'TRUSTEDROUTER_API_KEY',
  'MARTLLM_API_KEY',
  'XINDU_API_KEY',
  'AIAPI_NETWORK_API_KEY',
  'LITELLM_API_KEY',
];

describe('resolved config', () => {
  beforeEach(() => {
    vi.resetModules();
    rmSync(TMP, { recursive: true, force: true });
    mkdirSync(join(HOME, '.memorix'), { recursive: true });
    mkdirSync(PROJECT, { recursive: true });
    resetTomlConfigCache();
    resetYamlConfigCache();
    resetResolvedConfigCache();
    resetConfigCache();
    resetDotenv();
    for (const key of ENV_KEYS) delete process.env[key];
  });

  it('keeps preset credentials on the selected provider when the agent overrides memory settings', () => {
    const options = { projectRoot: null, homeDir: HOME };
    process.env.MEMORIX_LLM_PROVIDER = 'xindu';
    process.env.XINDU_API_KEY = 'xindu-test-key';
    process.env.MEMORIX_AGENT_MODEL = 'gemini-4-argon';
    expect(getResolvedAgentLane(options).apiKey).toBe('xindu-test-key');
    expect(getResolvedEmbeddingLane(options).apiKey).toBeUndefined();
    expect(getResolvedConfig(options).sources.env).toContain('XINDU_API_KEY');

    process.env.MEMORIX_AGENT_PROVIDER = 'openai';
    expect(getResolvedAgentLane(options).apiKey).toBeUndefined();
    process.env.MEMORIX_AGENT_PROVIDER = 'Xindu';
    process.env.MEMORIX_AGENT_BASE_URL = 'https://other.example/v1';
    expect(getResolvedAgentLane(options).apiKey).toBeUndefined();
    process.env.MEMORIX_AGENT_BASE_URL = 'https://xindu.xyz/v1/';
    expect(getResolvedAgentLane(options).apiKey).toBe('xindu-test-key');

    process.env.MEMORIX_LLM_PROVIDER = 'openai';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    expect(getResolvedAgentLane(options).apiKey).toBeUndefined();
    process.env.MEMORIX_AGENT_API_KEY = 'agent-test-key';
    expect(getResolvedAgentLane(options).apiKey).toBe('agent-test-key');
  });

  it('compares the actual LLM endpoint without applying rerank path rules', () => {
    const options = { projectRoot: null, homeDir: HOME };
    process.env.MEMORIX_LLM_PROVIDER = 'xindu';
    process.env.XINDU_API_KEY = 'xindu-only-key';
    process.env.MEMORIX_AGENT_BASE_URL = 'https://xindu.xyz';
    expect(getResolvedAgentLane(options).apiKey).toBe('xindu-only-key');
    process.env.MEMORIX_AGENT_BASE_URL = 'https://xindu.xyz/v1/rerank';
    expect(getResolvedAgentLane(options).apiKey).toBeUndefined();
    process.env.MEMORIX_AGENT_BASE_URL = 'http://xindu.xyz/v1';
    expect(getResolvedAgentLane(options).apiKey).toBeUndefined();
  });

  it('does not enable a separate agent with a memory-only preset variable', () => {
    const options = { projectRoot: null, homeDir: HOME };
    process.env.MEMORIX_AGENT_PROVIDER = 'xindu';
    process.env.XINDU_API_KEY = 'xindu-only-key';
    expect(getResolvedAgentLane(options).apiKey).toBeUndefined();
    process.env.MEMORIX_AGENT_API_KEY = ' ';
    process.env.MEMORIX_AGENT_LLM_API_KEY = 'legacy-agent-key';
    expect(getResolvedAgentLane(options).apiKey).toBe('legacy-agent-key');
  });

  it('uses the Atlas key only when its memory provider is selected', () => {
    process.env.ATLASCLOUD_API_KEY = 'atlas-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    process.env.MEMORIX_LLM_PROVIDER = 'atlascloud';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('atlas-test-key');
    process.env.MEMORIX_LLM_API_KEY = 'explicit-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('explicit-test-key');
  });

  it('resolves the built-in CodeGraph refresh policy from TOML', () => {
    writeFileSync(join(PROJECT, 'memorix.toml'), '[codegraph]\nauto_refresh = "never"\n', 'utf8');
    expect(getResolvedConfig({ projectRoot: PROJECT, homeDir: HOME }).codegraph.autoRefresh).toBe('never');
  });

  it('does not borrow other provider keys for Atlas memory', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'atlascloud';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
  });

  it('uses the Requesty key only when its memory provider is selected', () => {
    process.env.REQUESTY_API_KEY = 'requesty-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    process.env.MEMORIX_LLM_PROVIDER = 'requesty';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('requesty-test-key');
    process.env.MEMORIX_LLM_API_KEY = 'explicit-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('explicit-test-key');
  });

  it('does not borrow other provider keys for Requesty memory', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'requesty';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
  });

  it('uses the API Route key only for the selected memory preset and preserves explicit keys', () => {
    process.env.API_ROUTE_API_KEY = 'api-route-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    process.env.MEMORIX_LLM_PROVIDER = 'apiroute';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('api-route-test-key');
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).embedding.apiKey).toBeUndefined();
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).agent.apiKey).toBeUndefined();
    // Keep the existing agent-to-memory fallback when no agent lane is configured.
    expect(getResolvedAgentLane({ projectRoot: null, homeDir: HOME }).apiKey).toBe('api-route-test-key');
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).sources.env).toContain('API_ROUTE_API_KEY');
    process.env.MEMORIX_LLM_API_KEY = 'explicit-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('explicit-test-key');
  });

  it('does not borrow other provider keys for API Route memory', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'apiroute';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    process.env.REQUESTY_API_KEY = 'requesty-test-key';
    process.env.ATLASCLOUD_API_KEY = 'atlas-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).embedding.apiKey).toBeUndefined();
  });

  it('uses the Cheaper Inference key only for the selected memory preset and preserves explicit keys', () => {
    process.env.CHEAPER_INFERENCE_API_KEY = 'cheaper-inference-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    process.env.MEMORIX_LLM_PROVIDER = 'cheaperinference';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('cheaper-inference-test-key');
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).embedding.apiKey).toBeUndefined();
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).agent.apiKey).toBeUndefined();
    // Keep the existing agent-to-memory fallback when no agent lane is configured.
    expect(getResolvedAgentLane({ projectRoot: null, homeDir: HOME }).apiKey).toBe('cheaper-inference-test-key');
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).sources.env).toContain('CHEAPER_INFERENCE_API_KEY');
    process.env.MEMORIX_LLM_API_KEY = 'explicit-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('explicit-test-key');
  });

  it('does not borrow other provider keys for Cheaper Inference memory', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'cheaperinference';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    process.env.REQUESTY_API_KEY = 'requesty-test-key';
    process.env.API_ROUTE_API_KEY = 'api-route-test-key';
    process.env.ATLASCLOUD_API_KEY = 'atlas-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).embedding.apiKey).toBeUndefined();
  });

  it('uses the Runcrate key only for the selected memory preset and preserves explicit keys', () => {
    process.env.RUNCRATE_API_KEY = 'runcrate-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    process.env.MEMORIX_LLM_PROVIDER = 'runcrate';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('runcrate-test-key');
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).embedding.apiKey).toBeUndefined();
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).agent.apiKey).toBeUndefined();
    // Keep the existing agent-to-memory fallback when no agent lane is configured.
    expect(getResolvedAgentLane({ projectRoot: null, homeDir: HOME }).apiKey).toBe('runcrate-test-key');
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).sources.env).toContain('RUNCRATE_API_KEY');
    process.env.MEMORIX_LLM_API_KEY = 'explicit-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('explicit-test-key');
  });

  it('does not borrow other provider keys for Runcrate memory', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'runcrate';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    process.env.REQUESTY_API_KEY = 'requesty-test-key';
    process.env.API_ROUTE_API_KEY = 'api-route-test-key';
    process.env.CHEAPER_INFERENCE_API_KEY = 'cheaper-inference-test-key';
    process.env.ATLASCLOUD_API_KEY = 'atlas-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).embedding.apiKey).toBeUndefined();
  });

  it('uses the Morse key only for the selected memory preset and preserves explicit keys', () => {
    process.env.MORSE_API_KEY = 'morse-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    process.env.MEMORIX_LLM_PROVIDER = 'morse';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('morse-test-key');
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).embedding.apiKey).toBeUndefined();
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).agent.apiKey).toBeUndefined();
    // Keep the existing agent-to-memory fallback when no agent lane is configured.
    expect(getResolvedAgentLane({ projectRoot: null, homeDir: HOME }).apiKey).toBe('morse-test-key');
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).sources.env).toContain('MORSE_API_KEY');
    process.env.MEMORIX_LLM_API_KEY = 'explicit-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('explicit-test-key');
  });

  it('uses the Atlara key only for the selected memory preset and preserves explicit keys', () => {
    process.env.ATLARA_API_KEY = 'atlara-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    process.env.MEMORIX_LLM_PROVIDER = 'atlara';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('atlara-test-key');
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).embedding.apiKey).toBeUndefined();
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).agent.apiKey).toBeUndefined();
    // Keep the existing agent-to-memory fallback when no agent lane is configured.
    expect(getResolvedAgentLane({ projectRoot: null, homeDir: HOME }).apiKey).toBe('atlara-test-key');
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).sources.env).toContain('ATLARA_API_KEY');
    process.env.MEMORIX_LLM_API_KEY = 'explicit-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('explicit-test-key');
  });

  it('does not borrow other provider keys for Morse memory', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'morse';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    process.env.REQUESTY_API_KEY = 'requesty-test-key';
    process.env.API_ROUTE_API_KEY = 'api-route-test-key';
    process.env.CHEAPER_INFERENCE_API_KEY = 'cheaper-inference-test-key';
    process.env.RUNCRATE_API_KEY = 'runcrate-test-key';
    process.env.ATLASCLOUD_API_KEY = 'atlas-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).embedding.apiKey).toBeUndefined();
  });

  it('does not borrow other provider keys for Atlara memory', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'atlara';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    process.env.REQUESTY_API_KEY = 'requesty-test-key';
    process.env.API_ROUTE_API_KEY = 'api-route-test-key';
    process.env.CHEAPER_INFERENCE_API_KEY = 'cheaper-inference-test-key';
    process.env.RUNCRATE_API_KEY = 'runcrate-test-key';
    process.env.ATLASCLOUD_API_KEY = 'atlas-test-key';
    process.env.MORSE_API_KEY = 'morse-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).embedding.apiKey).toBeUndefined();
  });

  it('uses the Hopscotch key only for the selected memory preset and preserves explicit keys', () => {
    process.env.HOPSCOTCH_API_KEY = 'hopscotch-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    process.env.MEMORIX_LLM_PROVIDER = 'hopscotch';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('hopscotch-test-key');
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).embedding.apiKey).toBeUndefined();
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).agent.apiKey).toBeUndefined();
    // Keep the existing agent-to-memory fallback when no agent lane is configured.
    expect(getResolvedAgentLane({ projectRoot: null, homeDir: HOME }).apiKey).toBe('hopscotch-test-key');
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).sources.env).toContain('HOPSCOTCH_API_KEY');
    process.env.MEMORIX_LLM_API_KEY = 'explicit-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('explicit-test-key');
  });

  it('uses the TrustedRouter key only for the selected memory preset and preserves explicit keys', () => {
    process.env.TRUSTEDROUTER_API_KEY = 'trustedrouter-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    process.env.MEMORIX_LLM_PROVIDER = 'trustedrouter';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('trustedrouter-test-key');
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).embedding.apiKey).toBeUndefined();
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).agent.apiKey).toBeUndefined();
    // Keep the existing agent-to-memory fallback when no agent lane is configured.
    expect(getResolvedAgentLane({ projectRoot: null, homeDir: HOME }).apiKey).toBe('trustedrouter-test-key');
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).sources.env).toContain('TRUSTEDROUTER_API_KEY');
    process.env.MEMORIX_LLM_API_KEY = 'explicit-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('explicit-test-key');
  });

  it('does not borrow other provider keys for Hopscotch memory', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'hopscotch';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    process.env.REQUESTY_API_KEY = 'requesty-test-key';
    process.env.API_ROUTE_API_KEY = 'api-route-test-key';
    process.env.CHEAPER_INFERENCE_API_KEY = 'cheaper-inference-test-key';
    process.env.RUNCRATE_API_KEY = 'runcrate-test-key';
    process.env.ATLASCLOUD_API_KEY = 'atlas-test-key';
    process.env.MORSE_API_KEY = 'morse-test-key';
    process.env.ATLARA_API_KEY = 'atlara-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).embedding.apiKey).toBeUndefined();
  });

  it('does not borrow other provider keys for TrustedRouter memory', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'trustedrouter';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    process.env.REQUESTY_API_KEY = 'requesty-test-key';
    process.env.API_ROUTE_API_KEY = 'api-route-test-key';
    process.env.CHEAPER_INFERENCE_API_KEY = 'cheaper-inference-test-key';
    process.env.RUNCRATE_API_KEY = 'runcrate-test-key';
    process.env.ATLASCLOUD_API_KEY = 'atlas-test-key';
    process.env.MORSE_API_KEY = 'morse-test-key';
    process.env.ATLARA_API_KEY = 'atlara-test-key';
    process.env.HOPSCOTCH_API_KEY = 'hopscotch-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).embedding.apiKey).toBeUndefined();
  });

  it('keeps an explicitly configured agent lane when Hopscotch is the memory preset', () => {
    process.env.HOPSCOTCH_API_KEY = 'hopscotch-test-key';
    writeFileSync(join(HOME, '.memorix', 'config.toml'), [
      '[agent]',
      'provider = "anthropic"',
      'model = "agent-own-model"',
      'base_url = "https://agent.example.test/v1"',
      'api_key = "agent-own-key"',
      '',
      '[memory.llm]',
      'provider = "hopscotch"',
      'model = "z-ai/glm-5.3"',
    ].join('\n'), 'utf8');

    const agent = getResolvedAgentLane({ projectRoot: null, homeDir: HOME });
    expect(agent.provider).toBe('anthropic');
    expect(agent.model).toBe('agent-own-model');
    expect(agent.baseUrl).toBe('https://agent.example.test/v1');
    expect(agent.apiKey).toBe('agent-own-key');

    const memory = getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm;
    expect(memory.provider).toBe('hopscotch');
    expect(memory.model).toBe('z-ai/glm-5.3');
    expect(memory.apiKey).toBe('hopscotch-test-key');
  });

  it('keeps an explicitly configured agent lane when TrustedRouter is the memory preset', () => {
    process.env.TRUSTEDROUTER_API_KEY = 'trustedrouter-test-key';
    writeFileSync(join(HOME, '.memorix', 'config.toml'), [
      '[agent]',
      'provider = "anthropic"',
      'model = "agent-own-model"',
      'base_url = "https://agent.example.test/v1"',
      'api_key = "agent-own-key"',
      '',
      '[memory.llm]',
      'provider = "trustedrouter"',
      'model = "deepseek/deepseek-v4-flash"',
    ].join('\n'), 'utf8');

    const agent = getResolvedAgentLane({ projectRoot: null, homeDir: HOME });
    expect(agent.provider).toBe('anthropic');
    expect(agent.model).toBe('agent-own-model');
    expect(agent.baseUrl).toBe('https://agent.example.test/v1');
    expect(agent.apiKey).toBe('agent-own-key');

    const memory = getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm;
    expect(memory.provider).toBe('trustedrouter');
    expect(memory.model).toBe('deepseek/deepseek-v4-flash');
    expect(memory.apiKey).toBe('trustedrouter-test-key');
  });

  it('uses the Anubis Router key only for the selected memory preset and preserves explicit keys', () => {
    process.env.ANUBIS_ROUTER_API_KEY = 'anubis-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    process.env.MEMORIX_LLM_PROVIDER = 'anubisrouter';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('anubis-test-key');
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).embedding.apiKey).toBeUndefined();
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).agent.apiKey).toBeUndefined();
    // Keep the existing agent-to-memory fallback when no agent lane is configured.
    expect(getResolvedAgentLane({ projectRoot: null, homeDir: HOME }).apiKey).toBe('anubis-test-key');
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).sources.env).toContain('ANUBIS_ROUTER_API_KEY');
    process.env.MEMORIX_LLM_API_KEY = 'explicit-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('explicit-test-key');
  });

  it('does not borrow other provider keys for Anubis Router memory', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'anubisrouter';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    process.env.REQUESTY_API_KEY = 'requesty-test-key';
    process.env.ATLARA_API_KEY = 'atlara-test-key';
    process.env.HOPSCOTCH_API_KEY = 'hopscotch-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).embedding.apiKey).toBeUndefined();
  });

  it('uses the MartLLM key only for the selected memory preset and preserves explicit keys', () => {
    process.env.MARTLLM_API_KEY = 'martllm-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    process.env.MEMORIX_LLM_PROVIDER = 'martllm';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('martllm-test-key');
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).embedding.apiKey).toBeUndefined();
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).agent.apiKey).toBeUndefined();
    // Keep the existing agent-to-memory fallback when no agent lane is configured.
    expect(getResolvedAgentLane({ projectRoot: null, homeDir: HOME }).apiKey).toBe('martllm-test-key');
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).sources.env).toContain('MARTLLM_API_KEY');
    process.env.MEMORIX_LLM_API_KEY = 'explicit-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('explicit-test-key');
  });

  it('uses the AI API key only for the selected memory preset and preserves explicit keys', () => {
    process.env.AIAPI_NETWORK_API_KEY = 'aiapi-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    process.env.MEMORIX_LLM_PROVIDER = 'aiapi-network';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('aiapi-test-key');
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).embedding.apiKey).toBeUndefined();
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).agent.apiKey).toBeUndefined();
    // Keep the existing agent-to-memory fallback when no agent lane is configured.
    expect(getResolvedAgentLane({ projectRoot: null, homeDir: HOME }).apiKey).toBe('aiapi-test-key');
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).sources.env).toContain('AIAPI_NETWORK_API_KEY');
    process.env.MEMORIX_LLM_API_KEY = 'explicit-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('explicit-test-key');
  });

  it('does not borrow other provider keys for MartLLM memory', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'martllm';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    process.env.REQUESTY_API_KEY = 'requesty-test-key';
    process.env.TRUSTEDROUTER_API_KEY = 'trustedrouter-test-key';
    process.env.HOPSCOTCH_API_KEY = 'hopscotch-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).embedding.apiKey).toBeUndefined();
  });

  it('does not borrow other provider keys for AI API memory', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'aiapi-network';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    process.env.REQUESTY_API_KEY = 'requesty-test-key';
    process.env.TRUSTEDROUTER_API_KEY = 'trustedrouter-test-key';
    process.env.HOPSCOTCH_API_KEY = 'hopscotch-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).embedding.apiKey).toBeUndefined();
  });

  it('uses the LiteLLM key only for the lanes that select LiteLLM', () => {
    process.env.LITELLM_API_KEY = 'sk-litellm-test';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    expect(getResolvedEmbeddingLane({ projectRoot: null, homeDir: HOME }).apiKey).toBeUndefined();
    process.env.MEMORIX_LLM_PROVIDER = 'litellm';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('sk-litellm-test');
    expect(getResolvedEmbeddingLane({ projectRoot: null, homeDir: HOME }).apiKey).toBeUndefined();
    process.env.MEMORIX_EMBEDDING = 'litellm';
    expect(getResolvedEmbeddingLane({ projectRoot: null, homeDir: HOME }).apiKey).toBe('sk-litellm-test');
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).sources.env).toContain('LITELLM_API_KEY');
    process.env.MEMORIX_EMBEDDING_API_KEY = 'explicit-embedding-key';
    expect(getResolvedEmbeddingLane({ projectRoot: null, homeDir: HOME }).apiKey).toBe('explicit-embedding-key');
  });

  it('does not borrow other provider keys for LiteLLM lanes', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'litellm';
    process.env.MEMORIX_EMBEDDING = 'litellm';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    process.env.REQUESTY_API_KEY = 'requesty-test-key';
    process.env.API_ROUTE_API_KEY = 'api-route-test-key';
    process.env.CHEAPER_INFERENCE_API_KEY = 'cheaper-inference-test-key';
    process.env.RUNCRATE_API_KEY = 'runcrate-test-key';
    process.env.ATLASCLOUD_API_KEY = 'atlas-test-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).embedding.apiKey).toBeUndefined();
  });


  it('resolves TOML lanes above legacy YAML', () => {
    writeFileSync(join(HOME, '.memorix', 'config.toml'), [
      '[agent]',
      'provider = "agent-from-toml"',
      'model = "agent-model"',
      '',
      '[memory.llm]',
      'provider = "memory-from-toml"',
      'model = "memory-model"',
      '',
      '[embedding]',
      'provider = "api"',
      'model = "embed-model"',
    ].join('\n'), 'utf8');
    writeFileSync(join(HOME, '.memorix', 'memorix.yml'), 'agent:\n  provider: agent-from-yaml\n', 'utf8');

    const cfg = getResolvedConfig({ projectRoot: null, homeDir: HOME });

    expect(cfg.agent.provider).toBe('agent-from-toml');
    expect(cfg.memory.llm.provider).toBe('memory-from-toml');
    expect(cfg.embedding.provider).toBe('api');
  });

  it('lets project TOML override global TOML after project root is known', () => {
    writeFileSync(join(HOME, '.memorix', 'config.toml'), '[agent]\nmodel = "global-model"\n', 'utf8');
    writeFileSync(join(PROJECT, 'memorix.toml'), '[agent]\nmodel = "project-model"\n', 'utf8');

    expect(getResolvedAgentLane({ projectRoot: PROJECT, homeDir: HOME }).model).toBe('project-model');
  });

  it('keeps environment variables above TOML', () => {
    writeFileSync(join(HOME, '.memorix', 'config.toml'), '[agent]\nmodel = "toml-model"\n', 'utf8');
    process.env.MEMORIX_AGENT_MODEL = 'env-model';

    expect(getResolvedAgentLane({ projectRoot: null, homeDir: HOME }).model).toBe('env-model');
  });

  it('loads dotenv before resolving lanes and switches project dotenv cleanly', () => {
    const projectB = join(TMP, 'project-b');
    mkdirSync(projectB, { recursive: true });
    writeFileSync(join(PROJECT, '.env'), 'MEMORIX_EMBEDDING_API_KEY=project-a-key\n', 'utf8');
    writeFileSync(join(projectB, '.env'), 'MEMORIX_EMBEDDING_API_KEY=project-b-key\n', 'utf8');

    expect(getResolvedEmbeddingLane({ projectRoot: PROJECT, homeDir: HOME }).apiKey).toBe('project-a-key');
    expect(getResolvedEmbeddingLane({ projectRoot: projectB, homeDir: HOME }).apiKey).toBe('project-b-key');
  });

  it('loads the user .env for an unbound dashboard lane without reading a project .env', () => {
    writeFileSync(join(HOME, '.memorix', '.env'), 'MEMORIX_LLM_API_KEY=user-key\n', 'utf8');
    writeFileSync(join(PROJECT, '.env'), 'MEMORIX_LLM_API_KEY=project-key\n', 'utf8');

    const cfg = getResolvedConfig({ projectRoot: null, homeDir: HOME });

    expect(cfg.memory.llm.apiKey).toBe('user-key');
    expect(cfg.memory.llm.apiKey).not.toContain('project-key');
    expect(cfg.sources.env).toContain('MEMORIX_LLM_API_KEY');
  });

  it('keeps env priority above project TOML and never exposes key material in sources', () => {
    writeFileSync(join(PROJECT, 'memorix.toml'), [
      '[memory.llm]',
      'model = "project-model"',
      'api_key = "toml-secret"',
      '',
      '[embedding]',
      'provider = "api"',
    ].join('\n'), 'utf8');
    process.env.MEMORIX_LLM_MODEL = 'env-model';
    process.env.MEMORIX_LLM_API_KEY = 'env-secret';

    const cfg = getResolvedConfig({ projectRoot: PROJECT, homeDir: HOME });

    expect(cfg.memory.llm.model).toBe('env-model');
    expect(cfg.memory.llm.apiKey).toBe('env-secret');
    expect(JSON.stringify(cfg.sources)).not.toContain('secret');
  });

  it('keeps embedding lane isolated from memory and agent credentials', () => {
    process.env.MEMORIX_API_KEY = 'memory-key';
    process.env.MEMORIX_AGENT_API_KEY = 'agent-key';

    expect(getResolvedEmbeddingLane({ projectRoot: null, homeDir: HOME }).apiKey).toBeUndefined();
  });

  it('uses an OpenRouter key for its embedding lane without enabling the memory LLM lane', () => {
    process.env.OPENROUTER_API_KEY = 'embedding-only-key';
    writeFileSync(join(HOME, '.memorix', 'config.toml'), [
      '[embedding]',
      'provider = "api"',
      'base_url = "https://openrouter.ai/api/v1"',
    ].join('\n'), 'utf8');

    const cfg = getResolvedConfig({ projectRoot: null, homeDir: HOME });

    expect(cfg.embedding.apiKey).toBe('embedding-only-key');
    expect(cfg.memory.llm.apiKey).toBeUndefined();
  });

  it('allows an OpenRouter key for an explicitly configured memory LLM lane', () => {
    process.env.OPENROUTER_API_KEY = 'memory-openrouter-key';
    process.env.MEMORIX_LLM_PROVIDER = 'openrouter';

    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('memory-openrouter-key');
  });

  it('recognizes an explicit OpenRouter memory base URL without a provider label', () => {
    process.env.OPENROUTER_API_KEY = 'memory-openrouter-base-url-key';
    process.env.MEMORIX_LLM_BASE_URL = 'https://openrouter.ai/api/v1';

    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('memory-openrouter-base-url-key');
  });

  it('returns memory LLM simple key from MEMORIX_API_KEY', () => {
    process.env.MEMORIX_API_KEY = 'memory-key';

    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('memory-key');
  });

  it('reports active TOML, legacy, and env config sources', () => {
    writeFileSync(join(HOME, '.memorix', 'config.toml'), '[agent]\nmodel = "global-model"\n', 'utf8');
    writeFileSync(join(PROJECT, 'memorix.toml'), '[agent]\nmodel = "project-model"\n', 'utf8');
    writeFileSync(join(HOME, '.memorix', 'memorix.yml'), 'llm:\n  model: yaml-model\n', 'utf8');
    process.env.MEMORIX_AGENT_MODEL = 'env-model';

    const cfg = getResolvedConfig({ projectRoot: PROJECT, homeDir: HOME });

    expect(cfg.sources.toml).toEqual([
      join(HOME, '.memorix', 'config.toml'),
      join(PROJECT, 'memorix.toml'),
    ]);
    expect(cfg.sources.legacy).toContain(join(HOME, '.memorix', 'memorix.yml'));
    expect(cfg.sources.env).toContain('MEMORIX_AGENT_MODEL');
  });

  it('resolves project override from detected git root, not arbitrary nested cwd', () => {
    const nested = join(PROJECT, 'packages', 'app');
    mkdirSync(join(PROJECT, '.git'), { recursive: true });
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(PROJECT, 'memorix.toml'), '[agent]\nmodel = "git-root-model"\n', 'utf8');

    const previousHome = process.env.USERPROFILE;
    process.env.USERPROFILE = HOME;
    const cfg = getResolvedConfigForCwd(nested);
    if (previousHome === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousHome;

    expect(cfg.agent.model).toBe('git-root-model');
    expect(cfg.sources.toml).toContain(join(PROJECT, 'memorix.toml'));
  });

  it('resolves git settings from TOML above legacy YAML', () => {
    writeFileSync(join(HOME, '.memorix', 'config.toml'), [
      '[git]',
      'auto_hook = true',
      'ingest_on_commit = false',
      'max_diff_size = 2048',
      'skip_merge_commits = false',
      'exclude_patterns = ["dist/**", "*.lock"]',
    ].join('\n'), 'utf8');
    writeFileSync(join(HOME, '.memorix', 'memorix.yml'), [
      'git:',
      '  autoHook: false',
      '  maxDiffSize: 999',
    ].join('\n'), 'utf8');

    const cfg = getResolvedConfig({ projectRoot: null, homeDir: HOME });

    expect(cfg.git.autoHook).toBe(true);
    expect(cfg.git.ingestOnCommit).toBe(false);
    expect(cfg.git.maxDiffSize).toBe(2048);
    expect(cfg.git.skipMergeCommits).toBe(false);
    expect(cfg.git.excludePatterns).toEqual(['dist/**', '*.lock']);
  });

  it('resolves HTTP rerank from env above TOML and inherits the LLM bearer', () => {
    writeFileSync(join(HOME, '.memorix', 'config.toml'), [
      '[memory.llm]',
      'base_url = "https://llm.example/v1"',
      'api_key = "llm-key"',
      '',
      '[rerank]',
      'provider = "http"',
      'model = "rerank-model"',
    ].join('\n'), 'utf8');
    process.env.MEMORIX_RERANK_PROVIDER = 'http';

    const lane = getResolvedRerankLane({ projectRoot: null, homeDir: HOME });

    expect(lane.provider).toBe('http');
    expect(lane.model).toBe('rerank-model');
    expect(lane.baseUrl).toBe('https://llm.example/v1');
    expect(lane.apiKey).toBe('llm-key');
    expect(lane.canSendRequest).toBe(true);
    expect(getResolvedConfig({ projectRoot: null, homeDir: HOME }).sources.env).toContain('MEMORIX_RERANK_PROVIDER');
  });

  it('keeps an explicit public host when the user configured it', () => {
    process.env.MEMORIX_RERANK_PROVIDER = 'http';
    process.env.MEMORIX_RERANK_BASE_URL = 'https://api.example.com/v1';
    process.env.MEMORIX_RERANK_MODEL = 'rerank-model';
    process.env.MEMORIX_RERANK_API_KEY = 'rerank-key';

    const lane = getResolvedRerankLane({ projectRoot: null, homeDir: HOME });
    expect(lane.provider).toBe('http');
    expect(lane.baseUrl).toBe('https://api.example.com/v1');
    expect(lane.model).toBe('rerank-model');
  });

  it('inherits the memory LLM key when the explicit rerank URL is the same endpoint', () => {
    writeFileSync(join(HOME, '.memorix', 'config.toml'), [
      '[memory.llm]',
      'base_url = "https://llm.example/v1"',
      'api_key = "llm-key"',
      '',
      '[rerank]',
      'provider = "http"',
      'model = "rerank-model"',
      'base_url = "https://LLM.example/v1/"',
    ].join('\n'), 'utf8');

    const lane = getResolvedRerankLane({ projectRoot: null, homeDir: HOME });

    expect(lane.provider).toBe('http');
    expect(lane.baseUrl).toBe('https://LLM.example/v1/');
    expect(lane.apiKey).toBe('llm-key');
    expect(lane.canSendRequest).toBe(true);
  });

  it('inherits the memory LLM key when the rerank URL only adds a /rerank suffix', () => {
    writeFileSync(join(HOME, '.memorix', 'config.toml'), [
      '[memory.llm]',
      'base_url = "https://llm.example/v1"',
      'api_key = "llm-key"',
      '',
      '[rerank]',
      'provider = "http"',
      'model = "rerank-model"',
      'base_url = "https://llm.example/v1/rerank"',
    ].join('\n'), 'utf8');

    const lane = getResolvedRerankLane({ projectRoot: null, homeDir: HOME });

    expect(lane.baseUrl).toBe('https://llm.example/v1/rerank');
    expect(lane.apiKey).toBe('llm-key');
    expect(lane.canSendRequest).toBe(true);
  });

  it('does not inherit the memory LLM key when the rerank URL is a different endpoint', () => {
    writeFileSync(join(HOME, '.memorix', 'config.toml'), [
      '[memory.llm]',
      'base_url = "https://llm.example/v1"',
      'api_key = "llm-key"',
      '',
      '[rerank]',
      'provider = "http"',
      'model = "rerank-model"',
      'base_url = "https://api.example.com/v1"',
    ].join('\n'), 'utf8');

    const lane = getResolvedRerankLane({ projectRoot: null, homeDir: HOME });

    expect(lane.provider).toBe('http');
    expect(lane.baseUrl).toBe('https://api.example.com/v1');
    expect(lane.apiKey).toBeUndefined();
    expect(lane.canSendRequest).toBe(false);
  });

  it('uses a dedicated rerank key when the endpoint differs from the memory LLM', () => {
    writeFileSync(join(HOME, '.memorix', 'config.toml'), [
      '[memory.llm]',
      'base_url = "https://llm.example/v1"',
      'api_key = "llm-key"',
      '',
      '[rerank]',
      'provider = "http"',
      'model = "rerank-model"',
      'base_url = "https://api.example.com/v1"',
      'api_key = "rerank-key"',
    ].join('\n'), 'utf8');

    const lane = getResolvedRerankLane({ projectRoot: null, homeDir: HOME });

    expect(lane.apiKey).toBe('rerank-key');
    expect(lane.canSendRequest).toBe(true);
  });

  it('resolves CodeGraph scan limits from TOML above legacy YAML', () => {
    writeFileSync(join(HOME, '.memorix', 'config.toml'), [
      '[codegraph]',
      'exclude_patterns = ["vendor/**", "**/generated/**"]',
      'max_file_bytes = 524288',
    ].join('\n'), 'utf8');
    writeFileSync(join(HOME, '.memorix', 'memorix.yml'), [
      'codegraph:',
      '  excludePatterns:',
      '    - ignored-from-yaml/**',
      '  maxFileBytes: 123',
    ].join('\n'), 'utf8');

    const cfg = getResolvedConfig({ projectRoot: null, homeDir: HOME });

    expect(cfg.codegraph.excludePatterns).toEqual(['vendor/**', '**/generated/**']);
    expect(cfg.codegraph.maxFileBytes).toBe(524288);
  });

  it('resolves bounded external CodeGraph context settings without credentials', () => {
    writeFileSync(join(HOME, '.memorix', 'config.toml'), [
      '[codegraph]',
      'external_context = "off"',
      'external_command = "C:\\\\tools\\\\codegraph.cmd"',
      'external_timeout_ms = 900',
    ].join('\n'), 'utf8');
    process.env.MEMORIX_CODEGRAPH_EXTERNAL_CONTEXT = 'auto';
    process.env.MEMORIX_CODEGRAPH_EXTERNAL_TIMEOUT_MS = '700';

    const cfg = getResolvedConfig({ projectRoot: null, homeDir: HOME });

    expect(cfg.codegraph.externalContext).toBe('auto');
    expect(cfg.codegraph.externalCommand).toBe('C:\\tools\\codegraph.cmd');
    expect(cfg.codegraph.externalTimeoutMs).toBe(700);
    expect(cfg.sources.env).toEqual(expect.arrayContaining([
      'MEMORIX_CODEGRAPH_EXTERNAL_CONTEXT',
      'MEMORIX_CODEGRAPH_EXTERNAL_TIMEOUT_MS',
    ]));
  });

  it('normalizes mixed-case and whitespace preset provider names for key resolution and isolation', () => {
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';

    process.env.MEMORIX_LLM_PROVIDER = ' AtlasCloud ';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    process.env.ATLASCLOUD_API_KEY = 'atlas-mixed-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('atlas-mixed-key');

    process.env.MEMORIX_LLM_PROVIDER = ' Morse ';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBeUndefined();
    process.env.MORSE_API_KEY = 'morse-mixed-key';
    expect(getResolvedMemoryLane({ projectRoot: null, homeDir: HOME }).llm.apiKey).toBe('morse-mixed-key');
  });

  it('uses git TOML settings in runtime getGitConfig after project root detection', () => {
    writeFileSync(join(PROJECT, 'memorix.toml'), [
      '[git]',
      'auto_hook = true',
      'max_diff_size = 4096',
      'skip_merge_commits = false',
    ].join('\n'), 'utf8');

    const cfg = getGitConfig({ projectRoot: PROJECT, homeDir: HOME });

    expect(cfg.autoHook).toBe(true);
    expect(cfg.maxDiffSize).toBe(4096);
    expect(cfg.skipMergeCommits).toBe(false);
  });
});
