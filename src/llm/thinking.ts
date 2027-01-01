import type { LLMConfig } from './provider.js';

// Memory uses direct HTTP, independent of Memcode's Pi model catalogue.
// Only add non-portable fields for a known endpoint and model family.
export function generationOptions(config: LLMConfig, temperature: number, maxTokens: number) {
  const standard = { temperature, max_tokens: maxTokens };
  const level = config.thinking ?? 'off';
  const on = level !== 'off';
  const model = config.model?.toLowerCase() ?? '';
  let host: string;
  try { host = new URL(config.baseUrl ?? '').hostname; } catch { return standard; }

  if (host === 'api.deepseek.com' && /^deepseek-(v4[.-]|flash$|pro$|chat$)/.test(model)) {
    if (!on) return { ...standard, thinking: { type: 'disabled' } };
    const effort = level === 'xhigh' ? 'max' : level === 'minimal' || level === 'low' ? 'low' : 'high';
    return { max_tokens: maxTokens, thinking: { type: 'enabled' }, reasoning_effort: effort };
  }
  if (/^dashscope(?:-intl|-us)?\.aliyuncs\.com$/.test(host)
    && /^qwen(?:3[.-]|-plus|-flash|-turbo)/.test(model) && !/thinking|instruct|coder/.test(model)) {
    return { ...standard, enable_thinking: on };
  }
  // These think by default, and thinking counts against max_tokens. Leave other models alone.
  if (host === 'api.aiapi.network' && !on && /^(?:deepseek-v4\.1-flash|glm-5\.3-flash|gpt-6\.1-terra)$/.test(model)) {
    return { ...standard, reasoning_effort: 'none' };
  }
  if (host === 'openrouter.ai') {
    // A mandatory reasoning model can reject "none". Leave unknown routes alone.
    const flash = model === 'qwen/qwen3.7-flash' || model === 'qwen/qwen3.8-flash';
    if (!on && !flash && !/^(?:openai\/gpt-5\.[1245](?:-mini|-nano)?$|deepseek\/deepseek-v4|qwen\/qwen3\.5)/.test(model)) return standard;
    return { ...standard, reasoning: { effort: on ? level : 'none' } };
  }
  // OpenAI-compatible Luna routes use "max" for the highest opt-in level.
  if (config.provider === 'openai' && model === 'gpt-6-luna' && on) {
    return { ...standard, reasoning_effort: level === 'xhigh' ? 'max' : level === 'minimal' ? 'low' : level };
  }
  const effort = level === 'minimal' || !on ? 'low' : level;
  if (host === 'api.openai.com') {
    const tokens = { max_completion_tokens: maxTokens };
    if (/^gpt-5(?:-mini|-nano)?(?:-\d{4}-\d\d-\d\d)?$/.test(model)) {
      return { ...tokens, reasoning_effort: !on ? 'minimal' : level === 'xhigh' ? 'high' : level };
    }
    if (/^(?:o1|o3|o4-mini)(?:-mini|-\d{4}-\d\d-\d\d)?$/.test(model)) {
      return { ...tokens, reasoning_effort: effort === 'xhigh' ? 'high' : effort };
    }
    if (model === 'gpt-5.6-luna' || /^gpt-5\.[1245](?:-mini|-nano)?(?:-\d{4}-\d\d-\d\d)?$/.test(model)) {
      return { ...tokens, reasoning_effort: !on ? 'none' : model.startsWith('gpt-5.1') && effort === 'xhigh' ? 'high' : effort };
    }
  }
  if (host === 'api.anthropic.com' && config.provider === 'anthropic'
    && /^claude-(?:opus-4-[678]|sonnet-4-6|(?:opus|sonnet|haiku)-5(?:-5)?)$/.test(model)) {
    const supportsXhigh = !model.endsWith('4-6');
    return {
      max_tokens: maxTokens,
      ...(on ? { thinking: { type: 'adaptive' } } : {}),
      output_config: { effort: !supportsXhigh && effort === 'xhigh' ? 'high' : effort },
    };
  }
  return standard;
}
