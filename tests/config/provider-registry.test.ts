import { describe, expect, it } from 'vitest';
import {
  getDashboardMemoryKeyEnvs,
  getProviderDefaults,
  getProviderSpec,
  isOpenAICompatibleProvider,
  isPresetKeyOnlyProvider,
  normalizeProviderId,
  PROVIDER_REGISTRY,
} from '../../src/config/provider-registry.js';

describe('canonical provider registry', () => {
  it('normalizes provider names case-insensitively and preserves dedicated preset-key isolation', () => {
    expect(normalizeProviderId('  LiteLLM ')).toBe('litellm');
    expect(normalizeProviderId('ATLASCLOUD')).toBe('atlascloud');
    expect(isPresetKeyOnlyProvider('AtlasCloud')).toBe(true);
    expect(isPresetKeyOnlyProvider('MORSE')).toBe(true);
    expect(isPresetKeyOnlyProvider('Atlara')).toBe(true);
    expect(isPresetKeyOnlyProvider('Hopscotch')).toBe(true);
    expect(isPresetKeyOnlyProvider('AnubisRouter')).toBe(true);
    expect(isPresetKeyOnlyProvider('TrustedRouter')).toBe(true);
    expect(isPresetKeyOnlyProvider('MartLLM')).toBe(true);
    expect(isPresetKeyOnlyProvider(' Xindu ')).toBe(true);
    expect(isPresetKeyOnlyProvider('AIAPI-Network')).toBe(true);
    expect(isPresetKeyOnlyProvider('LiteLLM')).toBe(true);
    expect(isPresetKeyOnlyProvider('openai')).toBe(false);
    expect(getProviderSpec('__proto__')).toBeUndefined();
  });

  it('reports only keys that can actually supply a gateway preset', () => {
    for (const spec of Object.values(PROVIDER_REGISTRY)) {
      if (!spec.usesPresetKeyOnly) continue;
      expect(getDashboardMemoryKeyEnvs(spec.id)).toEqual([
        'MEMORIX_LLM_API_KEY', 'MEMORIX_API_KEY', spec.apiKeyEnv,
      ]);
    }
  });

  it('exposes consistent OpenAI-compatible capabilities and dashboard env mappings for every registered provider', () => {
    for (const spec of Object.values(PROVIDER_REGISTRY)) {
      const defaults = getProviderDefaults(spec.id);
      expect(defaults.baseUrl).toBe(spec.defaultBaseUrl);
      expect(defaults.model).toBe(spec.defaultModel);
      if (spec.id === 'anthropic') {
        expect(isOpenAICompatibleProvider(spec.id)).toBe(false);
      } else {
        expect(isOpenAICompatibleProvider(spec.id)).toBe(true);
      }
      if (spec.apiKeyEnv) {
        expect(getDashboardMemoryKeyEnvs(spec.id)).toContain(spec.apiKeyEnv);
      }
    }
  });
});
