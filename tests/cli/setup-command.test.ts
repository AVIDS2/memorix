import { describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getCliVersion } from '../../src/cli/version.js';

import setupCommand, {
  buildSetupPlan,
  promptRecallHint,
  getSetupIntegrationRows,
  getMcpAdapter,
  installAntigravityPluginPackage,
  installMcpConfig,
  prepareGeminiExtensionPackage,
  installHermesPluginPackage,
  installAgentSetup,
  installCodeBuddyPluginPackage,
  migrateLegacyCodexIntegration,
  parseCodexPluginState,
  installOmpPackage,
  installOpenClawBundlePackage,
  installPiPackage,
  installPluginPackage,
  removeLegacyCodexMemorixMcpConfig,
  getSetupAgentTargets,
  rewriteBundledMemorixMcpToHttp,
} from '../../src/cli/commands/setup.js';
import { directMcpContent, directTargets } from '../../src/cli/commands/direct-mcp.js';

it.each([...directTargets])('adds and removes the direct %s server without changing other entries', (agent) => {
  if (agent === 'memcode') throw new Error('Memcode is a native integration');
  const adapter = getMcpAdapter(agent);
  const original = adapter.generate([{ name: 'other', command: 'other', args: ['serve'] }]);
  const next = adapter.generate([{ name: 'memorix', command: 'memorix', args: ['serve', '--mode', 'micro'] }]);
  const installed = directMcpContent(agent, original, next, false);
  expect(directMcpContent(agent, installed, next, false)).toBe(installed);
  expect(adapter.parse(installed).map(s => s.name).sort()).toEqual(['memorix', 'other']);
  const removed = directMcpContent(agent, installed, next, true);
  expect(adapter.parse(removed)).toEqual(adapter.parse(original));
  expect(directMcpContent(agent, removed, next, true)).toBe(removed);
});

it('upgrades the old direct Codex entry without copying local paths or overwriting custom allowlists', () => {
  const original = '[mcp_servers.memorix]\ncommand = "memorix"\nargs = ["serve", "--mode", "micro"]\n';
  const installed = directMcpContent('codex', original, original, false);
  expect(installed).toBe(original + 'env_vars = ["MEMORIX_DATA_DIR"]\n');
  expect(directMcpContent('codex', installed, original, true)).toBe('');
  expect(() => directMcpContent('codex', original + 'env_vars = ["CUSTOM"]', original, false)).toThrow(/preserved/);
});

it('distinguishes MCP-only setup from opt-in automatic prompt recall', () => {
  expect(promptRecallHint(buildSetupPlan({ agent: 'codex', mcpOnly: true }))).toContain('MCP tools alone');
  expect(promptRecallHint(buildSetupPlan({ agent: 'codex', global: true }))).toContain('inject = "auto"');
  expect(promptRecallHint(buildSetupPlan({ agent: 'workbuddy' }))).toContain('No automatic');
  expect(promptRecallHint(buildSetupPlan({ agent: 'cursor' }))).toContain('No automatic prompt injection');
});

it('offers reversible tools-only setup with no instructions or hooks', async () => {
  const dir = makeTmpDir();
  const cwd = process.cwd();
  try {
    process.chdir(dir);
    const plan = buildSetupPlan({ agent: 'workbuddy', mcpOnly: true });
    expect(plan.actions).toEqual(['mcp-stdio']);
    const file = '.workbuddy/mcp.json';
    await fs.mkdir('.workbuddy');
    const other = { mcpServers: { existing: { command: 'other' } }, editor: true };
    await fs.writeFile(file, JSON.stringify(other));
    await installAgentSetup('workbuddy', plan, false);
    const config = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(config.mcpServers.memorix.args).toEqual(['serve', '--mode', 'micro']);
    expect(await fs.readdir('.')).toEqual(['.workbuddy']);
    const remove = buildSetupPlan({ agent: 'workbuddy', mcpOnly: true, remove: true });
    await installAgentSetup('workbuddy', remove, false);
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual(other);
    config.mcpServers.memorix.disabled = true;
    await fs.writeFile(file, JSON.stringify(config));
    for (const action of [plan, remove]) await expect(installAgentSetup('workbuddy', action, false)).rejects.toThrow(/preserved/);
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual(config);
  } finally {
    process.chdir(cwd);
    await cleanup(dir);
  }
});

it('preserves the OpenCode V2 server map and custom fields on repeated setup', async () => {
  const dir = makeTmpDir();
  try {
    const file = path.join(dir, 'opencode.json');
    const servers = { other: { type: 'local', command: ['other'] }, memorix: {
      type: 'local', command: ['memorix', 'serve', '--mode', 'lite'], disabled: true, environment: { CUSTOM: 'retained' },
    } };
    await fs.writeFile(file, JSON.stringify({ mcp: { servers } }));
    await installMcpConfig({ agent: 'opencode', projectRoot: dir, mcp: 'stdio' });
    expect(JSON.parse(await fs.readFile(file, 'utf8')).mcp).toEqual({ servers });
  } finally { await cleanup(dir); }
});

it('protects the existing Codex marketplace on plugin upgrades', async () => {
  const homeDir = makeTmpDir();
  try {
    const file = path.join(homeDir, '.agents/plugins/marketplace.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{"plugins":{}}');
    await expect(installPluginPackage({ agent: 'codex', homeDir })).rejects.toThrow(/marketplace preserved/);
    expect(await fs.readFile(file, 'utf8')).toBe('{"plugins":{}}');
  } finally { await cleanup(homeDir); }
});

it('protects invalid Hermes settings on plugin upgrades', async () => {
  const homeDir = makeTmpDir();
  try {
    await fs.mkdir(path.join(homeDir, '.hermes'));
    const config = path.join(homeDir, '.hermes/config.yaml');
    await fs.writeFile(config, 'model: [invalid');
    await expect(installHermesPluginPackage({ homeDir })).rejects.toThrow(/preserv|refus/i);
    expect(await fs.readFile(config, 'utf8')).toBe('model: [invalid');
  } finally { await fs.rm(homeDir, { recursive: true, force: true }); }
});

function makeTmpDir(): string {
  return fsSync.mkdtempSync(path.join(os.tmpdir(), 'memorix-setup-test-'));
}

const OFFICIAL_SKILL_NAMES = [
  'memorix-memory',
  'memorix-reasoning',
  'memorix-sessions',
  'memorix-git-memory',
  'memorix-mini-skills',
  'memorix-orchestrate',
  'memorix-troubleshooting',
];

async function cleanup(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
}

async function expectOfficialSkills(skillsRoot: string): Promise<void> {
  for (const name of OFFICIAL_SKILL_NAMES) {
    const skillPath = path.join(skillsRoot, name, 'SKILL.md');
    const content = await fs.readFile(skillPath, 'utf-8');
    expect(content).toContain(`name: ${name}`);
    expect(content).toContain('CLI fallback');
  }
}

describe('setup command planning', () => {
  it.each(['claude'] as const)('avoids duplicate global guidance for %s packages', agent => {
    expect(buildSetupPlan({ agent, global: true, plugin: true }).actions).not.toContain('project-guidance');
    expect(buildSetupPlan({ agent, global: false, plugin: false }).actions).toContain('project-guidance');
  });
  it('does not modify the project during setup dry-run', async () => {
    const tmpDir = makeTmpDir();
    const originalCwd = process.cwd();
    try {
      process.chdir(tmpDir);
      await setupCommand.run?.({
        args: { agent: 'claude', mcp: 'stdio', dryRun: true },
        rawArgs: ['--agent', 'claude', '--dry-run'],
        cmd: setupCommand,
      } as any);

      expect(fsSync.existsSync(path.join(tmpDir, 'CLAUDE.md'))).toBe(false);
      expect(fsSync.existsSync(path.join(tmpDir, '.claude'))).toBe(false);
    } finally {
      process.chdir(originalCwd);
      await cleanup(tmpDir);
    }
  });

  it('does not modify user-level Codex files during global setup dry-run', async () => {
    const tmpDir = makeTmpDir();
    const homeDir = path.join(tmpDir, 'home');
    const originalHome = process.env.HOME;
    const originalUserProfile = process.env.USERPROFILE;
    try {
      process.env.HOME = homeDir;
      process.env.USERPROFILE = homeDir;
      await setupCommand.run?.({
        args: { agent: 'codex', mcp: 'stdio', global: true, dryRun: true },
        rawArgs: ['--agent', 'codex', '--global', '--dry-run'],
        cmd: setupCommand,
      } as any);

      expect(fsSync.existsSync(path.join(homeDir, 'plugins', 'memorix'))).toBe(false);
      expect(fsSync.existsSync(path.join(homeDir, '.agents', 'plugins', 'marketplace.json'))).toBe(false);
      expect(fsSync.existsSync(path.join(homeDir, '.codex', 'config.toml'))).toBe(false);
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = originalUserProfile;
      await cleanup(tmpDir);
    }
  });

  it('keeps Codex project setup plugin-only and leaves .codex untouched', () => {
    const plan = buildSetupPlan({ agent: 'codex', mcp: 'stdio' });
    expect(plan.actions).toEqual([]);
    expect(plan).toMatchObject({ includeHooks: false, includeRules: false, includePlugin: false });
    expect(plan.mcp).toBe('stdio');
    expect(plan.actions).not.toContain('plugin-package');
    expect(plan.actions).not.toContain('project-guidance');
    expect(plan.actions).not.toContain('hooks');
    expect(plan.actions).not.toContain('http-control-plane');
  });

  it('does not create project-local Codex config during non-global setup', async () => {
    const tmpDir = makeTmpDir();
    const originalCwd = process.cwd();
    try {
      process.chdir(tmpDir);
      await installAgentSetup('codex', buildSetupPlan({ agent: 'codex', mcp: 'stdio' }), false);

      await expect(fs.access(path.join(tmpDir, '.codex', 'config.toml'))).rejects.toThrow();
      await expect(fs.access(path.join(tmpDir, 'AGENTS.md'))).rejects.toThrow();
    } finally {
      process.chdir(originalCwd);
      await cleanup(tmpDir);
    }
  });

  it('uses the user-level plugin package only when --global is requested', () => {
    for (const agent of ['claude', 'codex', 'copilot'] as const) {
      expect(buildSetupPlan({ agent, mcp: 'stdio', global: true }).actions).toContain('plugin-package');
      expect(buildSetupPlan({ agent, mcp: 'stdio', global: false }).actions).not.toContain('plugin-package');
    }
  });

  it('treats HTTP as an explicit advanced transport', () => {
    expect(buildSetupPlan({ agent: 'codex', mcp: 'http' }).actions).toEqual([]);
    const plan = buildSetupPlan({ agent: 'codex', mcp: 'http', mcpOnly: true });
    expect(plan.mcp).toBe('http');
    expect(plan.actions).toContain('http-control-plane');
  });

  it('adds only project Codex MCP on explicit opt-in and preserves overrides', async () => {
    const dir = makeTmpDir();
    const original = process.cwd();
    try {
      process.chdir(dir);
      await fs.mkdir('.codex');
      const file = '.codex/config.toml';
      const before = 'model = "mine"\n[mcp_servers.other]\ncommand = "other"\n';
      await fs.writeFile(file, before);
      const plan = buildSetupPlan({ agent: 'codex', mcpOnly: true });
      expect(plan.actions).toEqual(['mcp-stdio']);
      await installAgentSetup('codex', plan, false);
      const first = await fs.readFile(file, 'utf8');
      expect(first).toContain(before);
      expect(first).toContain('args = ["serve", "--mode", "micro"]');
      await installAgentSetup('codex', plan, false);
      expect(await fs.readFile(file, 'utf8')).toBe(first);
      expect(await fs.readdir('.codex')).toEqual(['config.toml']);
      expect(fsSync.existsSync('AGENTS.md')).toBe(false);
      const disabled = first + 'enabled = false\n';
      await fs.writeFile(file, disabled);
      await expect(installAgentSetup('codex', plan, false)).rejects.toThrow('preserved');
      expect(await fs.readFile(file, 'utf8')).toBe(disabled);
    } finally {
      process.chdir(original);
      await cleanup(dir);
    }
  });

  it('honors --noRules even when Claude hooks are installed', async () => {
    const dir = makeTmpDir();
    const original = process.cwd();
    try {
      process.chdir(dir);
      const plan = buildSetupPlan({ agent: 'claude', rules: false, mcp: 'none' });
      await installAgentSetup('claude', plan, false);
      expect(fsSync.existsSync('.claude')).toBe(true);
      expect(fsSync.existsSync('CLAUDE.md')).toBe(false);
      await fs.writeFile('CLAUDE.md', '# Personal instructions\n');
      await installAgentSetup('claude', plan, false);
      expect(await fs.readFile('CLAUDE.md', 'utf8')).toBe('# Personal instructions\n');
    } finally {
      process.chdir(original);
      await cleanup(dir);
    }
  });

  it('keeps Claude guidance while honoring --noHooks', async () => {
    const tmpDir = makeTmpDir();
    const originalCwd = process.cwd();
    try {
      process.chdir(tmpDir);
      const plan = buildSetupPlan({
        agent: 'claude',
        mcp: 'none',
        hooks: false,
        plugin: false,
      });

      await installAgentSetup('claude', plan, false);

      await expect(fs.readFile(path.join(tmpDir, 'CLAUDE.md'), 'utf-8'))
        .resolves.toContain('Memorix');
      await expect(fs.access(path.join(tmpDir, '.claude', 'settings.local.json')))
        .rejects.toThrow();
    } finally {
      process.chdir(originalCwd);
      await cleanup(tmpDir);
    }
  });

  it('lists plugin-capable setup targets', () => {
    expect(getSetupAgentTargets()).toContain('claude');
    expect(getSetupAgentTargets()).toContain('codex');
    expect(getSetupAgentTargets()).toContain('codebuddy');
    expect(getSetupAgentTargets()).toContain('copilot');
    expect(getSetupAgentTargets()).toContain('cursor');
    expect(getSetupAgentTargets()).toContain('gemini-cli');
    expect(getSetupAgentTargets()).toContain('openclaw');
    expect(getSetupAgentTargets()).toContain('hermes');
    expect(getSetupAgentTargets()).toContain('omp');
    expect(getSetupAgentTargets()).toContain('opencode');
    expect(getSetupAgentTargets()).toContain('pi');
  });

  it('uses official package or extension lanes where supported', () => {
    expect(buildSetupPlan({ agent: 'copilot', mcp: 'stdio', global: true }).actions).toContain('plugin-package');
    expect(buildSetupPlan({ agent: 'cursor', mcp: 'stdio' }).actions).not.toContain('plugin-package');
    expect(buildSetupPlan({ agent: 'gemini-cli', mcp: 'stdio' }).actions).toEqual(['mcp-stdio', 'project-guidance', 'hooks']);
    expect(buildSetupPlan({ agent: 'opencode', mcp: 'stdio' }).actions).toContain('opencode-local-plugin');
    expect(buildSetupPlan({ agent: 'pi', mcp: 'none' }).actions).toContain('pi-package');
    expect(buildSetupPlan({ agent: 'windsurf', mcp: 'stdio' }).actions).not.toContain('plugin-package');
    expect(buildSetupPlan({ agent: 'codebuddy', mcp: 'stdio', global: true }).actions).toContain('codebuddy-plugin');
    expect(buildSetupPlan({ agent: 'codebuddy', mcp: 'stdio', global: false }).actions).not.toContain('codebuddy-plugin');
  });

  it('keeps Grok MCP host-owned while installing its hooks and guidance', () => {
    const plan = buildSetupPlan({ agent: 'grok', mcp: 'stdio', global: true });
    expect(plan.mcp).toBe('none');
    expect(plan.actions).not.toContain('mcp-stdio');
    expect(plan.actions).not.toContain('http-control-plane');
    expect(plan.actions).toContain('project-guidance');
    expect(plan.actions).toContain('hooks');
  });

  it('honors explicit --mcp http for Grok', () => {
    const plan = buildSetupPlan({ agent: 'grok', mcp: 'http', global: true });
    expect(plan.mcp).toBe('http');
    expect(plan.actions).toContain('http-control-plane');
    expect(plan.actions).not.toContain('mcp-stdio');
    expect(plan.actions).toContain('project-guidance');
    expect(plan.actions).toContain('hooks');
  });

  it('uses native package lanes for Antigravity, OpenClaw, Hermes, and Oh-my-Pi', () => {
    expect(buildSetupPlan({ agent: 'antigravity', mcp: 'stdio' }).actions).toContain('antigravity-plugin');
    expect(buildSetupPlan({ agent: 'openclaw', mcp: 'stdio' }).actions).toContain('openclaw-bundle');
    expect(buildSetupPlan({ agent: 'hermes', mcp: 'stdio' }).actions).toContain('hermes-plugin');
    expect(buildSetupPlan({ agent: 'omp', mcp: 'stdio' }).actions).toContain('omp-package');

    for (const agent of ['antigravity', 'openclaw', 'hermes', 'omp'] as const) {
      const plan = buildSetupPlan({ agent, mcp: 'stdio' });
      expect(plan.actions).toContain('mcp-stdio');
      expect(plan.actions).not.toContain('project-guidance');
      expect(plan.actions).not.toContain('hooks');
    }
  });

  it('exposes a user-facing setup integration matrix', () => {
    const rows = getSetupIntegrationRows();
    expect(rows.find((row) => row.agent === 'copilot')).toMatchObject({
      entry: 'official-plugin',
      status: 'ready',
    });
    expect(rows.find((row) => row.agent === 'cursor')).toMatchObject({
      entry: 'official-config',
      status: 'ready',
    });
    expect(rows.find((row) => row.agent === 'codebuddy')).toMatchObject({
      entry: 'official-plugin',
      status: 'ready',
    });
    expect(rows.find((row) => row.agent === 'gemini-cli')).toMatchObject({
      entry: 'official-config',
      status: 'ready',
    });
    expect(rows.find((row) => row.agent === 'antigravity')).toMatchObject({
      entry: 'official-plugin',
      status: 'ready',
    });
    expect(rows.find((row) => row.agent === 'pi')).toMatchObject({
      entry: 'official-package',
      status: 'ready',
    });
    expect(rows.find((row) => row.agent === 'openclaw')).toMatchObject({
      entry: 'official-bundle',
      status: 'ready',
    });
    expect(rows.find((row) => row.agent === 'hermes')).toMatchObject({
      entry: 'official-plugin',
      status: 'ready',
    });
    expect(rows.find((row) => row.agent === 'omp')).toMatchObject({
      entry: 'official-package',
      status: 'ready',
    });
    expect(rows.find((row) => row.agent === 'windsurf')).toMatchObject({
      entry: 'official-config',
      status: 'ready',
    });
  });
});

describe('plugin package installer', () => {
  it('installs the Codex plugin into a local marketplace', async () => {
    const tmpDir = makeTmpDir();
    try {
      const result = await installPluginPackage({
        agent: 'codex',
        homeDir: tmpDir,
      });

      const pluginManifest = path.join(tmpDir, 'plugins', 'memorix', '.codex-plugin', 'plugin.json');
      const hooksConfig = path.join(tmpDir, 'plugins', 'memorix', 'hooks', 'hooks.json');
      const marketplace = path.join(tmpDir, '.agents', 'plugins', 'marketplace.json');
      const skillsRoot = path.join(tmpDir, 'plugins', 'memorix', 'skills');

      expect(result.pluginPath).toBe(path.join(tmpDir, 'plugins', 'memorix'));
      expect(result.marketplacePath).toBe(marketplace);
      const manifest = JSON.parse(await fs.readFile(pluginManifest, 'utf-8'));
      const hooks = JSON.parse(await fs.readFile(hooksConfig, 'utf-8'));
      expect(manifest.name).toBe('memorix');
      expect(manifest.version).toBe(getCliVersion());
      expect(manifest.hooks).toBe('./hooks/hooks.json');
      expect(hooks.hooks.SessionStart[0].hooks[0]).toMatchObject({
        command: 'memorix hook --agent codex',
        commandWindows: 'memorix.cmd hook --agent codex',
      });
      expect(hooks.hooks).toHaveProperty('PreCompact');
      expect(hooks.hooks).toHaveProperty('Stop');
      await expectOfficialSkills(skillsRoot);
      expect(await fs.readFile(path.join(skillsRoot, 'memorix-git-memory', 'SKILL.md'), 'utf-8')).toContain('Git Memory');

      const catalog = JSON.parse(await fs.readFile(marketplace, 'utf-8'));
      expect(catalog.name).toBe('personal');
      expect(catalog.plugins[0]).toMatchObject({
        name: 'memorix',
        source: { source: 'local', path: './plugins/memorix' },
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
        category: 'Developer Tools',
      });
    } finally {
      await cleanup(tmpDir);
    }
  });

  it('installs the Claude plugin package as a local marketplace', async () => {
    const tmpDir = makeTmpDir();
    try {
      const result = await installPluginPackage({
        agent: 'claude',
        homeDir: tmpDir,
      });

      const marketplaceRoot = path.join(tmpDir, '.claude', 'plugins', 'marketplaces', 'memorix-local');
      const marketplace = path.join(marketplaceRoot, '.claude-plugin', 'marketplace.json');
      const manifest = path.join(marketplaceRoot, 'plugins', 'memorix', '.claude-plugin', 'plugin.json');
      const mcpConfig = path.join(marketplaceRoot, 'plugins', 'memorix', '.mcp.json');
      const skillsRoot = path.join(marketplaceRoot, 'plugins', 'memorix', 'skills');

      expect(result.pluginPath).toBe(path.join(marketplaceRoot, 'plugins', 'memorix'));
      expect(result.marketplacePath).toBe(marketplace);
      expect(result.marketplaceRoot).toBe(marketplaceRoot);
      const pluginManifest = JSON.parse(await fs.readFile(manifest, 'utf-8'));
      expect(pluginManifest.name).toBe('memorix');
      expect(pluginManifest.skills).toContain('./skills/memorix-troubleshooting');
      const help = await fs.readFile(path.join(result.pluginPath, 'SKILL.md'), 'utf8');
      expect(help).toContain('disable-model-invocation: true');
      expect(help).not.toContain('Default Loop');
      expect(JSON.parse(await fs.readFile(mcpConfig, 'utf-8')).mcpServers.memorix).toMatchObject({
        command: 'memorix',
        args: ['serve', '--mode', 'lite'],
        alwaysLoad: true,
      });
      await expectOfficialSkills(skillsRoot);

      const catalog = JSON.parse(await fs.readFile(marketplace, 'utf-8'));
      expect(catalog.name).toBe('memorix-local');
      expect(catalog.plugins[0]).toMatchObject({
        name: 'memorix',
        source: './plugins/memorix',
        category: 'development',
      });
    } finally {
      await cleanup(tmpDir);
    }
  });

  it('installs the CodeBuddy plugin package as a local marketplace without touching settings', async () => {
    const tmpDir = makeTmpDir();
    try {
      const result = await installCodeBuddyPluginPackage({ homeDir: tmpDir });
      const marketplaceRoot = path.join(tmpDir, '.codebuddy', 'memorix-local');
      const manifestPath = path.join(marketplaceRoot, 'plugins', 'memorix', '.codebuddy-plugin', 'plugin.json');
      const hooksPath = path.join(marketplaceRoot, 'plugins', 'memorix', 'hooks', 'hooks.json');
      const mcpPath = path.join(marketplaceRoot, 'plugins', 'memorix', '.mcp.json');

      expect(result.pluginPath).toBe(path.join(marketplaceRoot, 'plugins', 'memorix'));
      expect(result.marketplacePath).toBe(path.join(marketplaceRoot, '.codebuddy-plugin', 'marketplace.json'));
      expect(JSON.parse(await fs.readFile(manifestPath, 'utf-8'))).toMatchObject({
        name: 'memorix', hooks: './hooks/hooks.json', mcpServers: './.mcp.json', skills: './skills',
      });
      expect(JSON.parse(await fs.readFile(mcpPath, 'utf-8')).mcpServers.memorix).toMatchObject({
        type: 'stdio', command: 'memorix', args: ['serve', '--mode', 'lite'],
      });
      expect(JSON.parse(await fs.readFile(hooksPath, 'utf-8')).hooks.SessionStart[0].hooks[0]).toMatchObject({
        command: 'memorix hook --agent codebuddy', timeout: 30,
      });
      await expectOfficialSkills(path.join(result.pluginPath, 'skills'));
      await expect(fs.access(path.join(tmpDir, '.codebuddy', 'settings.json'))).rejects.toThrow();
    } finally {
      await cleanup(tmpDir);
    }
  });

  it('installs the GitHub Copilot CLI plugin package', async () => {
    const tmpDir = makeTmpDir();
    try {
      const result = await installPluginPackage({
        agent: 'copilot',
        homeDir: tmpDir,
      });

      const pluginPath = path.join(tmpDir, '.copilot', 'plugins', 'local', 'memorix');
      const manifest = path.join(pluginPath, 'plugin.json');
      const mcpConfig = path.join(pluginPath, '.mcp.json');
      const hooksConfig = path.join(pluginPath, 'hooks', 'hooks.json');
      const skillsRoot = path.join(pluginPath, 'skills');

      expect(result.pluginPath).toBe(pluginPath);
      expect(JSON.parse(await fs.readFile(manifest, 'utf-8')).name).toBe('memorix');
      await expectOfficialSkills(skillsRoot);
      expect(JSON.parse(await fs.readFile(mcpConfig, 'utf-8')).mcpServers.memorix).toMatchObject({
        command: 'memorix',
        args: ['serve', '--mode', 'lite'],
      });
      expect(JSON.parse(await fs.readFile(hooksConfig, 'utf-8')).hooks.postToolUse[0]).toMatchObject({
        type: 'command',
      });
    } finally {
      await cleanup(tmpDir);
    }
  });

  it('can install plugin packages without hook capture files', async () => {
    const tmpDir = makeTmpDir();
    try {
      const result = await installPluginPackage({
        agent: 'copilot',
        homeDir: tmpDir,
        includeHooks: false,
      });

      const pluginPath = result.pluginPath;
      const manifest = JSON.parse(await fs.readFile(path.join(pluginPath, 'plugin.json'), 'utf-8'));

      expect(manifest.hooks).toBeUndefined();
      await expect(fs.access(path.join(pluginPath, 'hooks', 'hooks.json'))).rejects.toThrow();
      await expectOfficialSkills(path.join(pluginPath, 'skills'));
      expect(JSON.parse(await fs.readFile(path.join(pluginPath, '.mcp.json'), 'utf-8')).mcpServers.memorix).toMatchObject({
        command: 'memorix',
        args: ['serve', '--mode', 'lite'],
      });
    } finally {
      await cleanup(tmpDir);
    }
  });

  it('rewrites bundled plugin MCP from stdio to HTTP', async () => {
    const tmpDir = makeTmpDir();
    try {
      const mcpPath = path.join(tmpDir, '.mcp.json');
      const extensionPath = path.join(tmpDir, 'gemini-extension.json');
      await fs.writeFile(mcpPath, JSON.stringify({
        mcpServers: {
          memorix: { command: 'memorix', args: ['serve', '--mode', 'lite'], alwaysLoad: true },
          other: { command: 'keep-me', args: [] },
        },
      }, null, 2), 'utf-8');
      await fs.writeFile(extensionPath, JSON.stringify({
        name: 'memorix',
        mcpServers: {
          memorix: { type: 'stdio', command: 'memorix', args: ['serve', '--mode', 'lite'] },
        },
        contextFileName: 'GEMINI.md',
      }, null, 2), 'utf-8');

      const rewritten = await rewriteBundledMemorixMcpToHttp(tmpDir);
      const mcp = JSON.parse(await fs.readFile(mcpPath, 'utf-8'));
      const extension = JSON.parse(await fs.readFile(extensionPath, 'utf-8'));

      expect(rewritten).toEqual(expect.arrayContaining([mcpPath, extensionPath]));
      expect(mcp.mcpServers.memorix).toEqual({
        url: 'http://localhost:3211/mcp',
        alwaysLoad: true,
      });
      expect(mcp.mcpServers.other).toEqual({ command: 'keep-me', args: [] });
      expect(extension).toMatchObject({
        name: 'memorix',
        contextFileName: 'GEMINI.md',
        mcpServers: {
          memorix: { type: 'http', url: 'http://localhost:3211/mcp' },
        },
      });
      expect(extension.mcpServers.memorix.command).toBeUndefined();
    } finally {
      await cleanup(tmpDir);
    }
  });

  it('rewrites installed Claude plugin MCP to HTTP when setup uses --mcp http', async () => {
    const tmpDir = makeTmpDir();
    const originalHome = process.env.HOME;
    const originalUserProfile = process.env.USERPROFILE;
    const originalCwd = process.cwd();
    try {
      process.env.HOME = tmpDir;
      process.env.USERPROFILE = tmpDir;
      process.chdir(tmpDir);
      const plan = buildSetupPlan({ agent: 'claude', mcp: 'http', global: true });
      await installAgentSetup('claude', plan, true);

      const mcpPath = path.join(
        tmpDir,
        '.claude',
        'plugins',
        'marketplaces',
        'memorix-local',
        'plugins',
        'memorix',
        '.mcp.json',
      );
      const mcp = JSON.parse(await fs.readFile(mcpPath, 'utf-8'));
      expect(mcp.mcpServers.memorix).toEqual({
        type: 'http',
        url: 'http://localhost:3211/mcp',
        alwaysLoad: true,
      });
      const cachedMcpPath = path.join(
        tmpDir,
        '.claude',
        'plugins',
        'cache',
        'memorix-local',
        'memorix',
        getCliVersion(),
        '.mcp.json',
      );
      const cachedMcp = await fs.readFile(cachedMcpPath, 'utf-8').catch(() => null);
      if (cachedMcp) {
        expect(JSON.parse(cachedMcp).mcpServers.memorix).toEqual({
          type: 'http',
          url: 'http://localhost:3211/mcp',
          alwaysLoad: true,
        });
      }
      // A real Claude CLI may create its own user config while registering the
      // local marketplace. Memorix must not add a second standalone MCP entry.
      const claudeConfig = await fs.readFile(path.join(tmpDir, '.claude.json'), 'utf8').catch(() => null);
      if (claudeConfig) {
        expect(JSON.parse(claudeConfig)).not.toHaveProperty('mcpServers.memorix');
      }
    } finally {
      process.chdir(originalCwd);
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = originalUserProfile;
      await cleanup(tmpDir);
    }
  });

  it('writes [hooks] host_timeout_seconds into bundled and generated hook entries', async () => {
    const tmpDir = makeTmpDir();
    const saved = Object.fromEntries(
      ['HOME', 'USERPROFILE', 'GROK_HOME', 'MEMORIX_AUDIT_FILE'].map((key) => [key, process.env[key]]),
    );
    const originalCwd = process.cwd();
    const timeouts = async (...segments: string[]) => {
      const text = await fs.readFile(path.join(tmpDir, ...segments), 'utf-8');
      return new Set([...text.matchAll(/"timeout(?:Sec)?": (\d+)/g)].map((match) => Number(match[1])));
    };
    try {
      process.env.HOME = tmpDir;
      process.env.USERPROFILE = tmpDir;
      process.env.GROK_HOME = path.join(tmpDir, '.grok');
      process.env.MEMORIX_AUDIT_FILE = path.join(tmpDir, 'audit.json');
      await fs.mkdir(path.join(tmpDir, '.memorix'));
      await fs.writeFile(path.join(tmpDir, '.memorix', 'config.toml'), '[hooks]\nhost_timeout_seconds = 45\n', 'utf-8');
      await fs.mkdir(path.join(tmpDir, '.grok', 'hooks'), { recursive: true });
      await fs.writeFile(path.join(tmpDir, '.grok', 'hooks', 'memorix.json'), JSON.stringify({
        hooks: { Stop: [{ hooks: [{ type: 'command', command: 'other-tool', timeout: 7 }] }] },
      }), 'utf-8');
      process.chdir(tmpDir);

      for (const agent of ['claude', 'copilot', 'antigravity', 'grok'] as const) {
        await installAgentSetup(agent, buildSetupPlan({ agent, global: true }), true);
      }

      const claudePlugin = ['.claude', 'plugins', 'marketplaces', 'memorix-local', 'plugins', 'memorix'];
      expect(await timeouts(...claudePlugin, 'hooks', 'hooks.json')).toEqual(new Set([45]));
      expect(await timeouts('.copilot', 'plugins', 'local', 'memorix', 'hooks', 'hooks.json')).toEqual(new Set([45]));
      expect(await timeouts('.gemini', 'config', 'plugins', 'memorix', 'hooks.json')).toEqual(new Set([45]));
      expect(await timeouts('.grok', 'hooks', 'memorix.json')).toEqual(new Set([45, 7]));
    } finally {
      process.chdir(originalCwd);
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await cleanup(tmpDir);
    }
  });

  it('uses the global listener port when mcp_url is omitted', async () => {
    const dir = makeTmpDir();
    const originalHome = process.env.HOME;
    const originalProfile = process.env.USERPROFILE;
    try {
      process.env.HOME = process.env.USERPROFILE = dir;
      await fs.mkdir(path.join(dir, '.memorix'));
      await fs.writeFile(path.join(dir, '.memorix/config.toml'), '[server]\nport = 4432\n');
      const { buildMemorixServer } = await import('../../src/cli/commands/setup.js');
      expect(buildMemorixServer('http').url).toBe('http://localhost:4432/mcp');
    } finally {
      if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
      if (originalProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = originalProfile;
      await cleanup(dir);
    }
  });

  it('uses [server] transport and mcp_url from the global config when --mcp is omitted', async () => {
    const tmpDir = makeTmpDir();
    const originalHome = process.env.HOME;
    const originalUserProfile = process.env.USERPROFILE;
    const originalCwd = process.cwd();
    const mcpUrl = 'http://127.0.0.1:4321/mcp';
    const runSetup = (args: Record<string, unknown>) =>
      setupCommand.run?.({ args: { global: true, ...args }, rawArgs: [], cmd: setupCommand } as any);
    const readServer = async (...segments: string[]) =>
      JSON.parse(await fs.readFile(path.join(tmpDir, ...segments), 'utf-8')).mcpServers.memorix;
    try {
      process.env.HOME = tmpDir;
      process.env.USERPROFILE = tmpDir;
      await fs.mkdir(path.join(tmpDir, '.memorix'));
      await fs.writeFile(
        path.join(tmpDir, '.memorix', 'config.toml'),
        `[server]\ntransport = "http"\nmcp_url = "${mcpUrl}"\n`,
        'utf-8',
      );
      process.chdir(tmpDir);

      await runSetup({ agent: 'cursor' });
      await runSetup({ agent: 'antigravity' });
      expect((await readServer('.cursor', 'mcp.json')).url).toBe(mcpUrl);
      expect(await readServer('.gemini', 'config', 'plugins', 'memorix', 'mcp_config.json')).toEqual({ url: mcpUrl });

      await runSetup({ agent: 'cursor', mcp: 'stdio' });
      expect((await readServer('.cursor', 'mcp.json')).command).toBe('memorix');
    } finally {
      process.chdir(originalCwd);
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = originalUserProfile;
      await cleanup(tmpDir);
    }
  });

  it('writes type "http" for Claude and CodeBuddy plugin .mcp.json while keeping other formats unchanged', async () => {
    const tmpDir = makeTmpDir();
    try {
      const claudePlugin = await installPluginPackage({ agent: 'claude', homeDir: tmpDir });
      await rewriteBundledMemorixMcpToHttp(claudePlugin.pluginPath);
      const claudeMcp = JSON.parse(await fs.readFile(path.join(claudePlugin.pluginPath, '.mcp.json'), 'utf-8'));
      expect(claudeMcp.mcpServers.memorix).toEqual({
        type: 'http',
        url: 'http://localhost:3211/mcp',
        alwaysLoad: true,
      });

      const codebuddyRoot = path.join(tmpDir, 'codebuddy-without-type');
      await fs.mkdir(path.join(codebuddyRoot, '.codebuddy-plugin'), { recursive: true });
      await fs.writeFile(path.join(codebuddyRoot, '.codebuddy-plugin', 'plugin.json'), '{"name":"memorix"}\n', 'utf-8');
      await fs.writeFile(
        path.join(codebuddyRoot, '.mcp.json'),
        JSON.stringify({
          mcpServers: {
            memorix: { command: 'memorix', args: ['serve', '--mode', 'lite'] },
          },
        }, null, 2),
        'utf-8',
      );
      await rewriteBundledMemorixMcpToHttp(codebuddyRoot);
      const codebuddyMcp = JSON.parse(await fs.readFile(path.join(codebuddyRoot, '.mcp.json'), 'utf-8'));
      expect(codebuddyMcp.mcpServers.memorix).toEqual({
        type: 'http',
        url: 'http://localhost:3211/mcp',
      });

      const codebuddyExplicit = path.join(tmpDir, 'codebuddy-explicit');
      await fs.mkdir(codebuddyExplicit, { recursive: true });
      await fs.writeFile(
        path.join(codebuddyExplicit, '.mcp.json'),
        JSON.stringify({
          mcpServers: {
            memorix: { command: 'memorix', args: ['serve', '--mode', 'lite'] },
          },
        }, null, 2),
        'utf-8',
      );
      await rewriteBundledMemorixMcpToHttp(codebuddyExplicit, { agent: 'codebuddy' });
      const codebuddyExplicitMcp = JSON.parse(await fs.readFile(path.join(codebuddyExplicit, '.mcp.json'), 'utf-8'));
      expect(codebuddyExplicitMcp.mcpServers.memorix).toEqual({
        type: 'http',
        url: 'http://localhost:3211/mcp',
      });

      const codexPlugin = await installPluginPackage({ agent: 'codex', homeDir: tmpDir });
      await rewriteBundledMemorixMcpToHttp(codexPlugin.pluginPath, { agent: 'codex' });
      const codexMcp = JSON.parse(await fs.readFile(path.join(codexPlugin.pluginPath, '.mcp.json'), 'utf-8'));
      expect(codexMcp.mcpServers.memorix).toEqual({
        url: 'http://localhost:3211/mcp',
      });

      const geminiExt = await prepareGeminiExtensionPackage({ homeDir: tmpDir });
      expect(await fs.readdir(path.join(geminiExt.extensionPath, 'skills'))).toHaveLength(7);
      await rewriteBundledMemorixMcpToHttp(geminiExt.extensionPath, { agent: 'gemini-cli' });
      const geminiMcp = JSON.parse(await fs.readFile(path.join(geminiExt.extensionPath, 'gemini-extension.json'), 'utf-8'));
      expect(geminiMcp.mcpServers.memorix).toEqual({
        url: 'http://localhost:3211/mcp',
      });

      const openclawBundle = await installOpenClawBundlePackage({ homeDir: tmpDir });
      await rewriteBundledMemorixMcpToHttp(openclawBundle.bundlePath, { agent: 'openclaw' });
      const openclawMcp = JSON.parse(await fs.readFile(path.join(openclawBundle.bundlePath, '.mcp.json'), 'utf-8'));
      expect(openclawMcp.mcpServers.memorix).toEqual({
        url: 'http://localhost:3211/mcp',
      });

      const antigravityPlugin = await installAntigravityPluginPackage({ homeDir: tmpDir });
      await rewriteBundledMemorixMcpToHttp(antigravityPlugin.pluginPath, { agent: 'antigravity' });
      const antigravityMcp = JSON.parse(await fs.readFile(path.join(antigravityPlugin.pluginPath, 'mcp_config.json'), 'utf-8'));
      expect(antigravityMcp.mcpServers.memorix).toEqual({
        url: 'http://localhost:3211/mcp',
      });
    } finally {
      await cleanup(tmpDir);
    }
  });

});

describe('Codex legacy integration migration', () => {
  it('requires the exact Personal marketplace plugin to be enabled before migration', () => {
    expect(parseCodexPluginState(JSON.stringify({
      installed: [{ pluginId: 'memorix@personal', installed: true, enabled: true }],
    }))).toBe('ready');
    expect(parseCodexPluginState(JSON.stringify({
      installed: [{ pluginId: 'memorix@personal', installed: true, enabled: false }],
    }))).toBe('disabled');
    expect(parseCodexPluginState(JSON.stringify({
      installed: [{ pluginId: 'memorix@other', installed: true, enabled: true }],
    }))).toBe('missing');
    expect(parseCodexPluginState(`warning from Codex\n${JSON.stringify({
      installed: [{ pluginId: 'memorix@personal', installed: true, enabled: true }],
    })}`)).toBe('ready');
    expect(parseCodexPluginState('not json')).toBe('unknown');
  });

  it('removes only Memorix-owned legacy MCP, hooks, and plugin files', async () => {
    const tmpDir = makeTmpDir();
    const homeDir = path.join(tmpDir, 'home');
    const projectRoot = path.join(tmpDir, 'project');
    try {
      const configPath = path.join(homeDir, '.codex', 'config.toml');
      const hooksPath = path.join(projectRoot, '.codex', 'hooks.json');
      const legacyPluginPath = path.join(homeDir, '.codex', 'plugins', 'memorix');
      const canonicalPluginPath = path.join(homeDir, 'plugins', 'memorix');
      await fs.mkdir(path.dirname(configPath), { recursive: true });
      await fs.mkdir(path.dirname(hooksPath), { recursive: true });
      await fs.mkdir(path.join(legacyPluginPath, '.codex-plugin'), { recursive: true });
      await fs.mkdir(canonicalPluginPath, { recursive: true });
      await fs.writeFile(configPath, [
        '[mcp_servers.other]',
        'command = "other"',
        'args = []',
        '',
        '[mcp_servers.memorix]',
        'command = "node"',
        'args = ["e:/projects/memorix/dist/cli/index.js", "serve"]',
        '',
      ].join('\n'), 'utf-8');
      await fs.writeFile(hooksPath, JSON.stringify({
        hooks: {
          SessionStart: [{ type: 'command', command: 'memorix hook' }],
          Stop: [{ type: 'command', command: 'memorix hook' }],
        },
      }), 'utf-8');
      await fs.writeFile(path.join(legacyPluginPath, '.codex-plugin', 'plugin.json'), JSON.stringify({
        name: 'memorix',
        repository: 'https://github.com/AVIDS2/memorix',
      }), 'utf-8');

      const result = await migrateLegacyCodexIntegration({ homeDir, projectRoot });
      const config = await fs.readFile(configPath, 'utf-8');

      expect(result).toEqual({ mcp: 'removed', projectHooks: 'removed', pluginFolder: 'removed' });
      expect(config).toContain('[mcp_servers.other]');
      expect(config).not.toContain('[mcp_servers.memorix]');
      await expect(fs.access(hooksPath)).rejects.toThrow();
      await expect(fs.access(legacyPluginPath)).rejects.toThrow();
      await expect(fs.access(canonicalPluginPath)).resolves.toBeUndefined();
    } finally {
      await cleanup(tmpDir);
    }
  });

  it('preserves Codex entries that contain user customization or foreign hooks', async () => {
    const tmpDir = makeTmpDir();
    const homeDir = path.join(tmpDir, 'home');
    const projectRoot = path.join(tmpDir, 'project');
    try {
      const configPath = path.join(homeDir, '.codex', 'config.toml');
      const hooksPath = path.join(projectRoot, '.codex', 'hooks.json');
      await fs.mkdir(path.dirname(configPath), { recursive: true });
      await fs.mkdir(path.dirname(hooksPath), { recursive: true });
      await fs.writeFile(configPath, [
        '[mcp_servers.memorix]',
        'command = "memorix"',
        'args = ["serve"]',
        '',
        '[mcp_servers.memorix.env]',
        'MEMORIX_MODE = "team"',
        '',
      ].join('\n'), 'utf-8');
      await fs.writeFile(hooksPath, JSON.stringify({
        hooks: {
          SessionStart: [{ type: 'command', command: 'memorix hook' }],
          Stop: [{ type: 'command', command: 'other-agent hook' }],
        },
      }), 'utf-8');

      const result = await migrateLegacyCodexIntegration({ homeDir, projectRoot });

      expect(result.mcp).toBe('preserved');
      expect(result.projectHooks).toBe('preserved');
      await expect(fs.readFile(configPath, 'utf-8')).resolves.toContain('MEMORIX_MODE');
      await expect(fs.readFile(hooksPath, 'utf-8')).resolves.toContain('other-agent hook');
    } finally {
      await cleanup(tmpDir);
    }
  });

  it('preserves an all-Memorix legacy hooks file when the user added hook options', async () => {
    const tmpDir = makeTmpDir();
    const homeDir = path.join(tmpDir, 'home');
    const projectRoot = path.join(tmpDir, 'project');
    try {
      const hooksPath = path.join(projectRoot, '.codex', 'hooks.json');
      await fs.mkdir(path.dirname(hooksPath), { recursive: true });
      await fs.writeFile(hooksPath, JSON.stringify({
        hooks: {
          SessionStart: [{ type: 'command', command: 'memorix hook', timeout: 10 }],
        },
      }), 'utf-8');

      const result = await migrateLegacyCodexIntegration({ homeDir, projectRoot });

      expect(result.projectHooks).toBe('preserved');
      await expect(fs.readFile(hooksPath, 'utf-8')).resolves.toContain('"timeout":10');
    } finally {
      await cleanup(tmpDir);
    }
  });
});

describe('extension package installer', () => {
  it('installs the Antigravity plugin package into the official plugin folder', async () => {
    const tmpDir = makeTmpDir();
    try {
      const result = await installAntigravityPluginPackage({
        homeDir: tmpDir,
        global: true,
      });
      const pluginPath = path.join(tmpDir, '.gemini', 'config', 'plugins', 'memorix');
      const hooks = JSON.parse(await fs.readFile(path.join(pluginPath, 'hooks.json'), 'utf-8'));

      expect(result.pluginPath).toBe(pluginPath);
      expect(JSON.parse(await fs.readFile(path.join(pluginPath, 'plugin.json'), 'utf-8'))).toMatchObject({
        name: 'memorix',
      });
      expect(JSON.parse(await fs.readFile(path.join(pluginPath, 'mcp_config.json'), 'utf-8')).mcpServers.memorix).toMatchObject({
        command: 'memorix',
        args: ['serve', '--mode', 'lite'],
      });
      expect(hooks.memorix.PreInvocation[0].command).toContain('--event PreInvocation');
      expect(hooks.memorix.PreInvocation[0].command).toContain('memorix-hook');
      if (process.platform === 'win32') {
        expect(hooks.memorix.PreInvocation[0].command).toContain('memorix-hook.cmd');
      }
      expect(hooks.memorix.PreToolUse[0].hooks[0].command).toContain('--event PreToolUse');
      const rules = await fs.readFile(path.join(pluginPath, 'rules', 'memorix.md'), 'utf-8');
      expect(rules).toContain('memorix_search');
      expect(rules).toContain('memorix_evidence');
      expect(rules).toContain('memorix_feedback');
      expect(rules).toContain('memorix_media');
      await expectOfficialSkills(path.join(pluginPath, 'skills'));
    } finally {
      await cleanup(tmpDir);
    }
  });

  it('installs the Antigravity plugin package into the workspace plugin folder', async () => {
    const tmpDir = makeTmpDir();
    try {
      const result = await installAntigravityPluginPackage({
        projectRoot: tmpDir,
        global: false,
        includeHooks: false,
      });
      const pluginPath = path.join(tmpDir, '.agents', 'plugins', 'memorix');

      expect(result.pluginPath).toBe(pluginPath);
      await expect(fs.access(path.join(pluginPath, 'hooks.json'))).rejects.toThrow();
      await expectOfficialSkills(path.join(pluginPath, 'skills'));
    } finally {
      await cleanup(tmpDir);
    }
  });

  it('stages the optional Gemini extension outside the host integrity directory', async () => {
    const tmpDir = makeTmpDir();
    try {
      const result = await prepareGeminiExtensionPackage({
        homeDir: tmpDir,
      });

      const extensionPath = path.join(tmpDir, '.memorix', 'packages', 'gemini', 'memorix');
      expect(fsSync.existsSync(path.join(tmpDir, '.gemini', 'extensions'))).toBe(false);
      const manifest = path.join(extensionPath, 'gemini-extension.json');
      const contextFile = path.join(extensionPath, 'GEMINI.md');

      expect(result.extensionPath).toBe(extensionPath);
      expect(JSON.parse(await fs.readFile(manifest, 'utf-8'))).toMatchObject({
        name: 'memorix',
        contextFileName: 'GEMINI.md',
      });
      expect(await fs.readFile(contextFile, 'utf-8')).toContain('Memorix');
      expect(await fs.readFile(contextFile, 'utf-8')).toContain('memorix_evidence');
      expect(await fs.readFile(contextFile, 'utf-8')).toContain('memorix_feedback');
      expect(await fs.readFile(contextFile, 'utf-8')).toContain('memorix_media');
    } finally {
      await cleanup(tmpDir);
    }
  });

  it('installs the Pi coding-agent package template', async () => {
    const tmpDir = makeTmpDir();
    try {
      const packageDir = path.join(tmpDir, 'memorix-pi-package');
      const result = await installPiPackage({ packageDir });

      const manifest = path.join(packageDir, 'package.json');
      const extension = path.join(packageDir, 'extensions', 'memorix.js');
      const skill = path.join(packageDir, 'skills', 'memorix-memory', 'SKILL.md');
      const skillsRoot = path.join(packageDir, 'skills');

      expect(result.packagePath).toBe(packageDir);
      expect(JSON.parse(await fs.readFile(manifest, 'utf-8'))).toMatchObject({
        name: 'memorix-pi-package',
        pi: {
          extensions: ['./extensions'],
          skills: ['./skills'],
        },
      });
      expect(await fs.readFile(extension, 'utf-8')).toContain("hook_event_name: 'pi.tool_result'");
      expect(await fs.readFile(skill, 'utf-8')).toContain('name: memorix-memory');
      await expectOfficialSkills(skillsRoot);
    } finally {
      await cleanup(tmpDir);
    }
  });

  it('installs the OpenClaw-compatible bundle package', async () => {
    const tmpDir = makeTmpDir();
    try {
      const result = await installOpenClawBundlePackage({ homeDir: tmpDir });
      const bundlePath = path.join(tmpDir, '.openclaw', 'extensions', 'memorix');
      const manifest = JSON.parse(await fs.readFile(path.join(bundlePath, '.codex-plugin', 'plugin.json'), 'utf-8'));
      const hookMetadata = await fs.readFile(path.join(bundlePath, 'hooks', 'memorix', 'HOOK.md'), 'utf-8');
      const hookHandler = await fs.readFile(path.join(bundlePath, 'hooks', 'memorix', 'handler.ts'), 'utf-8');

      expect(result.bundlePath).toBe(bundlePath);
      expect(manifest.name).toBe('memorix');
      expect(manifest.interface.capabilities).toContain('Hooks');
      expect(hookMetadata).toContain('name: memorix');
      expect(hookMetadata).toContain('agent:bootstrap');
      expect(hookHandler).toContain("memorix-hook --agent openclaw");
      await expectOfficialSkills(path.join(bundlePath, 'skills'));
      expect(JSON.parse(await fs.readFile(path.join(bundlePath, '.mcp.json'), 'utf-8')).mcpServers.memorix).toMatchObject({
        command: 'memorix',
        args: ['serve', '--mode', 'lite'],
      });
    } finally {
      await cleanup(tmpDir);
    }
  });

  it('can install the OpenClaw-compatible bundle without hook capture files', async () => {
    const tmpDir = makeTmpDir();
    try {
      const result = await installOpenClawBundlePackage({ homeDir: tmpDir, includeHooks: false });
      const manifest = JSON.parse(await fs.readFile(path.join(result.bundlePath, '.codex-plugin', 'plugin.json'), 'utf-8'));

      expect(manifest.interface.capabilities).not.toContain('Hooks');
      await expect(fs.access(path.join(result.bundlePath, 'hooks'))).rejects.toThrow();
      await expectOfficialSkills(path.join(result.bundlePath, 'skills'));
    } finally {
      await cleanup(tmpDir);
    }
  });

  it('installs the Hermes plugin package and enables it in config.yaml', async () => {
    const tmpDir = makeTmpDir();
    try {
      const result = await installHermesPluginPackage({ homeDir: tmpDir });
      const pluginPath = path.join(tmpDir, '.hermes', 'plugins', 'memorix');
      const manifest = await fs.readFile(path.join(pluginPath, 'plugin.yaml'), 'utf-8');
      const pluginCode = await fs.readFile(path.join(pluginPath, '__init__.py'), 'utf-8');
      const config = await fs.readFile(path.join(tmpDir, '.hermes', 'config.yaml'), 'utf-8');

      expect(result.pluginPath).toBe(pluginPath);
      expect(manifest).toContain('name: memorix');
      expect(manifest).toContain('provides_hooks:');
      expect(pluginCode).toContain('ctx.register_hook("pre_llm_call"');
      expect(pluginCode).toContain('ctx.register_command("memorix"');
      expect(pluginCode).toContain('ctx.register_cli_command("memorix"');
      expect(pluginCode).toContain('ctx.register_skill(child.name, skill_path)');
      expect(pluginCode).not.toContain('skill_path.read_text');
      expect(manifest).toContain('  - memorix-troubleshooting');
      expect(config).toContain('enabled:');
      expect(config).toContain('- memorix');
      await expectOfficialSkills(path.join(pluginPath, 'skills'));
    } finally {
      await cleanup(tmpDir);
    }
  });

  it('installs the Oh-my-Pi extension package template with omp manifest fields', async () => {
    const tmpDir = makeTmpDir();
    try {
      const packageDir = path.join(tmpDir, 'memorix-omp-package');
      const result = await installOmpPackage({ packageDir });
      const manifest = JSON.parse(await fs.readFile(path.join(packageDir, 'package.json'), 'utf-8'));
      const extension = await fs.readFile(path.join(packageDir, 'extensions', 'memorix.js'), 'utf-8');

      expect(result.packagePath).toBe(packageDir);
      expect(manifest).toMatchObject({
        name: 'memorix-omp-package',
        omp: {
          extensions: ['./extensions/memorix.js'],
        },
      });
      expect(extension).toContain("hook_event_name: 'omp.tool_result'");
      expect(extension).toContain("pi.registerCommand('memorix'");
      await expectOfficialSkills(path.join(packageDir, 'skills'));
    } finally {
      await cleanup(tmpDir);
    }
  });

  it('uses the Pi user package directory for global setup', async () => {
    const tmpDir = makeTmpDir();
    try {
      const result = await installPiPackage({ homeDir: tmpDir, global: true });
      const packageDir = path.join(tmpDir, '.pi', 'agent', 'packages', 'memorix');

      expect(result.packagePath).toBe(packageDir);
      expect(result.installHint).toContain('pi install');
      expect(result.installHint).not.toContain(' -l ');
      expect(JSON.parse(await fs.readFile(path.join(packageDir, 'package.json'), 'utf-8')).name).toBe('memorix-pi-package');
      await expectOfficialSkills(path.join(packageDir, 'skills'));
    } finally {
      await cleanup(tmpDir);
    }
  });
});

describe('setup MCP config installer', () => {
  it('writes Claude stdio MCP config with official eager tool loading', async () => {
    const tmpDir = makeTmpDir();
    try {
      const result = await installMcpConfig({ agent: 'claude', projectRoot: tmpDir, mcp: 'stdio' });
      const config = JSON.parse(await fs.readFile(result.configPath, 'utf-8'));

      expect(result.configPath).toBe(path.join(tmpDir, '.mcp.json'));
      expect(config.mcpServers.memorix).toMatchObject({
        command: 'memorix',
        args: ['serve', '--mode', 'lite'],
        alwaysLoad: true,
      });
    } finally {
      await cleanup(tmpDir);
    }
  });

  it('writes Cursor stdio MCP config without removing existing servers', async () => {
    const tmpDir = makeTmpDir();
    try {
      const configPath = path.join(tmpDir, '.cursor', 'mcp.json');
      await fs.mkdir(path.dirname(configPath), { recursive: true });
      await fs.writeFile(
        configPath,
        JSON.stringify({ mcpServers: { context7: { command: 'context7', args: [] } } }, null, 2),
        'utf-8',
      );

      const result = await installMcpConfig({ agent: 'cursor', projectRoot: tmpDir, mcp: 'stdio' });
      const config = JSON.parse(await fs.readFile(result.configPath, 'utf-8'));

      expect(result.configPath).toBe(configPath);
      expect(config.mcpServers.context7.command).toBe('context7');
      expect(config.mcpServers.memorix).toMatchObject({ command: 'memorix', args: ['serve', '--mode', 'lite'] });
    } finally {
      await cleanup(tmpDir);
    }
  });

  it('writes OpenCode local MCP config in opencode.json', async () => {
    const tmpDir = makeTmpDir();
    try {
      const result = await installMcpConfig({ agent: 'opencode', projectRoot: tmpDir, mcp: 'stdio' });
      const config = JSON.parse(await fs.readFile(result.configPath, 'utf-8'));

      expect(result.configPath).toBe(path.join(tmpDir, 'opencode.json'));
      expect(config.mcp.memorix).toMatchObject({
        type: 'local',
        command: ['memorix', 'serve', '--mode', 'lite'],
      });
    } finally {
      await cleanup(tmpDir);
    }
  });

  it('refuses to overwrite an existing JSON MCP config it cannot parse', async () => {
    const tmpDir = makeTmpDir();
    try {
      const configPath = path.join(tmpDir, 'opencode.json');
      const original = '{\n  // my settings\n  "theme": "dark",\n  "mcp": {},\n}\n';
      await fs.writeFile(configPath, original, 'utf-8');

      await expect(
        installMcpConfig({ agent: 'opencode', projectRoot: tmpDir, mcp: 'stdio' }),
      ).rejects.toThrow(/Refusing to overwrite/);

      expect(await fs.readFile(configPath, 'utf-8')).toBe(original);
    } finally {
      await cleanup(tmpDir);
    }
  });

  it('replaces only the Codex memorix TOML block', async () => {
    const tmpDir = makeTmpDir();
    try {
      const configPath = path.join(tmpDir, '.codex', 'config.toml');
      await fs.mkdir(path.dirname(configPath), { recursive: true });
      await fs.writeFile(
        configPath,
        [
          '[mcp_servers.other]',
          'command = "other"',
          'args = []',
          '',
          '[mcp_servers.memorix]',
          'command = "old"',
          'args = ["old"]',
          '',
        ].join('\n'),
        'utf-8',
      );

      const result = await installMcpConfig({ agent: 'codex', projectRoot: tmpDir, mcp: 'stdio' });
      const content = await fs.readFile(result.configPath, 'utf-8');

      expect(result.configPath).toBe(configPath);
      expect(content).toContain('[mcp_servers.other]');
      expect(content).toContain('command = "other"');
      expect(content).toContain('[mcp_servers.memorix]');
      expect(content).toContain('command = "memorix"');
      expect(content).toContain('args = ["serve", "--mode", "lite"]');
      expect(content).not.toContain('command = "old"');
    } finally {
      await cleanup(tmpDir);
    }
  });

  it('writes Grok HTTP MCP into config.toml', async () => {
    const tmpDir = makeTmpDir();
    const originalHome = process.env.HOME;
    const originalUserProfile = process.env.USERPROFILE;
    const originalGrokHome = process.env.GROK_HOME;
    try {
      process.env.HOME = tmpDir;
      process.env.USERPROFILE = tmpDir;
      delete process.env.GROK_HOME;

      const result = await installMcpConfig({ agent: 'grok', mcp: 'http', global: true });
      const content = await fs.readFile(result.configPath, 'utf-8');

      expect(result.configPath).toBe(path.join(tmpDir, '.grok', 'config.toml'));
      expect(content).toContain('[mcp_servers.memorix]');
      expect(content).toContain('url = "http://localhost:3211/mcp"');
      expect(content).not.toContain('command = "memorix"');
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = originalUserProfile;
      if (originalGrokHome === undefined) delete process.env.GROK_HOME;
      else process.env.GROK_HOME = originalGrokHome;
      await cleanup(tmpDir);
    }
  });

  it('honors GROK_HOME when writing Grok HTTP MCP', async () => {
    const tmpDir = makeTmpDir();
    const grokHome = path.join(tmpDir, 'custom-grok');
    const originalGrokHome = process.env.GROK_HOME;
    try {
      process.env.GROK_HOME = grokHome;
      const result = await installMcpConfig({ agent: 'grok', mcp: 'http', global: true });
      expect(result.configPath).toBe(path.join(grokHome, 'config.toml'));
      expect(await fs.readFile(result.configPath, 'utf-8')).toContain('url = "http://localhost:3211/mcp"');
    } finally {
      if (originalGrokHome === undefined) delete process.env.GROK_HOME;
      else process.env.GROK_HOME = originalGrokHome;
      await cleanup(tmpDir);
    }
  });

  it('writes Grok HTTP MCP to user config even without --global', async () => {
    const tmpDir = makeTmpDir();
    const originalHome = process.env.HOME;
    const originalUserProfile = process.env.USERPROFILE;
    const originalGrokHome = process.env.GROK_HOME;
    try {
      process.env.HOME = tmpDir;
      process.env.USERPROFILE = tmpDir;
      delete process.env.GROK_HOME;
      const projectRoot = path.join(tmpDir, 'repo');
      await fs.mkdir(projectRoot, { recursive: true });

      const result = await installMcpConfig({
        agent: 'grok',
        mcp: 'http',
        global: false,
        projectRoot,
      });

      expect(result.configPath).toBe(path.join(tmpDir, '.grok', 'config.toml'));
      await expect(fs.access(path.join(projectRoot, '.grok', 'config.toml'))).rejects.toThrow();
      expect(await fs.readFile(result.configPath, 'utf-8')).toContain('url = "http://localhost:3211/mcp"');
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = originalUserProfile;
      if (originalGrokHome === undefined) delete process.env.GROK_HOME;
      else process.env.GROK_HOME = originalGrokHome;
      await cleanup(tmpDir);
    }
  });

  it('migrates only the legacy Codex source-path MCP server after plugin setup', async () => {
    const tmpDir = makeTmpDir();
    try {
      const configPath = path.join(tmpDir, 'config.toml');
      await fs.writeFile(
        configPath,
        [
          '[mcp_servers.other]',
          'command = "other"',
          'args = []',
          '',
          '[mcp_servers.memorix]',
          'command = "node"',
          'args = ["E:/work/memorix/dist/cli/index.js", "serve"]',
          '',
        ].join('\n'),
        'utf-8',
      );

      const result = await removeLegacyCodexMemorixMcpConfig(configPath);
      const content = await fs.readFile(configPath, 'utf-8');

      expect(result).toMatchObject({ configPath, removed: true });
      expect(content).toContain('[mcp_servers.other]');
      expect(content).not.toContain('[mcp_servers.memorix]');
    } finally {
      await cleanup(tmpDir);
    }
  });

  it('does not remove a user-managed Codex memorix MCP server', async () => {
    const tmpDir = makeTmpDir();
    try {
      const configPath = path.join(tmpDir, 'config.toml');
      const customConfig = [
        '[mcp_servers.memorix]',
        'command = "node"',
        'args = ["C:/tools/custom-memorix-server.js", "serve"]',
        '',
        '[mcp_servers.memorix.env]',
        'MEMORIX_MODE = "team"',
        '',
      ].join('\n');
      await fs.writeFile(configPath, customConfig, 'utf-8');

      const result = await removeLegacyCodexMemorixMcpConfig(configPath);

      expect(result).toMatchObject({ configPath, removed: false });
      expect(await fs.readFile(configPath, 'utf-8')).toBe(customConfig);
    } finally {
      await cleanup(tmpDir);
    }
  });
});
