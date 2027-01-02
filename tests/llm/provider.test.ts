import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  callLLM,
  callLLMWithTools,
  callLLMWithToolsStream,
  initLLM,
  normalizeOpenAICompatibleBaseUrl,
  parseLLMTimeoutMs,
  setLLMConfig,
} from '../../src/llm/provider.ts';
import { resetConfigCache, resetDotenv } from '../../src/config.ts';

const TEST_ROOT = mkdtempSync(join(tmpdir(), 'memorix-llm-provider-'));
const TEST_HOME = join(TEST_ROOT, 'home');
const TEST_PROJECT = join(TEST_ROOT, 'project');
mkdirSync(TEST_HOME, { recursive: true });
mkdirSync(TEST_PROJECT, { recursive: true });

afterAll(() => {
  rmSync(TEST_ROOT, { recursive: true, force: true });
});

const LLM_ENV_KEYS = [
  'MEMORIX_AGENT_API_KEY',
  'MEMORIX_AGENT_PROVIDER',
  'MEMORIX_AGENT_MODEL',
  'MEMORIX_AGENT_BASE_URL',
  'MEMORIX_AGENT_LLM_API_KEY',
  'MEMORIX_AGENT_LLM_PROVIDER',
  'MEMORIX_AGENT_LLM_MODEL',
  'MEMORIX_AGENT_LLM_BASE_URL',
  'MEMORIX_LLM_API_KEY',
  'MEMORIX_LLM_PROVIDER',
  'MEMORIX_LLM_MODEL',
  'MEMORIX_LLM_BASE_URL',
  'MEMORIX_API_KEY',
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

function clearLLMEnv() {
  for (const key of LLM_ENV_KEYS) delete process.env[key];
}

describe('initLLM config scopes', () => {
  beforeEach(() => {
    clearLLMEnv();
    resetConfigCache();
    resetDotenv();
    setLLMConfig(null);
  });

  afterEach(() => {
    clearLLMEnv();
    resetConfigCache();
    resetDotenv();
    setLLMConfig(null);
  });

  it('defaults OpenAI memory and agent to gpt-5.6-luna and preserves explicit models', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'openai';
    process.env.MEMORIX_LLM_API_KEY = 'sk-memory';
    process.env.MEMORIX_AGENT_PROVIDER = 'openai';
    process.env.MEMORIX_AGENT_API_KEY = 'sk-agent';
    const options = { projectRoot: TEST_PROJECT, homeDir: TEST_HOME };
    for (const scope of ['memory', 'agent'] as const) {
      expect(initLLM({ ...options, scope })).toMatchObject({
        provider: 'openai', model: 'gpt-5.6-luna', baseUrl: 'https://api.openai.com/v1',
      });
    }
    process.env.MEMORIX_LLM_MODEL = 'gpt-4.1-nano';
    process.env.MEMORIX_AGENT_MODEL = 'agent-model';
    expect(initLLM({ ...options, scope: 'memory' })?.model).toBe('gpt-4.1-nano');
    expect(initLLM({ ...options, scope: 'agent' })?.model).toBe('agent-model');
  });

  it('sends direct OpenAI gpt-5.6-luna completion tokens and mapped reasoning effort', async () => {
    const fetchMock = vi.fn().mockImplementation(async () =>
      Response.json({ choices: [{ message: { content: 'ok' } }] }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      for (const [thinking, effort] of [['off', 'none'], ['minimal', 'low'], ['xhigh', 'xhigh']] as const) {
        fetchMock.mockClear();
        setLLMConfig({ provider: 'openai', apiKey: 'sk-test', model: 'gpt-5.6-luna',
          baseUrl: 'https://api.openai.com/v1', thinking });
        expect((await callLLM('Summarize.', 'A fact.')).content).toBe('ok');
        const [url, options] = fetchMock.mock.calls[0];
        expect(url).toBe('https://api.openai.com/v1/chat/completions');
        const body = JSON.parse(options.body);
        expect(body).toMatchObject({ model: 'gpt-5.6-luna', max_completion_tokens: 1024, reasoning_effort: effort });
        expect(body).not.toHaveProperty('max_tokens');
        expect(body).not.toHaveProperty('temperature');
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('initializes the optional Atlas memory preset and preserves explicit overrides', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'atlascloud';
    process.env.MEMORIX_LLM_API_KEY = 'atlas-test-key';
    const options = { scope: 'memory' as const, projectRoot: TEST_PROJECT, homeDir: TEST_HOME };
    expect(initLLM(options)).toEqual({
      provider: 'atlascloud', apiKey: 'atlas-test-key',
      model: 'deepseek-ai/deepseek-v3.2', baseUrl: 'https://api.atlascloud.ai/v1',
    });
    process.env.MEMORIX_LLM_MODEL = 'custom-model';
    process.env.MEMORIX_LLM_BASE_URL = 'https://gateway.example/v1';
    expect(initLLM(options)).toMatchObject({
      model: 'custom-model', baseUrl: 'https://gateway.example/v1',
    });
  });

  it('initializes the optional Requesty memory preset from REQUESTY_API_KEY', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'requesty';
    process.env.REQUESTY_API_KEY = 'requesty-test-key';
    const options = { scope: 'memory' as const, projectRoot: TEST_PROJECT, homeDir: TEST_HOME };
    expect(initLLM(options)).toEqual({
      provider: 'requesty', apiKey: 'requesty-test-key',
      model: 'openai/gpt-4.1-nano', baseUrl: 'https://router.requesty.ai/v1',
    });
    process.env.MEMORIX_LLM_MODEL = 'anthropic/claude-sonnet-4-5';
    process.env.MEMORIX_LLM_BASE_URL = 'https://router.eu.requesty.ai/v1';
    expect(initLLM(options)).toMatchObject({
      model: 'anthropic/claude-sonnet-4-5', baseUrl: 'https://router.eu.requesty.ai/v1',
    });
  });

  it('initializes API Route memory with its dedicated key and preserves explicit overrides', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'apiroute';
    process.env.API_ROUTE_API_KEY = 'api-route-test-key';
    const options = { scope: 'memory' as const, projectRoot: TEST_PROJECT, homeDir: TEST_HOME };
    expect(initLLM(options)).toEqual({
      provider: 'apiroute', apiKey: 'api-route-test-key',
      model: 'deepseek-v4.1-flash', baseUrl: 'https://global.api-route.com/v1',
    });
    process.env.MEMORIX_LLM_MODEL = 'custom-model';
    process.env.MEMORIX_LLM_BASE_URL = 'https://gateway.example/v1';
    expect(initLLM(options)).toMatchObject({
      model: 'custom-model', baseUrl: 'https://gateway.example/v1',
    });
  });

  it('leaves API Route memory disabled when only unrelated keys are available', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'apiroute';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    expect(initLLM({ scope: 'memory', projectRoot: TEST_PROJECT, homeDir: TEST_HOME })).toBeNull();
  });

  it('initializes Cheaper Inference memory with its dedicated key and preserves explicit overrides', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'cheaperinference';
    process.env.CHEAPER_INFERENCE_API_KEY = 'cheaper-inference-test-key';
    const options = { scope: 'memory' as const, projectRoot: TEST_PROJECT, homeDir: TEST_HOME };
    expect(initLLM(options)).toEqual({
      provider: 'cheaperinference', apiKey: 'cheaper-inference-test-key',
      model: 'gpt-5.4-mini', baseUrl: 'https://api.cheaperinference.com/v1',
    });
    process.env.MEMORIX_LLM_MODEL = 'custom-model';
    process.env.MEMORIX_LLM_BASE_URL = 'https://gateway.example/v1';
    expect(initLLM(options)).toMatchObject({
      model: 'custom-model', baseUrl: 'https://gateway.example/v1',
    });
  });

  it('leaves Cheaper Inference memory disabled when only unrelated keys are available', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'cheaperinference';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    expect(initLLM({ scope: 'memory', projectRoot: TEST_PROJECT, homeDir: TEST_HOME })).toBeNull();
  });

  it('initializes Runcrate memory with its dedicated key and preserves explicit overrides', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'runcrate';
    process.env.RUNCRATE_API_KEY = 'runcrate-test-key';
    const options = { scope: 'memory' as const, projectRoot: TEST_PROJECT, homeDir: TEST_HOME };
    expect(initLLM(options)).toEqual({
      provider: 'runcrate', apiKey: 'runcrate-test-key',
      model: 'deepseek-ai/DeepSeek-V4.1-Flash', baseUrl: 'https://api.runcrate.ai/v1',
    });
    process.env.MEMORIX_LLM_MODEL = 'custom-model';
    process.env.MEMORIX_LLM_BASE_URL = 'https://gateway.example/v1';
    expect(initLLM(options)).toMatchObject({
      model: 'custom-model', baseUrl: 'https://gateway.example/v1',
    });
  });

  it('leaves Runcrate memory disabled when only unrelated keys are available', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'runcrate';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    expect(initLLM({ scope: 'memory', projectRoot: TEST_PROJECT, homeDir: TEST_HOME })).toBeNull();
  });

  it('initializes Morse memory with its dedicated key and preserves explicit overrides', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'morse';
    process.env.MORSE_API_KEY = 'morse-test-key';
    const options = { scope: 'memory' as const, projectRoot: TEST_PROJECT, homeDir: TEST_HOME };
    expect(initLLM(options)).toEqual({
      provider: 'morse', apiKey: 'morse-test-key',
      model: 'z-ai/glm-5.3-flash', baseUrl: 'https://inference.trymorse.ai/v1',
    });
    process.env.MEMORIX_LLM_MODEL = 'custom-model';
    process.env.MEMORIX_LLM_BASE_URL = 'https://gateway.example/v1';
    expect(initLLM(options)).toMatchObject({
      model: 'custom-model', baseUrl: 'https://gateway.example/v1',
    });
  });

  it('initializes Atlara memory with its dedicated key and preserves explicit overrides', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'atlara';
    process.env.ATLARA_API_KEY = 'atlara-test-key';
    const options = { scope: 'memory' as const, projectRoot: TEST_PROJECT, homeDir: TEST_HOME };
    expect(initLLM(options)).toEqual({
      provider: 'atlara', apiKey: 'atlara-test-key',
      model: 'DeepSeek-V4.1-Flash', baseUrl: 'https://api.atlara.ai/v1',
    });
    process.env.MEMORIX_LLM_MODEL = 'custom-model';
    process.env.MEMORIX_LLM_BASE_URL = 'https://gateway.example/v1';
    expect(initLLM(options)).toMatchObject({
      model: 'custom-model', baseUrl: 'https://gateway.example/v1',
    });
  });

  it('leaves Morse memory disabled when only unrelated keys are available', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'morse';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    expect(initLLM({ scope: 'memory', projectRoot: TEST_PROJECT, homeDir: TEST_HOME })).toBeNull();
  });

  it('leaves Atlara memory disabled when only unrelated keys are available', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'atlara';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    expect(initLLM({ scope: 'memory', projectRoot: TEST_PROJECT, homeDir: TEST_HOME })).toBeNull();
  });

  it('initializes Hopscotch memory with its dedicated key and preserves explicit overrides', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'hopscotch';
    process.env.HOPSCOTCH_API_KEY = 'hopscotch-test-key';
    const options = { scope: 'memory' as const, projectRoot: TEST_PROJECT, homeDir: TEST_HOME };
    expect(initLLM(options)).toEqual({
      provider: 'hopscotch', apiKey: 'hopscotch-test-key',
      model: 'z-ai/glm-5.3', baseUrl: 'https://api.hopscotchlabs.ai/v1',
    });
    process.env.MEMORIX_LLM_MODEL = 'custom-model';
    process.env.MEMORIX_LLM_BASE_URL = 'https://gateway.example/v1';
    expect(initLLM(options)).toMatchObject({
      model: 'custom-model', baseUrl: 'https://gateway.example/v1',
    });
  });

  it('initializes TrustedRouter memory with its dedicated key and preserves explicit overrides', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'trustedrouter';
    process.env.TRUSTEDROUTER_API_KEY = 'trustedrouter-test-key';
    const options = { scope: 'memory' as const, projectRoot: TEST_PROJECT, homeDir: TEST_HOME };
    expect(initLLM(options)).toEqual({
      provider: 'trustedrouter', apiKey: 'trustedrouter-test-key',
      model: 'deepseek/deepseek-v4-flash', baseUrl: 'https://api.trustedrouter.com/v1',
    });
    process.env.MEMORIX_LLM_MODEL = 'custom-model';
    process.env.MEMORIX_LLM_BASE_URL = 'https://gateway.example/v1';
    expect(initLLM(options)).toMatchObject({
      model: 'custom-model', baseUrl: 'https://gateway.example/v1',
    });
  });

  it('leaves Hopscotch memory disabled when only unrelated keys are available', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'hopscotch';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    expect(initLLM({ scope: 'memory', projectRoot: TEST_PROJECT, homeDir: TEST_HOME })).toBeNull();
  });

  it('leaves TrustedRouter memory disabled when only unrelated keys are available', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'trustedrouter';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    expect(initLLM({ scope: 'memory', projectRoot: TEST_PROJECT, homeDir: TEST_HOME })).toBeNull();
  });

  it('initializes Anubis Router memory with its dedicated key and preserves explicit overrides', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'anubisrouter';
    process.env.ANUBIS_ROUTER_API_KEY = 'anubis-test-key';
    const options = { scope: 'memory' as const, projectRoot: TEST_PROJECT, homeDir: TEST_HOME };
    expect(initLLM(options)).toEqual({
      provider: 'anubisrouter', apiKey: 'anubis-test-key',
      model: 'deepseek/deepseek-v4.1-flash', baseUrl: 'https://api.anubisrouter.com/v1',
    });
    process.env.MEMORIX_LLM_MODEL = 'custom-model';
    process.env.MEMORIX_LLM_BASE_URL = 'https://gateway.example/v1';
    expect(initLLM(options)).toMatchObject({
      model: 'custom-model', baseUrl: 'https://gateway.example/v1',
    });
  });

  it('leaves Anubis Router memory disabled when only unrelated keys are available', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'anubisrouter';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    expect(initLLM({ scope: 'memory', projectRoot: TEST_PROJECT, homeDir: TEST_HOME })).toBeNull();
  });

  it('initializes MartLLM memory with its dedicated key and preserves explicit overrides', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'martllm';
    process.env.MARTLLM_API_KEY = 'martllm-test-key';
    const options = { scope: 'memory' as const, projectRoot: TEST_PROJECT, homeDir: TEST_HOME };
    expect(initLLM(options)).toEqual({
      provider: 'martllm', apiKey: 'martllm-test-key',
      model: 'deepseek/deepseek-v4-flash', baseUrl: 'https://api.martllm.com/v1',
    });
    process.env.MEMORIX_LLM_MODEL = 'custom-model';
    process.env.MEMORIX_LLM_BASE_URL = 'https://gateway.example/v1';
    expect(initLLM(options)).toMatchObject({
      model: 'custom-model', baseUrl: 'https://gateway.example/v1',
    });
  });

  it('initializes AI API memory with its dedicated key and preserves explicit overrides', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'aiapi-network';
    process.env.AIAPI_NETWORK_API_KEY = 'aiapi-test-key';
    const options = { scope: 'memory' as const, projectRoot: TEST_PROJECT, homeDir: TEST_HOME };
    expect(initLLM(options)).toEqual({
      provider: 'aiapi-network', apiKey: 'aiapi-test-key',
      model: 'deepseek-v4.1-flash', baseUrl: 'https://api.aiapi.network/v1',
    });
    process.env.MEMORIX_LLM_MODEL = 'custom-model';
    process.env.MEMORIX_LLM_BASE_URL = 'https://gateway.example/v1';
    expect(initLLM(options)).toMatchObject({
      model: 'custom-model', baseUrl: 'https://gateway.example/v1',
    });
  });

  it('leaves MartLLM memory disabled when only unrelated keys are available', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'martllm';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    expect(initLLM({ scope: 'memory', projectRoot: TEST_PROJECT, homeDir: TEST_HOME })).toBeNull();
  });

  it('only sends Xindu memory requests after the preset and a key are configured', async () => {
    const options = { projectRoot: TEST_PROJECT, homeDir: TEST_HOME };
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({ choices: [{ message: { content: 'ok' } }] }),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      process.env.XINDU_API_KEY = 'xindu-test-key';
      expect(initLLM(options)).toBeNull();
      process.env.XINDU_API_KEY = '   ';
      process.env.MEMORIX_LLM_PROVIDER = ' Xindu ';
      process.env.OPENAI_API_KEY = 'other-key';
      process.env.ANTHROPIC_API_KEY = 'other-key';
      process.env.OPENROUTER_API_KEY = 'other-key';
      expect(initLLM(options)).toBeNull();
      delete process.env.XINDU_API_KEY;
      expect(initLLM(options)).toBeNull();
      await expect(callLLM('system', 'user')).rejects.toThrow('LLM not configured');
      expect(fetchMock).not.toHaveBeenCalled();

      process.env.XINDU_API_KEY = 'xindu-test-key';
      expect(initLLM(options)).toEqual({
        provider: 'xindu', apiKey: 'xindu-test-key',
        model: 'gpt-6.3-astra', baseUrl: 'https://xindu.xyz/v1',
      });
      await expect(callLLM('system', 'user')).resolves.toMatchObject({ content: 'ok' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, request] = fetchMock.mock.calls[0];
      expect(url).toBe('https://xindu.xyz/v1/chat/completions');
      expect(request.headers.Authorization).toBe('Bearer xindu-test-key');
      expect(JSON.parse(request.body).model).toBe('gpt-6.3-astra');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['openai', 'xindu', 'https://xindu.xyz/v1', 'gpt-6.3-astra'],
    ['xindu', 'openai', 'https://api.openai.com/v1', 'gpt-5.6-luna'],
  ])('does not send an independent %s memory endpoint the %s agent key', (memory, agent, baseUrl, model) => {
    const options = { projectRoot: TEST_PROJECT, homeDir: TEST_HOME };
    process.env.MEMORIX_LLM_PROVIDER = memory;
    process.env.MEMORIX_LLM_BASE_URL = 'https://memory.example/v1';
    process.env.MEMORIX_LLM_MODEL = 'memory-only-model';
    process.env.MEMORIX_LLM_API_KEY = 'memory-only-key';
    process.env.MEMORIX_AGENT_PROVIDER = agent;
    process.env.MEMORIX_AGENT_API_KEY = '   ';
    expect(initLLM({ ...options, scope: 'agent' })).toBeNull();

    process.env.MEMORIX_AGENT_API_KEY = ' agent-only-key ';
    expect(initLLM({ ...options, scope: 'agent' })).toEqual({
      provider: agent, apiKey: 'agent-only-key', model, baseUrl,
    });
    expect(initLLM(options)).toEqual({
      provider: memory, apiKey: 'memory-only-key',
      model: 'memory-only-model', baseUrl: 'https://memory.example/v1',
    });
  });

  it('ignores a blank OpenAI key when inferring the provider shared by both lanes', () => {
    process.env.OPENAI_API_KEY = '   ';
    process.env.ANTHROPIC_API_KEY = 'anthropic-key';
    process.env.MEMORIX_AGENT_PROVIDER = 'anthropic';
    for (const scope of ['memory', 'agent'] as const) {
      expect(initLLM({ scope, projectRoot: TEST_PROJECT, homeDir: TEST_HOME })).toMatchObject({
        provider: 'anthropic', apiKey: 'anthropic-key', baseUrl: 'https://api.anthropic.com/v1',
      });
    }
  });

  it('keeps the dedicated Xindu key on its own endpoint and accepts an explicit proxy key', () => {
    const options = { projectRoot: TEST_PROJECT, homeDir: TEST_HOME };
    process.env.MEMORIX_LLM_PROVIDER = 'xindu';
    process.env.XINDU_API_KEY = 'xindu-only-key';
    process.env.MEMORIX_LLM_BASE_URL = 'https://xindu.xyz/v1/';
    expect(initLLM(options)?.apiKey).toBe('xindu-only-key');

    process.env.MEMORIX_LLM_BASE_URL = 'https://proxy.example/v1';
    process.env.MEMORIX_LLM_API_KEY = '  ';
    expect(initLLM(options)).toBeNull();
    expect(initLLM({ ...options, scope: 'agent' })).toBeNull();
    process.env.MEMORIX_LLM_API_KEY = 'proxy-key';
    expect(initLLM(options)).toEqual({
      provider: 'xindu', apiKey: 'proxy-key', model: 'gpt-6.3-astra', baseUrl: 'https://proxy.example/v1',
    });
  });

  it('inherits the same gateway and credentials when only the agent model changes', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'xindu';
    process.env.MEMORIX_LLM_BASE_URL = 'https://memory.example/v1';
    process.env.MEMORIX_LLM_API_KEY = 'memory-key';
    process.env.MEMORIX_AGENT_MODEL = 'gemini-4-argon';
    expect(initLLM({ scope: 'agent', projectRoot: TEST_PROJECT, homeDir: TEST_HOME })).toEqual({
      provider: 'xindu', apiKey: 'memory-key', model: 'gemini-4-argon', baseUrl: 'https://memory.example/v1',
    });
  });

  it('leaves AI API memory disabled when only unrelated keys are available', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'aiapi-network';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    expect(initLLM({ scope: 'memory', projectRoot: TEST_PROJECT, homeDir: TEST_HOME })).toBeNull();
  });

  it('initializes LiteLLM memory without a key for a proxy that has none', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'litellm';
    process.env.MEMORIX_LLM_MODEL = 'gpt-4.1-mini';
    const options = { scope: 'memory' as const, projectRoot: TEST_PROJECT, homeDir: TEST_HOME };
    expect(initLLM(options)).toEqual({
      provider: 'litellm', apiKey: '', model: 'gpt-4.1-mini', baseUrl: 'http://localhost:4000/v1',
    });
    process.env.LITELLM_API_KEY = 'sk-litellm-test';
    process.env.MEMORIX_LLM_BASE_URL = 'https://litellm.internal.example/v1';
    expect(initLLM(options)).toMatchObject({
      apiKey: 'sk-litellm-test', baseUrl: 'https://litellm.internal.example/v1',
    });
  });

  it('leaves LiteLLM memory disabled until a model alias is set', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    process.env.MEMORIX_LLM_PROVIDER = 'litellm';
    process.env.LITELLM_API_KEY = 'sk-litellm-test';
    expect(initLLM({ scope: 'memory', projectRoot: TEST_PROJECT, homeDir: TEST_HOME })).toBeNull();
    expect(warn.mock.calls.flat().join(' ')).toContain('[memory.llm] model');
    warn.mockRestore();
  });

  it('does not send other providers\' keys to a LiteLLM proxy', () => {
    process.env.MEMORIX_LLM_PROVIDER = 'litellm';
    process.env.MEMORIX_LLM_MODEL = 'gpt-4.1-mini';
    process.env.OPENAI_API_KEY = 'openai-test-key';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    process.env.OPENROUTER_API_KEY = 'router-test-key';
    expect(initLLM({ scope: 'memory', projectRoot: TEST_PROJECT, homeDir: TEST_HOME })?.apiKey).toBe('');
  });

  it('normalizes mixed-case and whitespace provider names before looking up defaults', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const options = { scope: 'memory' as const, projectRoot: TEST_PROJECT, homeDir: TEST_HOME };

    // Mixed-case LiteLLM without a model must stay disabled rather than falling back to OpenAI defaults.
    process.env.MEMORIX_LLM_PROVIDER = ' LiteLLM ';
    expect(initLLM(options)).toBeNull();
    expect(warn.mock.calls.flat().join(' ')).toContain('[memory.llm] model');

    process.env.MEMORIX_LLM_MODEL = 'proxy-claude';
    expect(initLLM(options)).toEqual({
      provider: 'litellm',
      apiKey: '',
      model: 'proxy-claude',
      baseUrl: 'http://localhost:4000/v1',
    });

    delete process.env.MEMORIX_LLM_MODEL;
    process.env.MEMORIX_LLM_PROVIDER = ' Anthropic ';
    process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
    expect(initLLM(options)).toEqual({
      provider: 'anthropic',
      apiKey: 'anthropic-test-key',
      model: 'claude-3-5-haiku-latest',
      baseUrl: 'https://api.anthropic.com/v1',
    });

    delete process.env.MEMORIX_LLM_PROVIDER;
    delete process.env.ANTHROPIC_API_KEY;
    process.env.MEMORIX_AGENT_PROVIDER = ' LiteLLM ';
    process.env.MEMORIX_AGENT_MODEL = 'agent-proxy-alias';
    expect(initLLM({ scope: 'agent', projectRoot: TEST_PROJECT, homeDir: TEST_HOME })).toEqual({
      provider: 'litellm',
      apiKey: '',
      model: 'agent-proxy-alias',
      baseUrl: 'http://localhost:4000/v1',
    });

    delete process.env.MEMORIX_AGENT_PROVIDER;
    delete process.env.MEMORIX_AGENT_MODEL;
    process.env.MEMORIX_LLM_PROVIDER = '   ';
    process.env.ANTHROPIC_API_KEY = 'anthropic-auto-key';
    expect(initLLM(options)).toEqual({
      provider: 'anthropic',
      apiKey: 'anthropic-auto-key',
      model: 'claude-3-5-haiku-latest',
      baseUrl: 'https://api.anthropic.com/v1',
    });

    warn.mockRestore();
  });

  it('uses agent-specific LLM env vars for TUI agent scope', () => {
    process.env.MEMORIX_LLM_API_KEY = 'sk-memory';
    process.env.MEMORIX_LLM_MODEL = 'memory-model';
    process.env.MEMORIX_AGENT_LLM_API_KEY = 'sk-agent';
    process.env.MEMORIX_AGENT_LLM_PROVIDER = 'openrouter';
    process.env.MEMORIX_AGENT_LLM_MODEL = 'agent-model';
    process.env.MEMORIX_AGENT_LLM_BASE_URL = 'https://agent.example.com/v1';

    const config = initLLM({ scope: 'agent' });

    expect(config).toEqual({
      provider: 'openrouter',
      apiKey: 'sk-agent',
      model: 'agent-model',
      baseUrl: 'https://agent.example.com/v1',
    });
  });

  it('uses short MEMORIX_AGENT_* env aliases for TUI agent scope', () => {
    process.env.MEMORIX_LLM_API_KEY = 'sk-memory';
    process.env.MEMORIX_LLM_MODEL = 'memory-model';
    process.env.MEMORIX_AGENT_API_KEY = 'sk-agent-short';
    process.env.MEMORIX_AGENT_PROVIDER = 'openrouter';
    process.env.MEMORIX_AGENT_MODEL = 'agent-short-model';
    process.env.MEMORIX_AGENT_BASE_URL = 'https://agent-short.example.com/v1';

    const config = initLLM({ scope: 'agent' });

    expect(config).toEqual({
      provider: 'openrouter',
      apiKey: 'sk-agent-short',
      model: 'agent-short-model',
      baseUrl: 'https://agent-short.example.com/v1',
    });
  });

  it('prefers short MEMORIX_AGENT_* aliases over legacy MEMORIX_AGENT_LLM_* aliases', () => {
    process.env.MEMORIX_AGENT_API_KEY = 'sk-agent-short';
    process.env.MEMORIX_AGENT_LLM_API_KEY = 'sk-agent-legacy';
    process.env.MEMORIX_AGENT_PROVIDER = 'openrouter';
    process.env.MEMORIX_AGENT_LLM_PROVIDER = 'openai';
    process.env.MEMORIX_AGENT_MODEL = 'agent-short-model';
    process.env.MEMORIX_AGENT_LLM_MODEL = 'agent-legacy-model';
    process.env.MEMORIX_AGENT_BASE_URL = 'https://agent-short.example.com/v1';
    process.env.MEMORIX_AGENT_LLM_BASE_URL = 'https://agent-legacy.example.com/v1';

    const config = initLLM({ scope: 'agent' });

    expect(config).toEqual({
      provider: 'openrouter',
      apiKey: 'sk-agent-short',
      model: 'agent-short-model',
      baseUrl: 'https://agent-short.example.com/v1',
    });
  });

  it('keeps memory LLM scope on existing MEMORIX_LLM_* config', () => {
    process.env.MEMORIX_LLM_API_KEY = 'sk-memory';
    process.env.MEMORIX_LLM_PROVIDER = 'openai';
    process.env.MEMORIX_LLM_MODEL = 'memory-model';

    const config = initLLM({ scope: 'memory' });

    expect(config?.apiKey).toBe('sk-memory');
    expect(config?.model).toBe('memory-model');
  });

  it('falls back to memory LLM config for agent scope when no agent config exists', () => {
    process.env.MEMORIX_LLM_API_KEY = 'sk-memory';
    process.env.MEMORIX_LLM_MODEL = 'memory-model';

    const config = initLLM({ scope: 'agent' });

    expect(config?.apiKey).toBe('sk-memory');
    expect(config?.model).toBe('memory-model');
  });
});

describe('parseLLMTimeoutMs', () => {
  it('returns default when env var is undefined', () => {
    expect(parseLLMTimeoutMs(undefined)).toBe(30_000);
  });

  it('returns default when env var is empty string', () => {
    expect(parseLLMTimeoutMs('')).toBe(30_000);
  });

  it('returns default for non-numeric string', () => {
    expect(parseLLMTimeoutMs('abc')).toBe(30_000);
  });

  it('returns default for float string', () => {
    expect(parseLLMTimeoutMs('1500.5')).toBe(30_000);
  });

  it('returns default for NaN-producing input', () => {
    expect(parseLLMTimeoutMs('NaN')).toBe(30_000);
  });

  it('parses valid integer correctly', () => {
    expect(parseLLMTimeoutMs('60000')).toBe(60_000);
  });

  it('clamps to minimum (1000ms) when value is too small', () => {
    expect(parseLLMTimeoutMs('0')).toBe(1_000);
    expect(parseLLMTimeoutMs('500')).toBe(1_000);
    expect(parseLLMTimeoutMs('-5000')).toBe(1_000);
  });

  it('clamps to maximum (300000ms) when value is too large', () => {
    expect(parseLLMTimeoutMs('999999')).toBe(300_000);
    expect(parseLLMTimeoutMs('300001')).toBe(300_000);
  });

  it('accepts boundary values exactly', () => {
    expect(parseLLMTimeoutMs('1000')).toBe(1_000);
    expect(parseLLMTimeoutMs('300000')).toBe(300_000);
  });
});

describe('normalizeOpenAICompatibleBaseUrl', () => {
  it('adds /v1 only to a bare API host', () => {
    expect(normalizeOpenAICompatibleBaseUrl('http://localhost:11434')).toBe('http://localhost:11434/v1');
  });

  it('preserves explicit v1 through v4 API paths', () => {
    expect(normalizeOpenAICompatibleBaseUrl('https://api.example.com/v1')).toBe('https://api.example.com/v1');
    expect(normalizeOpenAICompatibleBaseUrl('https://api.example.com/v2/')).toBe('https://api.example.com/v2');
    expect(normalizeOpenAICompatibleBaseUrl('https://ark.cn-beijing.volces.com/api/v3')).toBe('https://ark.cn-beijing.volces.com/api/v3');
    expect(normalizeOpenAICompatibleBaseUrl('https://api.example.com/v4')).toBe('https://api.example.com/v4');
  });

  it('preserves provider version variants such as v1beta', () => {
    expect(normalizeOpenAICompatibleBaseUrl('https://generativelanguage.googleapis.com/v1beta')).toBe('https://generativelanguage.googleapis.com/v1beta');
  });
});

describe('callLLMWithTools', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    setLLMConfig({
      provider: 'openai',
      apiKey: 'test-key',
      model: 'gpt-4.1-nano',
      baseUrl: 'https://api.openai.com/v1',
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    setLLMConfig(null);
    vi.restoreAllMocks();
  });

  it('aborts while reading a non-streaming response body', async () => {
    const ac = new AbortController();
    const encoder = new TextEncoder();
    const cancel = vi.fn(async () => undefined);
    const releaseLock = vi.fn();
    let readCount = 0;
    const reader: Pick<ReadableStreamDefaultReader<Uint8Array>, 'read' | 'cancel' | 'releaseLock'> = {
      read: vi.fn(async () => {
        if (readCount++ === 0) {
          return {
            value: encoder.encode('{"choices":[{"message":{"content":"partial'),
            done: false,
          };
        }

        return await new Promise<ReadableStreamReadResult<Uint8Array>>((_, reject) => {
          setTimeout(() => {
            ac.abort(new DOMException('User cancelled', 'AbortError'));
          }, 0);
          ac.signal.addEventListener('abort', () => reject(ac.signal.reason), { once: true });
        });
      }),
      cancel,
      releaseLock,
    };

    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      body: {
        getReader: () => reader as ReadableStreamDefaultReader<Uint8Array>,
      },
    } as unknown as Response)) as typeof fetch;

    await expect(callLLMWithTools([
      { role: 'user', content: 'Hello?' },
    ], [], ac.signal)).rejects.toThrow(/abort|cancel/i);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(releaseLock).toHaveBeenCalledTimes(1);
  });

  it('routes Atlas memory calls through chat completions without retrying failures', async () => {
    setLLMConfig({ provider: 'atlascloud', apiKey: 'atlas-test-key',
      model: 'deepseek-ai/deepseek-v3.2', baseUrl: 'https://api.atlascloud.ai/v1' });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: 'memory summary' } }],
    }), { headers: { 'Content-Type': 'application/json' } }));
    globalThis.fetch = fetchMock;
    expect((await callLLM('Summarize.', 'A project fact.')).content).toBe('memory summary');
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.atlascloud.ai/v1/chat/completions');
    expect(options.headers.Authorization).toBe('Bearer atlas-test-key');
    expect(JSON.parse(options.body).model).toBe('deepseek-ai/deepseek-v3.2');
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(new Response('unavailable', { status: 503 }));
    await expect(callLLM('Summarize.', 'A project fact.')).rejects.toThrow('503');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('routes Requesty memory calls through chat completions', async () => {
    setLLMConfig({ provider: 'requesty', apiKey: 'requesty-test-key',
      model: 'openai/gpt-4o-mini', baseUrl: 'https://router.requesty.ai/v1' });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: 'memory summary' } }],
    }), { headers: { 'Content-Type': 'application/json' } }));
    globalThis.fetch = fetchMock;
    expect((await callLLM('Summarize.', 'A project fact.')).content).toBe('memory summary');
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://router.requesty.ai/v1/chat/completions');
    expect(options.headers.Authorization).toBe('Bearer requesty-test-key');
    expect(JSON.parse(options.body).model).toBe('openai/gpt-4o-mini');
  });

  it('routes API Route memory calls with the selected model and surfaces endpoint failures', async () => {
    setLLMConfig({ provider: 'apiroute', apiKey: 'api-route-test-key',
      model: 'deepseek-v4.1-flash', baseUrl: 'https://global.api-route.com/v1' });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: 'memory summary' } }],
    }), { headers: { 'Content-Type': 'application/json' } }));
    globalThis.fetch = fetchMock;
    expect((await callLLM('Summarize.', 'A project fact.')).content).toBe('memory summary');
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://global.api-route.com/v1/chat/completions');
    expect(options.headers.Authorization).toBe('Bearer api-route-test-key');
    expect(JSON.parse(options.body).model).toBe('deepseek-v4.1-flash');
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(new Response('unavailable', { status: 503 }));
    await expect(callLLM('Summarize.', 'A project fact.')).rejects.toThrow('503');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('routes Cheaper Inference memory calls with the selected model and surfaces endpoint failures', async () => {
    setLLMConfig({ provider: 'cheaperinference', apiKey: 'cheaper-inference-test-key',
      model: 'gpt-5.4-mini', baseUrl: 'https://api.cheaperinference.com/v1' });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: 'memory summary' } }],
    }), { headers: { 'Content-Type': 'application/json' } }));
    globalThis.fetch = fetchMock;
    expect((await callLLM('Summarize.', 'A project fact.')).content).toBe('memory summary');
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.cheaperinference.com/v1/chat/completions');
    expect(options.headers.Authorization).toBe('Bearer cheaper-inference-test-key');
    expect(JSON.parse(options.body).model).toBe('gpt-5.4-mini');
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(new Response('unavailable', { status: 503 }));
    await expect(callLLM('Summarize.', 'A project fact.')).rejects.toThrow('503');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('routes Runcrate memory calls with the selected model and surfaces endpoint failures', async () => {
    setLLMConfig({ provider: 'runcrate', apiKey: 'runcrate-test-key',
      model: 'deepseek-ai/DeepSeek-V4.1-Flash', baseUrl: 'https://api.runcrate.ai/v1' });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: 'memory summary' } }],
    }), { headers: { 'Content-Type': 'application/json' } }));
    globalThis.fetch = fetchMock;
    expect((await callLLM('Summarize.', 'A project fact.')).content).toBe('memory summary');
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.runcrate.ai/v1/chat/completions');
    expect(options.headers.Authorization).toBe('Bearer runcrate-test-key');
    expect(JSON.parse(options.body).model).toBe('deepseek-ai/DeepSeek-V4.1-Flash');
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(new Response('unavailable', { status: 503 }));
    await expect(callLLM('Summarize.', 'A project fact.')).rejects.toThrow('503');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('routes Morse memory calls with the selected model and surfaces endpoint failures', async () => {
    setLLMConfig({ provider: 'morse', apiKey: 'morse-test-key',
      model: 'z-ai/glm-5.3-flash', baseUrl: 'https://inference.trymorse.ai/v1' });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: 'memory summary' } }],
    }), { headers: { 'Content-Type': 'application/json' } }));
    globalThis.fetch = fetchMock;
    expect((await callLLM('Summarize.', 'A project fact.')).content).toBe('memory summary');
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://inference.trymorse.ai/v1/chat/completions');
    expect(options.headers.Authorization).toBe('Bearer morse-test-key');
    expect(JSON.parse(options.body).model).toBe('z-ai/glm-5.3-flash');
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(new Response('unavailable', { status: 503 }));
    await expect(callLLM('Summarize.', 'A project fact.')).rejects.toThrow('503');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('routes Atlara memory calls with the selected model and surfaces endpoint failures', async () => {
    setLLMConfig({ provider: 'atlara', apiKey: 'atlara-test-key',
      model: 'DeepSeek-V4.1-Flash', baseUrl: 'https://api.atlara.ai/v1' });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: 'memory summary' } }],
    }), { headers: { 'Content-Type': 'application/json' } }));
    globalThis.fetch = fetchMock;
    expect((await callLLM('Summarize.', 'A project fact.')).content).toBe('memory summary');
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.atlara.ai/v1/chat/completions');
    expect(options.headers.Authorization).toBe('Bearer atlara-test-key');
    expect(JSON.parse(options.body).model).toBe('DeepSeek-V4.1-Flash');
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(new Response('unavailable', { status: 503 }));
    await expect(callLLM('Summarize.', 'A project fact.')).rejects.toThrow('503');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('routes Hopscotch memory calls with the selected model and surfaces endpoint failures', async () => {
    setLLMConfig({ provider: 'hopscotch', apiKey: 'hopscotch-test-key',
      model: 'z-ai/glm-5.3', baseUrl: 'https://api.hopscotchlabs.ai/v1' });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: 'memory summary' } }],
    }), { headers: { 'Content-Type': 'application/json' } }));
    globalThis.fetch = fetchMock;
    expect((await callLLM('Summarize.', 'A project fact.')).content).toBe('memory summary');
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.hopscotchlabs.ai/v1/chat/completions');
    expect(options.headers.Authorization).toBe('Bearer hopscotch-test-key');
    expect(options.headers).not.toHaveProperty('X-Title');
    expect(JSON.parse(options.body).model).toBe('z-ai/glm-5.3');
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(new Response('unavailable', { status: 503 }));
    await expect(callLLM('Summarize.', 'A project fact.')).rejects.toThrow('503');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('routes TrustedRouter memory calls with the selected model and surfaces endpoint failures', async () => {
    setLLMConfig({ provider: 'trustedrouter', apiKey: 'trustedrouter-test-key',
      model: 'deepseek/deepseek-v4-flash', baseUrl: 'https://api.trustedrouter.com/v1' });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: 'memory summary' } }],
    }), { headers: { 'Content-Type': 'application/json' } }));
    globalThis.fetch = fetchMock;
    expect((await callLLM('Summarize.', 'A project fact.')).content).toBe('memory summary');
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.trustedrouter.com/v1/chat/completions');
    expect(options.headers.Authorization).toBe('Bearer trustedrouter-test-key');
    expect(options.headers['X-Title']).toBe('Memorix');
    expect(JSON.parse(options.body).model).toBe('deepseek/deepseek-v4-flash');
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(new Response('unavailable', { status: 503 }));
    await expect(callLLM('Summarize.', 'A project fact.')).rejects.toThrow('503');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('routes Anubis Router memory calls with the selected model and surfaces endpoint failures', async () => {
    setLLMConfig({ provider: 'anubisrouter', apiKey: 'anubis-test-key',
      model: 'deepseek/deepseek-v4.1-flash', baseUrl: 'https://api.anubisrouter.com/v1' });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: 'memory summary' } }],
    }), { headers: { 'Content-Type': 'application/json' } }));
    globalThis.fetch = fetchMock;
    expect((await callLLM('Summarize.', 'A project fact.')).content).toBe('memory summary');
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.anubisrouter.com/v1/chat/completions');
    expect(options.headers.Authorization).toBe('Bearer anubis-test-key');
    expect(JSON.parse(options.body).model).toBe('deepseek/deepseek-v4.1-flash');
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(new Response('unavailable', { status: 503 }));
    await expect(callLLM('Summarize.', 'A project fact.')).rejects.toThrow('503');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('routes MartLLM memory calls with the selected model and surfaces endpoint failures', async () => {
    setLLMConfig({ provider: 'martllm', apiKey: 'martllm-test-key',
      model: 'deepseek/deepseek-v4-flash', baseUrl: 'https://api.martllm.com/v1' });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: 'memory summary' } }],
    }), { headers: { 'Content-Type': 'application/json' } }));
    globalThis.fetch = fetchMock;
    expect((await callLLM('Summarize.', 'A project fact.')).content).toBe('memory summary');
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.martllm.com/v1/chat/completions');
    expect(options.headers.Authorization).toBe('Bearer martllm-test-key');
    expect(options.headers['X-Title']).toBeUndefined();
    expect(JSON.parse(options.body).model).toBe('deepseek/deepseek-v4-flash');
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(new Response('unavailable', { status: 503 }));
    await expect(callLLM('Summarize.', 'A project fact.')).rejects.toThrow('503');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('routes AI API memory calls with the selected model and surfaces endpoint failures', async () => {
    setLLMConfig({ provider: 'aiapi-network', apiKey: 'aiapi-test-key',
      model: 'deepseek-v4.1-flash', baseUrl: 'https://api.aiapi.network/v1' });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: 'memory summary' } }],
    }), { headers: { 'Content-Type': 'application/json' } }));
    globalThis.fetch = fetchMock;
    expect((await callLLM('Summarize.', 'A project fact.')).content).toBe('memory summary');
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.aiapi.network/v1/chat/completions');
    expect(options.headers.Authorization).toBe('Bearer aiapi-test-key');
    expect(options.headers['X-Title']).toBeUndefined();
    expect(JSON.parse(options.body).model).toBe('deepseek-v4.1-flash');
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(new Response('unavailable', { status: 503 }));
    await expect(callLLM('Summarize.', 'A project fact.')).rejects.toThrow('503');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects oversized non-streaming responses before parsing the full body', async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({
        'Content-Type': 'application/json',
        'content-length': String(3 * 1024 * 1024),
      }),
      body: null,
    } as unknown as Response)) as typeof fetch;

    await expect(callLLMWithTools([
      { role: 'user', content: 'Hello?' },
    ], [])).rejects.toThrow(/too large/i);
  });

  it('uses a provider-supplied /api/v3 root without appending /v1', async () => {
    setLLMConfig({
      provider: 'openai',
      apiKey: 'test-key',
      model: 'deepseek-v4-flash-ga-260731',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    });
    let requestedUrl = '';
    globalThis.fetch = vi.fn(async (input) => {
      requestedUrl = String(input);
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    await callLLMWithTools([{ role: 'user', content: 'Hello?' }], []);

    expect(requestedUrl).toBe('https://ark.cn-beijing.volces.com/api/v3/chat/completions');
  });
});

describe('OpenAI-compatible ordinary and streaming calls', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    setLLMConfig(null);
    vi.restoreAllMocks();
  });

  async function collectStream(chunks: Uint8Array[]) {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    globalThis.fetch = vi.fn(async () => new Response(body, {
      headers: { 'Content-Type': 'text/event-stream' },
    }));
    const events = [];
    for await (const event of callLLMWithToolsStream([{ role: 'user', content: 'hi' }], [])) {
      events.push(event);
    }
    return events;
  }

  it('keeps split UTF-8 and the final tool argument fragment without a trailing newline', async () => {
    setLLMConfig({ provider: 'openai', apiKey: 'test', model: 'gpt-6.3-astra', baseUrl: 'https://example.com/v1' });
    const first = { index: 0, id: 'call-1', function: { name: 'lookup', arguments: '{"q":"' } };
    const last = { index: 0, function: { arguments: '星"}' } };
    const data = [
      'data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [first] } }] }),
      'data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [last] }, finish_reason: 'tool_calls' }] }),
    ].join('\r\n\r\n');
    const bytes = new TextEncoder().encode(data);
    const split = bytes.indexOf(0xe6) + 1; // Inside the three-byte character.
    const events = await collectStream([bytes.slice(0, split), bytes.slice(split)]);
    const toolCall = { id: 'call-1', name: 'lookup', arguments: '{"q":"星"}' };
    expect(events).toEqual([
      { type: 'tool_call', toolCall },
      { type: 'done', response: { content: '', toolCalls: [toolCall], stopReason: 'tool_use' } },
    ]);
  });

  it('accepts compact data fields and stops at the first DONE marker', async () => {
    setLLMConfig({ provider: 'openai', apiKey: 'test', model: 'gpt-6.3-astra', baseUrl: 'https://example.com/v1' });
    const data = 'data:{"choices":[{"delta":{"content":"ok"}}]}\n\n'
      + 'data: {"choices":[{"finish_reason":"stop"}]}\n\n'
      + 'data: [DONE]\n\ndata: {"choices":[{"delta":{"content":"extra"}}]}\n\n';
    expect(await collectStream([new TextEncoder().encode(data)])).toEqual([
      { type: 'text', content: 'ok' },
      { type: 'done', response: { content: 'ok', toolCalls: [], stopReason: 'stop' } },
    ]);
  });

  it('uses the final unterminated Anthropic message delta for the stop reason', async () => {
    setLLMConfig({ provider: 'anthropic', apiKey: 'test', model: 'claude-opus-5-6', baseUrl: 'https://example.com/v1' });
    const data = 'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}';
    expect(await collectStream([new TextEncoder().encode(data)])).toEqual([
      { type: 'done', response: { content: '', toolCalls: [], stopReason: 'end_turn' } },
    ]);
  });

  it('uses a provider-supplied /api/v3 root for ordinary chat calls', async () => {
    setLLMConfig({
      provider: 'openai',
      apiKey: 'test-key',
      model: 'deepseek-v4-flash-ga-260731',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    });
    let requestedUrl = '';
    globalThis.fetch = vi.fn(async (input) => {
      requestedUrl = String(input);
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'ok' } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    await callLLM('system', 'user');

    expect(requestedUrl).toBe('https://ark.cn-beijing.volces.com/api/v3/chat/completions');
  });

  it('uses a provider-supplied /api/v3 root for streaming tool calls', async () => {
    setLLMConfig({
      provider: 'openai',
      apiKey: 'test-key',
      model: 'deepseek-v4-flash-ga-260731',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    });
    let requestedUrl = '';
    globalThis.fetch = vi.fn(async (input) => {
      requestedUrl = String(input);
      return new Response(
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n' +
        'data: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof fetch;

    const events = [];
    for await (const event of callLLMWithToolsStream([{ role: 'user', content: 'Hello?' }], [])) {
      events.push(event);
    }

    expect(requestedUrl).toBe('https://ark.cn-beijing.volces.com/api/v3/chat/completions');
    expect(events.some((event) => event.type === 'text' && event.content === 'ok')).toBe(true);
  });
});

describe('LiteLLM proxy calls', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    setLLMConfig(null);
    vi.restoreAllMocks();
  });

  function captureFetch(body: unknown) {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify(body), { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    return fetchMock;
  }

  it('omits the Authorization header for a proxy without a key', async () => {
    setLLMConfig({ provider: 'litellm', apiKey: '', model: 'gpt-4.1-mini', baseUrl: 'http://localhost:4000/v1' });
    const fetchMock = captureFetch({ choices: [{ message: { content: 'ok' } }] });
    await expect(callLLM('system', 'user')).resolves.toMatchObject({ content: 'ok' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://localhost:4000/v1/chat/completions');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(String(init.body))).toMatchObject({ model: 'gpt-4.1-mini' });
    expect(JSON.parse(String(init.body))).not.toHaveProperty('drop_params');
  });

  it('sends the proxy key as a bearer when one is set', async () => {
    setLLMConfig({ provider: 'litellm', apiKey: 'sk-proxy', model: 'claude', baseUrl: 'http://localhost:4000/v1' });
    const fetchMock = captureFetch({ choices: [{ message: { content: 'ok', tool_calls: [] } }] });
    await callLLMWithTools([{ role: 'user', content: 'hi' }], []);
    expect(fetchMock.mock.calls[0][1].headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer sk-proxy',
    });
  });
});
