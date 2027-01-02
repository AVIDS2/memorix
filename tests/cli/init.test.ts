import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  getInitScopeDescription,
  getInitTargetDir,
  getInitConfigFilename,
  getInitProjectConfigFilename,
  resolveInitScope,
  shouldOfferDotenv,
} from '../../src/cli/commands/init-shared.js';

describe('init-shared', () => {
  it('defaults to global scope when nothing is specified', () => {
    expect(resolveInitScope({})).toBe('global');
  });

  it('prefers explicit global flag', () => {
    expect(resolveInitScope({ global: true })).toBe('global');
  });

  it('prefers explicit project flag', () => {
    expect(resolveInitScope({ project: true })).toBe('project');
  });

  it('uses selected interactive scope when flags are absent', () => {
    expect(resolveInitScope({}, 'project')).toBe('project');
  });

  it('rejects conflicting global and project flags', () => {
    expect(() => resolveInitScope({ global: true, project: true })).toThrow(
      'Choose either --global or --project, not both.',
    );
  });

  it('returns the correct target dir for global scope', () => {
    expect(getInitTargetDir('global', 'E:/repo', 'C:/Users/tester')).toBe(
      path.join('C:/Users/tester', '.memorix'),
    );
  });

  it('returns the current project dir for project scope', () => {
    expect(getInitTargetDir('project', 'E:/repo', 'C:/Users/tester')).toBe('E:/repo');
  });

  it('describes global scope clearly', () => {
    expect(getInitScopeDescription('global')).toContain('Global defaults');
  });

  it('describes project scope clearly', () => {
    expect(getInitScopeDescription('project')).toContain('Project-level overrides');
  });

  it('offers dotenv files in both supported scopes', () => {
    expect(shouldOfferDotenv('global')).toBe(true);
    expect(shouldOfferDotenv('project')).toBe(true);
  });

  it('uses TOML config filenames for new init flows', () => {
    expect(getInitConfigFilename()).toBe('config.toml');
    expect(getInitProjectConfigFilename()).toBe('memorix.toml');
  });
});

describe('init TOML templates', () => {
  it('uses the live direct OpenAI preset for new configurations', async () => {
    const { buildInitTomlConfig } = await import('../../src/cli/commands/init.js');
    const content = buildInitTomlConfig({
      scope: 'project', llmProvider: 'openai', embeddingProvider: 'off',
      gitAutoHook: false, sessionInject: 'minimal', date: '2026-12-27',
    });
    expect(content).toContain('model = "gpt-5.6-luna"');
  });

  it('offers an Atlas memory preset without embedding credentials in project config', async () => {
    const { buildInitTomlConfig } = await import('../../src/cli/commands/init.js');
    const content = buildInitTomlConfig({
      scope: 'project', llmProvider: 'atlascloud', embeddingProvider: 'off',
      gitAutoHook: false, sessionInject: 'minimal', date: '2026-09-17',
    });
    expect(content).toContain('provider = "atlascloud"');
    expect(content).toContain('model = "deepseek-ai/deepseek-v3.2"');
    expect(content).not.toContain('api_key');
  });

  it('keeps newly generated model choices aligned with every runtime preset', async () => {
    const { PROVIDER_REGISTRY } = await import('../../src/config/provider-registry.js');
    const { buildInitTomlConfig } = await import('../../src/cli/commands/init.js');
    for (const preset of Object.values(PROVIDER_REGISTRY)) {
      if (preset.id === 'custom' || preset.id === 'litellm') continue;
      const content = buildInitTomlConfig({
        scope: 'project', llmProvider: preset.id, embeddingProvider: 'off',
        gitAutoHook: false, sessionInject: 'minimal', date: '2026-12-30',
      });
      expect(content).toContain('model = "' + preset.defaultModel + '"');
      expect(content).not.toContain('api_key');
    }
  });

  it('offers a Requesty memory preset without credentials in project config', async () => {
    const { buildInitTomlConfig } = await import('../../src/cli/commands/init.js');
    const content = buildInitTomlConfig({
      scope: 'project', llmProvider: 'requesty', embeddingProvider: 'off',
      gitAutoHook: false, sessionInject: 'minimal', date: '2026-09-24',
    });
    expect(content).toContain('provider = "requesty"');
    expect(content).toContain('# model = "openai/gpt-4.1-nano"');
    expect(content).not.toContain('api_key');
  });

  it('generates API Route project setup with a catalog model and no credentials', async () => {
    const { buildInitTomlConfig } = await import('../../src/cli/commands/init.js');
    const content = buildInitTomlConfig({
      scope: 'project', llmProvider: 'apiroute', embeddingProvider: 'off',
      gitAutoHook: false, sessionInject: 'minimal', date: '2026-10-04',
    });
    expect(content).toContain('provider = "apiroute"');
    expect(content).toContain('model = "deepseek-v4.1-flash"');
    expect(content).not.toContain('api_key');
  });

  it('generates Cheaper Inference project setup with a catalog model and no credentials', async () => {
    const { buildInitTomlConfig } = await import('../../src/cli/commands/init.js');
    const content = buildInitTomlConfig({
      scope: 'project', llmProvider: 'cheaperinference', embeddingProvider: 'off',
      gitAutoHook: false, sessionInject: 'minimal', date: '2026-10-04',
    });
    expect(content).toContain('provider = "cheaperinference"');
    expect(content).toContain('model = "gpt-5.4-mini"');
    expect(content).not.toContain('api_key');
  });

  it('generates Runcrate project setup with a catalog model and no credentials', async () => {
    const { buildInitTomlConfig } = await import('../../src/cli/commands/init.js');
    const content = buildInitTomlConfig({
      scope: 'project', llmProvider: 'runcrate', embeddingProvider: 'off',
      gitAutoHook: false, sessionInject: 'minimal', date: '2026-10-04',
    });
    expect(content).toContain('provider = "runcrate"');
    expect(content).toContain('model = "deepseek-ai/DeepSeek-V4.1-Flash"');
    expect(content).not.toContain('api_key');
  });

  it('generates Morse project setup with a catalog model and no credentials', async () => {
    const { buildInitTomlConfig } = await import('../../src/cli/commands/init.js');
    const content = buildInitTomlConfig({
      scope: 'project', llmProvider: 'morse', embeddingProvider: 'off',
      gitAutoHook: false, sessionInject: 'minimal', date: '2026-10-04',
    });
    expect(content).toContain('provider = "morse"');
    expect(content).toContain('model = "z-ai/glm-5.3-flash"');
    expect(content).not.toContain('api_key');
  });

  it('generates Atlara project setup with a catalog model and no credentials', async () => {
    const { buildInitTomlConfig } = await import('../../src/cli/commands/init.js');
    const content = buildInitTomlConfig({
      scope: 'project', llmProvider: 'atlara', embeddingProvider: 'off',
      gitAutoHook: false, sessionInject: 'minimal', date: '2026-12-12',
    });
    expect(content).toContain('provider = "atlara"');
    expect(content).toContain('model = "DeepSeek-V4.1-Flash"');
    expect(content).not.toContain('api_key');
  });

  it('generates Hopscotch project setup with a pinned model and no credentials', async () => {
    const { buildInitTomlConfig } = await import('../../src/cli/commands/init.js');
    const content = buildInitTomlConfig({
      scope: 'project', llmProvider: 'hopscotch', embeddingProvider: 'off',
      gitAutoHook: false, sessionInject: 'minimal', date: '2026-12-17',
    });
    expect(content).toContain('provider = "hopscotch"');
    expect(content).toContain('model = "z-ai/glm-5.3"');
    expect(content).not.toContain('api_key');
  });

  it('generates TrustedRouter project setup with a catalog model and no credentials', async () => {
    const { buildInitTomlConfig } = await import('../../src/cli/commands/init.js');
    const content = buildInitTomlConfig({
      scope: 'project', llmProvider: 'trustedrouter', embeddingProvider: 'off',
      gitAutoHook: false, sessionInject: 'minimal', date: '2026-12-17',
    });
    expect(content).toContain('provider = "trustedrouter"');
    expect(content).toContain('model = "deepseek/deepseek-v4-flash"');
    expect(content).not.toContain('api_key');
  });

  it('generates Anubis Router project setup with a catalog model and no credentials', async () => {
    const { buildInitTomlConfig } = await import('../../src/cli/commands/init.js');
    const content = buildInitTomlConfig({
      scope: 'project', llmProvider: 'anubisrouter', embeddingProvider: 'off',
      gitAutoHook: false, sessionInject: 'minimal', date: '2026-12-26',
    });
    expect(content).toContain('provider = "anubisrouter"');
    expect(content).toContain('model = "deepseek/deepseek-v4.1-flash"');
    expect(content).not.toContain('api_key');
  });

  it('generates MartLLM project setup with a catalog model and no credentials', async () => {
    const { buildInitTomlConfig } = await import('../../src/cli/commands/init.js');
    const content = buildInitTomlConfig({
      scope: 'project', llmProvider: 'martllm', embeddingProvider: 'off',
      gitAutoHook: false, sessionInject: 'minimal', date: '2026-12-29',
    });
    expect(content).toContain('provider = "martllm"');
    expect(content).toContain('model = "deepseek/deepseek-v4-flash"');
    expect(content).not.toContain('api_key');
  });

  it('writes the Xindu memory preset without embedding a credential in project config', async () => {
    const { buildInitTomlConfig } = await import('../../src/cli/commands/init.js');
    const content = buildInitTomlConfig({
      scope: 'project', llmProvider: 'xindu', embeddingProvider: 'off',
      gitAutoHook: false, sessionInject: 'minimal', date: '2026-12-30',
    });
    expect(content).toContain('provider = "xindu"');
    expect(content).toContain('model = "gpt-6.3-astra"');
    expect(content).not.toContain('api_key');
  });

  it('generates AI API project setup with a catalog model and no credentials', async () => {
    const { buildInitTomlConfig } = await import('../../src/cli/commands/init.js');
    const content = buildInitTomlConfig({
      scope: 'project', llmProvider: 'aiapi-network', embeddingProvider: 'off',
      gitAutoHook: false, sessionInject: 'minimal', date: '2026-12-31',
    });
    expect(content).toContain('provider = "aiapi-network"');
    expect(content).toContain('model = "deepseek-v4.1-flash"');
    expect(content).not.toContain('api_key');
  });

  it('writes the LiteLLM proxy and discovered aliases for memory and embeddings, without credentials', async () => {
    const { buildInitTomlConfig } = await import('../../src/cli/commands/init.js');
    const content = buildInitTomlConfig({
      scope: 'project', llmProvider: 'litellm', embeddingProvider: 'litellm',
      gitAutoHook: false, sessionInject: 'minimal', date: '2026-12-02',
      liteLLM: { baseUrl: 'https://litellm.internal.example/v1', chatModel: 'gpt-4.1-mini', embeddingModel: 'emb-small' },
    });
    const memory = content.slice(content.indexOf('[memory.llm]'), content.indexOf('[embedding]'));
    const embedding = content.slice(content.indexOf('[embedding]'), content.indexOf('[rerank]'));
    expect(memory).toContain('provider = "litellm"');
    expect(memory).toContain('model = "gpt-4.1-mini"');
    expect(memory).toContain('base_url = "https://litellm.internal.example/v1"');
    expect(embedding).toContain('provider = "litellm"');
    expect(embedding).toContain('model = "emb-small"');
    expect(embedding).toContain('base_url = "https://litellm.internal.example/v1"');
    expect(content).not.toContain('api_key');
  });

  it('leaves LiteLLM aliases commented when the proxy could not be listed', async () => {
    const { buildInitTomlConfig } = await import('../../src/cli/commands/init.js');
    const content = buildInitTomlConfig({
      scope: 'project', llmProvider: 'litellm', embeddingProvider: 'off',
      gitAutoHook: false, sessionInject: 'minimal', date: '2026-12-02',
    });
    expect(content).toContain('provider = "litellm"');
    expect(content).toContain('# model = "your-proxy-alias"');
    expect(content).toContain('base_url = "http://localhost:4000/v1"');
  });

  it('shows agent, memory, and embedding lanes in global config with local key slots', async () => {
    const { buildInitTomlConfig } = await import('../../src/cli/commands/init.js');

    const content = buildInitTomlConfig({
      scope: 'global',
      llmProvider: 'custom',
      embeddingProvider: 'api',
      gitAutoHook: false,
      sessionInject: 'minimal',
      date: '2026-06-15',
    });

    expect(content).toContain('[agent]');
    expect(content).toContain('# api_key = "..."');
    expect(content).toContain('[memory.llm]');
    expect(content).toContain('provider = "openai"');
    expect(content).toContain('[embedding]');
    expect(content).toContain('[rerank]');
    expect(content).toContain('rerank-model');
    expect(content).toContain('# api_key = "..."');
    expect(content).toContain('Global config may store local credentials');
  });

  it('keeps project config templates secret-free by default', async () => {
    const { buildInitTomlConfig } = await import('../../src/cli/commands/init.js');

    const content = buildInitTomlConfig({
      scope: 'project',
      llmProvider: 'openai',
      embeddingProvider: 'api',
      gitAutoHook: true,
      sessionInject: 'full',
      date: '2026-06-15',
    });

    expect(content).toContain('[agent]');
    expect(content).toContain('[memory.llm]');
    expect(content).toContain('[embedding]');
    expect(content).toContain('[rerank]');
    expect(content).toContain('Project config should not store credentials');
    expect(content).not.toContain('api_key');
  });
});
