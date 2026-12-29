import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildSetupPlan, getMcpAdapter, installMcpConfig } from '../../src/cli/commands/setup.js';
import { inspectAgentIntegrations } from '../../src/cli/commands/agent-integrations.js';
import { getMCPConfigEntries } from '../../src/cli/commands/uninstall.js';
import { getSetupIntegrationRows } from '../../src/integrations/registry.js';
import { installOfficialSkillsForAgent, uninstallHooks } from '../../src/hooks/installers/index.js';

const home = vi.hoisted(() => vi.fn(() => ''));
vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(), homedir: home,
}));
let dir: string;
let root: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'memorix-clients-'));
  home.mockReturnValue(dir);
  root = join(dir, 'project');
  vi.stubEnv('COPILOT_HOME', undefined);
  vi.stubEnv('CLINE_MCP_SETTINGS_PATH', undefined);
  vi.stubEnv('DEVIN_CONFIG_HOME', undefined);
  vi.stubEnv('APPDATA', join(dir, 'Roaming'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it.each([
  ['workbuddy', false, '.workbuddy/mcp.json', 'url', undefined],
  ['workbuddy', true, '.workbuddy/mcp.json', 'url', undefined],
  ['qwen', false, '.qwen/settings.json', 'httpUrl', undefined],
  ['qwen', true, '.qwen/settings.json', 'httpUrl', undefined],
  ['devin', false, '.devin/mcp_config.json', 'serverUrl', undefined],
  ['devin', true, process.platform === 'win32' ? 'Roaming/devin/mcp_config.json' : '.config/devin/mcp_config.json', 'serverUrl', undefined],
  ['cline', true, '.cline/data/settings/cline_mcp_settings.json', 'url', 'streamableHttp'],
  ['copilot', true, '.copilot/mcp-config.json', 'url', 'http'],
  ['copilot', false, '.mcp.json', 'url', 'http'],
] as const)('merges %s global=%s, preserves user rows, changes transport and diagnoses', async (agent, global, relative, field, type) => {
  expect(getSetupIntegrationRows().some(row => row.agent === agent)).toBe(true);
  const file = join(global ? dir : root, relative);
  mkdirSync(dirname(file), { recursive: true });
  const other = { command: 'custom', env: { TEST: 'keep' } };
  writeFileSync(file, JSON.stringify({ theme: 'dark', mcpServers: { other, memorix: { tools: ['memorix_search'] } } }));
  const opts = { agent, projectRoot: root, global };
  await installMcpConfig({ ...opts, mcp: 'stdio' });
  const previous = readFileSync(file, 'utf8');
  await installMcpConfig({ ...opts, mcp: 'stdio' });
  expect(readFileSync(file, 'utf8')).toBe(previous);
  expect(JSON.parse(previous)).toMatchObject({ theme: 'dark', mcpServers: {
    other, memorix: { command: 'memorix', args: ['serve', '--mode', 'lite'], tools: ['memorix_search'] },
  } });
  const result = await inspectAgentIntegrations({ agent, projectRoot: root, scope: global ? 'global' : 'project' });
  expect(result.entries[0].mcp.status).toBe('ok');
  if (agent === 'workbuddy' && global) expect(result.entries[0].guidance.status).toBe('skipped');
  expect(getMCPConfigEntries(dir, root).some(entry => entry.path === file && entry.detected)).toBe(true);
  await installMcpConfig({ ...opts, mcp: 'http' });
  const text = readFileSync(file, 'utf8');
  const row = JSON.parse(text).mcpServers.memorix;
  expect(row[field]).toContain('/mcp');
  expect(row.command).toBeUndefined();
  expect(row.type).toBe(type);
  expect(getMcpAdapter(agent).parse(text).find(s => s.name === 'memorix')?.url).toBe(row[field]);
});

it.each(['cline', 'devin'] as const)('installs %s Skills only at the selected scope and preserves user changes', async agent => {
  vi.stubEnv('DEVIN_CONFIG_HOME', join(dir, 'custom-devin'));
  const base = join(dir, agent === 'devin' ? 'custom-devin' : '.cline', 'skills');
  const opts = { agent, global: true };
  expect(buildSetupPlan(opts)).toMatchObject({ actions: ['mcp-stdio', 'skills'], includeHooks: false, includeRules: false });
  expect(buildSetupPlan({ ...opts, mcpOnly: true }).actions).not.toContain('skills');
  expect(buildSetupPlan({ ...opts, rules: false }).actions).not.toContain('skills');
  const paths = await installOfficialSkillsForAgent(agent, dir, true);
  expect(paths).toHaveLength(7);
  expect(paths).toContain(join(base, 'memorix-memory', 'SKILL.md'));
  const custom = paths[0];
  writeFileSync(custom, 'keep');
  const unrelated = join(dir, '.memorix', 'hooks.json');
  mkdirSync(dirname(unrelated), { recursive: true });
  writeFileSync(unrelated, '{"other":true}');
  await uninstallHooks(agent, dir, true);
  expect(readFileSync(unrelated, 'utf8')).toBe('{"other":true}');
  expect(readFileSync(custom, 'utf8')).toBe('keep');
  expect(paths.slice(1).some(file => existsSync(file))).toBe(false);
});

it('never writes to Cline user settings for a project install', async () => {
  await expect(installMcpConfig({ agent: 'cline', projectRoot: root, mcp: 'stdio' })).rejects.toThrow('--global');
  expect(existsSync(join(dir, '.cline'))).toBe(false);
  expect(buildSetupPlan({ agent: 'workbuddy', global: true }).actions).toEqual(['mcp-stdio']);
});
it('refuses invalid settings instead of silently resetting the server list', async () => {
  const file = join(dir, '.workbuddy', 'mcp.json');
  mkdirSync(dirname(file));
  writeFileSync(file, '{"mcpServers":["keep"]}');
  await expect(installMcpConfig({ agent: 'workbuddy', global: true, mcp: 'stdio' })).rejects.toThrow();
  expect(readFileSync(file, 'utf8')).toBe('{"mcpServers":["keep"]}');
});

it('shares a stable root server between Claude and Copilot without changing hooks', async () => {
  const file = join(root, '.mcp.json');
  const hook = join(root, '.claude', 'settings.json');
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(hook, '{"hooks":{}}');
  for (const agent of ['copilot', 'claude'] as const) {
    const opts = { agent, mcp: 'stdio' as const, projectRoot: root };
    await installMcpConfig(opts);
    const content = readFileSync(file, 'utf8');
    await installMcpConfig(opts);
    expect(readFileSync(file, 'utf8')).toBe(content);
  }
  expect(JSON.parse(readFileSync(file, 'utf8')).mcpServers.memorix).toMatchObject({ alwaysLoad: true, type: 'stdio' });
  expect(readFileSync(hook, 'utf8')).toBe('{"hooks":{}}');
});
