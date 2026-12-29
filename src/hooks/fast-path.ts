import { declinesMemory } from './prompt-privacy.js';

/** Antigravity's pre-tool gate only needs an allow response; it records no memory. */
export function isAntigravityAllowOnlyEvent(agent: string | undefined, event: string): boolean {
  return agent === 'antigravity' && event === 'PreToolUse';
}

/** Only unconditional no-ops may bypass the normal configuration and capture path. */
export function quietPrompt(agent: string, event: string, raw: string): string | undefined {
  let payload;
  try { payload = JSON.parse(raw); } catch { return; }
  const name = event || payload?._memorix_event || payload?.hook_event_name;
  const submit = agent === 'cursor' ? 'beforeSubmitPrompt'
    : agent === 'gemini-cli' ? 'BeforeAgent' : 'UserPromptSubmit';
  if (name !== submit) return;
  const prompt = payload?.prompt;
  if (typeof prompt !== 'string') return;
  if (!declinesMemory(prompt) && !/^(?:hi|hello|thanks|thank you|ok|你好|谢谢|好的)[.!！。]?$/iu.test(prompt.trim())) return;
  if (agent === 'gemini-cli') return '{}';
  if (agent === 'codex' || agent === 'cursor') return '{"continue":true}';
  return JSON.stringify({ continue: true, hookSpecificOutput: { hookEventName: name, additionalContext: '' } });
}
