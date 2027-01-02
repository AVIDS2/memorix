/**
 * Canonical LLM Provider Registry
 *
 * Single source of truth for memory/agent LLM provider metadata:
 * default endpoints, default models, dedicated credential env vars,
 * preset-key isolation rules, and OpenAI-compatible protocol capabilities.
 *
 * Adding a new provider here automatically propagates to resolved-config,
 * llm/provider, multimodal/image-loader, yaml-loader, and dashboard diagnostics.
 */

export const LITELLM_DEFAULT_BASE_URL = 'http://localhost:4000/v1';

export type LLMProviderId =
  | 'openai'
  | 'anthropic'
  | 'openrouter'
  | 'requesty'
  | 'apiroute'
  | 'cheaperinference'
  | 'runcrate'
  | 'morse'
  | 'atlascloud'
  | 'atlara'
  | 'hopscotch'
  | 'anubisrouter'
  | 'trustedrouter'
  | 'martllm'
  | 'xindu'
  | 'aiapi-network'
  | 'litellm'
  | 'custom';

export interface LLMProviderSpec {
  readonly id: LLMProviderId;
  readonly label: string;
  readonly defaultBaseUrl: string;
  readonly defaultModel: string;
  /** Dedicated provider-specific API key env var (if any). */
  readonly apiKeyEnv?: string;
  /**
   * When true, never borrow generic OPENAI_API_KEY / ANTHROPIC_API_KEY /
   * OPENROUTER_API_KEY credentials when this provider preset is selected.
   */
  readonly usesPresetKeyOnly: boolean;
  /** Supports OpenAI-compatible `/chat/completions` endpoint. */
  readonly openaiCompatible: boolean;
  /** Proxy/local providers that may operate without an API key. */
  readonly allowKeyless?: boolean;
  /** Fixed headers sent with every chat request to this provider. */
  readonly headers?: Readonly<Record<string, string>>;
}

export const PROVIDER_REGISTRY: Readonly<Record<LLMProviderId, LLMProviderSpec>> = {
  openai: {
    id: 'openai',
    label: 'OpenAI',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-5.6-luna',
    apiKeyEnv: 'OPENAI_API_KEY',
    usesPresetKeyOnly: false,
    openaiCompatible: true,
  },
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-3-5-haiku-latest',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    usesPresetKeyOnly: false,
    openaiCompatible: false,
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-4.1-nano',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    usesPresetKeyOnly: false,
    openaiCompatible: true,
  },
  requesty: {
    id: 'requesty',
    label: 'Requesty',
    defaultBaseUrl: 'https://router.requesty.ai/v1',
    defaultModel: 'openai/gpt-4.1-nano',
    apiKeyEnv: 'REQUESTY_API_KEY',
    usesPresetKeyOnly: true,
    openaiCompatible: true,
  },
  apiroute: {
    id: 'apiroute',
    label: 'API Route',
    defaultBaseUrl: 'https://global.api-route.com/v1',
    defaultModel: 'deepseek-v4.1-flash',
    apiKeyEnv: 'API_ROUTE_API_KEY',
    usesPresetKeyOnly: true,
    openaiCompatible: true,
  },
  cheaperinference: {
    id: 'cheaperinference',
    label: 'Cheaper Inference',
    defaultBaseUrl: 'https://api.cheaperinference.com/v1',
    defaultModel: 'gpt-5.4-mini',
    apiKeyEnv: 'CHEAPER_INFERENCE_API_KEY',
    usesPresetKeyOnly: true,
    openaiCompatible: true,
  },
  runcrate: {
    id: 'runcrate',
    label: 'Runcrate',
    defaultBaseUrl: 'https://api.runcrate.ai/v1',
    defaultModel: 'deepseek-ai/DeepSeek-V4.1-Flash',
    apiKeyEnv: 'RUNCRATE_API_KEY',
    usesPresetKeyOnly: true,
    openaiCompatible: true,
  },
  morse: {
    id: 'morse',
    label: 'Morse',
    defaultBaseUrl: 'https://inference.trymorse.ai/v1',
    defaultModel: 'z-ai/glm-5.3-flash',
    apiKeyEnv: 'MORSE_API_KEY',
    usesPresetKeyOnly: true,
    openaiCompatible: true,
  },
  atlascloud: {
    id: 'atlascloud',
    label: 'Atlas Cloud',
    defaultBaseUrl: 'https://api.atlascloud.ai/v1',
    defaultModel: 'deepseek-ai/deepseek-v3.2',
    apiKeyEnv: 'ATLASCLOUD_API_KEY',
    usesPresetKeyOnly: true,
    openaiCompatible: true,
  },
  atlara: {
    id: 'atlara',
    label: 'Atlara',
    defaultBaseUrl: 'https://api.atlara.ai/v1',
    defaultModel: 'DeepSeek-V4.1-Flash',
    apiKeyEnv: 'ATLARA_API_KEY',
    usesPresetKeyOnly: true,
    openaiCompatible: true,
  },
  hopscotch: {
    id: 'hopscotch',
    label: 'Hopscotch',
    defaultBaseUrl: 'https://api.hopscotchlabs.ai/v1',
    defaultModel: 'z-ai/glm-5.3',
    apiKeyEnv: 'HOPSCOTCH_API_KEY',
    usesPresetKeyOnly: true,
    openaiCompatible: true,
  },
  anubisrouter: {
    id: 'anubisrouter',
    label: 'Anubis Router',
    defaultBaseUrl: 'https://api.anubisrouter.com/v1',
    defaultModel: 'deepseek/deepseek-v4.1-flash',
    apiKeyEnv: 'ANUBIS_ROUTER_API_KEY',
    usesPresetKeyOnly: true,
    openaiCompatible: true,
  },
  trustedrouter: {
    id: 'trustedrouter',
    label: 'TrustedRouter',
    defaultBaseUrl: 'https://api.trustedrouter.com/v1',
    defaultModel: 'deepseek/deepseek-v4-flash',
    apiKeyEnv: 'TRUSTEDROUTER_API_KEY',
    usesPresetKeyOnly: true,
    openaiCompatible: true,
    headers: { 'X-Title': 'Memorix' },
  },
  martllm: {
    id: 'martllm',
    label: 'MartLLM',
    defaultBaseUrl: 'https://api.martllm.com/v1',
    defaultModel: 'deepseek/deepseek-v4-flash',
    apiKeyEnv: 'MARTLLM_API_KEY',
    usesPresetKeyOnly: true,
    openaiCompatible: true,
  },
  xindu: {
    id: 'xindu',
    label: 'Xindu',
    defaultBaseUrl: 'https://xindu.xyz/v1',
    defaultModel: 'gpt-6.3-astra',
    apiKeyEnv: 'XINDU_API_KEY',
    usesPresetKeyOnly: true,
    openaiCompatible: true,
  },
  'aiapi-network': {
    id: 'aiapi-network',
    label: 'AI API (aiapi.network)',
    defaultBaseUrl: 'https://api.aiapi.network/v1',
    defaultModel: 'deepseek-v4.1-flash',
    apiKeyEnv: 'AIAPI_NETWORK_API_KEY',
    usesPresetKeyOnly: true,
    openaiCompatible: true,
  },
  litellm: {
    id: 'litellm',
    label: 'LiteLLM',
    defaultBaseUrl: LITELLM_DEFAULT_BASE_URL,
    defaultModel: '',
    apiKeyEnv: 'LITELLM_API_KEY',
    usesPresetKeyOnly: true,
    openaiCompatible: true,
    allowKeyless: true,
  },
  custom: {
    id: 'custom',
    label: 'Custom',
    defaultBaseUrl: 'http://localhost:11434/v1',
    defaultModel: 'llama3',
    usesPresetKeyOnly: false,
    openaiCompatible: true,
  },
};

// LiteLLM needs proxy discovery and custom endpoints require a URL prompt.
export const memoryProviderChoices = Object.values(PROVIDER_REGISTRY)
  .filter(spec => spec.id !== 'custom' && spec.id !== 'litellm')
  .map(({ id, label, defaultModel }) => ({ value: id, label, hint: defaultModel }));

export function normalizeProviderId(provider?: string): string | undefined {
  const normalized = provider?.trim().toLowerCase();
  return normalized || undefined;
}

export function getProviderSpec(provider?: string): LLMProviderSpec | undefined {
  const normalized = normalizeProviderId(provider);
  if (!normalized || !Object.hasOwn(PROVIDER_REGISTRY, normalized)) {
    return undefined;
  }
  return PROVIDER_REGISTRY[normalized as LLMProviderId];
}

export function getProviderDefaults(provider?: string): { baseUrl: string; model: string } {
  const spec = getProviderSpec(provider) ?? PROVIDER_REGISTRY.openai;
  return { baseUrl: spec.defaultBaseUrl, model: spec.defaultModel };
}

export function isPresetKeyOnlyProvider(provider?: string): boolean {
  return getProviderSpec(provider)?.usesPresetKeyOnly ?? false;
}

export function isOpenAICompatibleProvider(provider?: string): boolean {
  return getProviderSpec(provider)?.openaiCompatible ?? false;
}

export function getDashboardMemoryKeyEnvs(provider?: string, baseUrl?: string): string[] {
  const spec = getProviderSpec(provider);
  const envKeys = [
    'MEMORIX_LLM_API_KEY',
    'MEMORIX_API_KEY',
  ];
  if (spec?.usesPresetKeyOnly) {
    if (spec.apiKeyEnv) envKeys.push(spec.apiKeyEnv);
    return envKeys;
  }
  envKeys.push('OPENAI_API_KEY', 'ANTHROPIC_API_KEY');
  if (spec?.id === 'openrouter' || baseUrl?.includes('openrouter.ai')) {
    envKeys.push('OPENROUTER_API_KEY');
  }
  if (spec?.apiKeyEnv && !envKeys.includes(spec.apiKeyEnv)) {
    envKeys.push(spec.apiKeyEnv);
  }
  return envKeys;
}
