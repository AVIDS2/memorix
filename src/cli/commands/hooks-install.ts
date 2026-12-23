/**
 * CLI Command: memorix hooks install
 *
 * TUI interactive selection for installing hooks.
 * Auto-detects installed agents and lets user choose which to install.
 */

import { defineCommand } from 'citty';
import * as p from '@clack/prompts';

export default defineCommand({
  meta: {
    name: 'install',
    description: 'Install Memorix hooks for IDEs (interactive)',
  },
  args: {
    agent: {
      type: 'string',
      description: 'Target agent (skip TUI selection; package-owned targets point to setup)',
      required: false,
    },
    global: {
      type: 'boolean',
      description: 'Install globally instead of per-project',
      required: false,
    },
  },
  run: async ({ args }) => {
    const { detectInstalledAgents, installHooks, getHookStatus } = await import('../../hooks/installers/index.js');
    const os = await import('node:os');
    let cwd: string;
    try {
      cwd = process.cwd();
    } catch {
      cwd = os.homedir();
      console.log(`[WARN] Could not access current directory, using home: ${cwd}`);
    }

    // If user specifies agent, install directly (scriptable mode)
    if (args.agent) {
      await installSingleAgent(args.agent, cwd, args.global ?? false);
      return;
    }

    // Otherwise, TUI interactive selection
    const detectedAgents = await detectInstalledAgents();
    if (detectedAgents.length === 0) {
      console.log('No supported agents detected. Use --agent to specify one.');
      return;
    }

    // Check already installed agents
    const statuses = await getHookStatus(cwd);
    const installedAgents = new Set(statuses.filter((s) => s.installed).map((s) => s.agent));

    // Filter out already installed
    const availableAgents = detectedAgents.filter((agent) => !installedAgents.has(agent));

    if (availableAgents.length === 0) {
      console.log('[OK] All detected agents already have hooks installed.');
      return;
    }

    // TUI interactive selection
    p.intro('Memorix Hooks Installation');

    const { AGENT_SUPPORT_TIER } = await import('../../hooks/types.js');
    const selected = await p.multiselect({
      message: 'Select IDEs to install Memorix hooks:',
      options: availableAgents.map((agent) => ({
        value: agent,
        label: getAgentLabel(agent),
        hint: getAgentHint(agent) + ` [${AGENT_SUPPORT_TIER[agent as import('../../hooks/types.js').AgentName] ?? 'community'}]`,
      })),
      required: false,
    });

    if (p.isCancel(selected)) {
      p.outro('Installation cancelled.');
      return;
    }

    if (selected.length === 0) {
      p.outro('No agents selected.');
      return;
    }

    // Show files to be created
    p.note(`Will install hooks for: ${selected.join(', ')}`);

    // Confirm
    const confirmed = await p.confirm({
      message: 'Continue installation?',
    });

    if (p.isCancel(confirmed) || !confirmed) {
      p.outro('Installation cancelled.');
      return;
    }

    // Install selected agents
    for (const agent of selected) {
      await installSingleAgent(agent, cwd, args.global ?? false);
    }

    p.outro('[OK] Hooks installed! Restart your IDE to apply.');
  },
});

async function installSingleAgent(agent: string, cwd: string, global: boolean): Promise<void> {
  const { installHooks } = await import('../../hooks/installers/index.js');
  try {
    const config = await installHooks(
      agent as import('../../hooks/types.js').AgentName,
      cwd,
      global,
    );
    const note = (config.generated as Record<string, unknown>)?.note;
    if (config.configPath) {
      console.log(`[OK] ${agent}: hooks installed -> ${config.configPath}`);
    } else {
      console.log(`[OK] ${agent}: no hooks installed at this scope (MCP-only integration)`);
    }
    console.log(`   Events: ${config.events.join(', ')}`);
    if (!config.configPath && note) console.log(`   Note: ${note}`);

    // Copilot on Windows without pwsh: warn about runtime compatibility
    if (agent === 'copilot' && process.platform === 'win32') {
      try {
        const { execSync } = await import('node:child_process');
        execSync('pwsh --version', {
          encoding: 'utf-8',
          timeout: 3000,
          stdio: ['pipe', 'pipe', 'ignore'],
          windowsHide: true,
        });
      } catch {
        console.warn(`[WARN]  ${agent}: pwsh (PowerShell v7+) not found. Copilot hooks will use the bash field via Git Bash.`);
        console.warn(`   For best Windows support, install PowerShell v7+: winget install Microsoft.PowerShell`);
      }
    }

    // Copilot global not supported
    if (agent === 'copilot' && global) {
      if (note) console.warn(`[WARN]  ${note}`);
    }
  } catch (err) {
    console.error(`[ERROR] ${agent}: failed - ${err}`);
  }
}

function getAgentLabel(agent: string): string {
  const labels: Record<string, string> = {
    claude: 'Claude Code',
    qwen: 'Qwen Code',
    codex: 'Codex',
    windsurf: 'Windsurf',
    cursor: 'Cursor',
    copilot: 'VS Code Copilot',
    opencode: 'OpenCode',
    kiro: 'Kiro',
    antigravity: 'Antigravity',
    'gemini-cli': 'Gemini CLI',
    openclaw: 'OpenClaw',
    hermes: 'Hermes Agent',
    omp: 'Oh-my-Pi',
    trae: 'Trae',
    dsh: 'DeepSeek Harness',
    cline: 'Cline CLI',
    devin: 'Devin Local',
    workbuddy: 'WorkBuddy',
    grok: 'Grok Build',
  };
  return labels[agent] || agent;
}

function getAgentHint(agent: string): string {
  const hints: Record<string, string> = {
    claude: '.claude/settings.json',
    qwen: '.qwen/settings.json',
    windsurf: '.windsurf/hooks.json',
    cursor: '.cursor/hooks.json',
    copilot: '.github/hooks/memorix.json (project-only, no global)',
    opencode: '.opencode/plugins/memorix.js',
    kiro: '.kiro/hooks/memorix-agent-stop.kiro.hook',
    antigravity: '.agents/hooks.json or ~/.gemini/config/hooks.json',
    'gemini-cli': '.gemini/settings.json',
    openclaw: 'OpenClaw bundle hooks; use `memorix setup --agent openclaw`',
    hermes: 'Hermes plugin hooks; use `memorix setup --agent hermes`',
    omp: 'Oh-my-Pi package hooks; use `memorix setup --agent omp`',
    trae: '.trae/rules/project_rules.md (rules only, no hooks system)',
    dsh: '~/.dsh/cordis.patch.yml MCP row via `memorix setup --agent dsh` (no hooks system)',
    cline: 'MCP via memorix setup --agent cline --global',
    devin: 'MCP via memorix setup --agent devin',
    workbuddy: '~/.workbuddy/mcp.json MCP row via `memorix setup --agent workbuddy` (no hooks system)',
    grok: '~/.grok/hooks/memorix.json (own file, not RuleSync dest)',
    codex: 'Codex plugin hooks; use `memorix setup --agent codex`',
  };
  return hints[agent] || '';
}
