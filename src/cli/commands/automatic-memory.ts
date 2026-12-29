import { getBehaviorConfig, resetBehaviorConfigCache } from '../../config/behavior.js';
import { saveConfig } from '../../config/user-settings.js';
import { PROMPT_RECALL_EVENTS } from '../../integrations/registry.js';
import type { AgentName } from '../../hooks/types.js';
import { existsSync } from 'node:fs';
import { getGlobalConfigTomlPath, getGlobalYamlPath, getLegacyConfigJsonPath } from '../../config/config-paths.js';

// A first-time host setup can offer project recall without enabling private
// capture. Reinstalling a plugin must respect an existing user's policy.
export function firstRunRecall(home: string, agent: AgentName | 'all', global: boolean, hooks: boolean) {
  return !automaticSetupError(agent, global, hooks, false)
    && ![getGlobalConfigTomlPath, getGlobalYamlPath, getLegacyConfigJsonPath].some(path => existsSync(path(home)));
}

export function automaticSetupError(agent: AgentName | 'all', global: boolean, hooks: boolean, notebook: boolean) {
  if (agent === 'cursor' && global && hooks) {
    return notebook ? undefined : 'Cursor reads memory through MCP. Omit --auto or use --auto --notebook for private capture in this checkout.';
  }
  if (!global || !hooks || agent === 'all' || !PROMPT_RECALL_EVENTS[agent]) {
    return 'Automatic recall needs one supported --agent with --global and hooks. See memorix setup --list.';
  }
  if (notebook && agent !== 'claude' && agent !== 'codex' && agent !== 'cursor') {
    return 'Automatic private notes require a Claude Code, Cursor or Codex prompt hook.';
  }
}

// Only explicit CLI consent can grant a real checkout. A file in a cloned
// repository must never be able to authorize recording private statements.
export async function enableAutomaticMemory(root: string, homeDir: string, notebookDir?: string) {
  saveConfig({ behavior: { sessionInject: 'auto' } }, 'inject', homeDir);
  resetBehaviorConfigCache();
  const mode = getBehaviorConfig({ projectRoot: root, homeDir }).sessionInject;
  if (mode === 'auto' && notebookDir) {
    const { manageLocalContext } = await import('../../memory/local-context.js');
    await manageLocalContext(notebookDir, root, 'auto', 'on');
  }
  return mode;
}
