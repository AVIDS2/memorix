import { countTextTokens } from './token-budget.js';

// Modern GPT models use o200k. Load the older vocabulary only when a host
// actually reports one of its models. Other hosts get a conservative estimate.
export async function promptBudget(model: string, limit: number) {
  const name = model.toLowerCase().split('/').pop() ?? '';
  const legacy = /^(?:gpt-3\.5|gpt-4(?:$|-))/.test(name);
  const modern = /^(?:gpt-(?:4o|4\.[15]|5|6)|o[134])(?:[-.]|$)/.test(name);
  const counter = legacy ? (await import('gpt-tokenizer/encoding/cl100k_base')).countTokens : null;
  const measure = (text: string) => {
    if (counter) return counter(text, { disallowedSpecial: new Set<string>() });
    const count = countTextTokens(text);
    return modern ? count : Math.ceil(count * 1.3);
  };
  // Drop complete sentences, never slice a setting, emoji or source path.
  return { measure, fits: (text: string) => measure(text) <= limit };
}
