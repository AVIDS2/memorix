/**
 * Uninstalling hooks must keep the user's own settings and hooks.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { installHooks, uninstallHooks, getProjectConfigPath, getGlobalConfigPath, getAgentRulesPath } from '../../src/hooks/installers/index.js';
import { getProjectFiles } from '../../src/audit/index.js';
import type { AgentName } from '../../src/hooks/types.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

let projectRoot: string;

beforeEach(async () => {
  projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'memorix-uninstall-'));
  process.env.MEMORIX_AUDIT_FILE = path.join(projectRoot, '.memorix', 'audit.json');
});

afterEach(async () => {
  delete process.env.MEMORIX_AUDIT_FILE;
  await fs.rm(projectRoot, { recursive: true, force: true });
});

const readJson = async (file: string) => JSON.parse(await fs.readFile(file, 'utf-8'));

async function addToConfig(file: string, settings: Record<string, unknown>, ownHooks: Record<string, unknown>) {
  const config = await readJson(file);
  for (const [event, entry] of Object.entries(ownHooks)) {
    (config.hooks[event] ??= []).push(entry);
  }
  await fs.writeFile(file, JSON.stringify({ ...config, ...settings }));
}

async function withHome(run: () => Promise<void>) {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = process.env.USERPROFILE = path.join(projectRoot, 'home');
  try {
    await run();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

describe('hooks uninstall keeps user settings', () => {
  const userSettings = { permissions: { deny: ['Read(.env)'] }, model: 'opus' };

  it('preserves user hooks on the same event when installing and reinstalling Claude hooks', async () => {
    const file = getProjectConfigPath('claude', projectRoot);
    const userStop = { matcher: 'Bash', hooks: [{ type: 'command', command: 'user-stop.sh' }] };
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ ...userSettings, hooks: { Stop: [userStop] } }));
    await fs.writeFile(path.join(projectRoot, 'CLAUDE.md'), '# Project rules\n\nKeep this text.\n');

    await installHooks('claude', projectRoot);
    await fs.appendFile(path.join(projectRoot, 'CLAUDE.md'), '\n# User addition\n\nKeep this too.\n');
    await installHooks('claude', projectRoot);

    const installed = await readJson(file);
    expect(installed.model).toBe('opus');
    expect(installed.permissions).toEqual(userSettings.permissions);
    expect(installed.hooks.Stop).toContainEqual(userStop);
    expect(installed.hooks.Stop.filter((group: { hooks?: unknown[] }) =>
      group.hooks?.some((hook) => typeof hook === 'object' && hook !== null
        && 'command' in hook && String(hook.command).includes('memorix')),
    )).toHaveLength(1);

    const rules = await fs.readFile(path.join(projectRoot, 'CLAUDE.md'), 'utf-8');
    expect(rules).toContain('# Project rules');
    expect(rules).toContain('Keep this text.');
    expect(rules).toContain('# User addition');
    expect(rules).toContain('Keep this too.');
    expect(rules.match(/^# Memorix/gm)).toHaveLength(1);

    await uninstallHooks('claude', projectRoot);
    const afterUninstall = await fs.readFile(path.join(projectRoot, 'CLAUDE.md'), 'utf-8');
    expect(afterUninstall).toContain('# Project rules');
    expect(afterUninstall).toContain('Keep this text.');
    expect(afterUninstall).toContain('# User addition');
    expect(afterUninstall).toContain('Keep this too.');
    expect(afterUninstall).not.toContain('# Memorix');
  });

  it('refuses to overwrite an invalid Claude settings file on reinstall', async () => {
    const file = getProjectConfigPath('claude', projectRoot);
    await installHooks('claude', projectRoot);
    const invalid = '{ broken user config';
    await fs.writeFile(file, invalid);

    await expect(installHooks('claude', projectRoot)).rejects.toThrow('Cannot safely update claude hook config');

    expect(await fs.readFile(file, 'utf-8')).toBe(invalid);
  });

  it.each(['cursor', 'windsurf'] as AgentName[])(
    'preserves direct user hooks and does not duplicate %s hooks on reinstall',
    async (agent) => {
      const file = getProjectConfigPath(agent, projectRoot);
      const event = agent === 'cursor' ? 'stop' : 'post_write_code';
      const userHook = { command: 'user-stop.sh' };
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, JSON.stringify({ hooks: { [event]: [userHook] } }));

      await installHooks(agent, projectRoot);
      await installHooks(agent, projectRoot);

      const hooks = (await readJson(file)).hooks;
      expect(hooks[event]).toContainEqual(userHook);
      expect(hooks[event].filter((hook: { command?: string }) => hook.command?.includes('memorix'))).toHaveLength(1);
    },
  );

  it('keeps Claude settings and the user hooks', async () => {
    const file = getProjectConfigPath('claude', projectRoot);
    await installHooks('claude', projectRoot);
    const notify = { hooks: [{ type: 'command', command: 'my-notify.sh' }] };
    const guard = { matcher: 'Bash', hooks: [{ type: 'command', command: 'guard.sh' }] };
    await addToConfig(file, userSettings, { Stop: notify, PreToolUse: guard });

    await expect(uninstallHooks('claude', projectRoot)).resolves.toBe(true);

    expect(await readJson(file)).toEqual({
      ...userSettings,
      version: 1,
      hooks: { Stop: [notify], PreToolUse: [guard] },
    });
  });

  it.each(['cursor', 'windsurf', 'copilot'] as AgentName[])('keeps the user %s hooks', async (agent) => {
    const file = getProjectConfigPath(agent, projectRoot);
    await installHooks(agent, projectRoot);
    const event = Object.keys((await readJson(file)).hooks)[0];
    const own = { command: 'mine.sh' };
    await addToConfig(file, {}, { [event]: own });

    await uninstallHooks(agent, projectRoot);

    expect((await readJson(file)).hooks).toEqual({ [event]: [own] });
  });

  it('keeps other Antigravity hooks', async () => {
    const file = getProjectConfigPath('antigravity', projectRoot);
    await installHooks('antigravity', projectRoot);
    const config = await readJson(file);
    const mine = { Stop: [{ type: 'command', command: 'mine.sh' }] };
    await fs.writeFile(file, JSON.stringify({ ...config, mine }));

    await uninstallHooks('antigravity', projectRoot);

    expect(await readJson(file)).toEqual({ version: 1, mine });
  });

  it('preserves user hooks inside the Antigravity Memorix section', async () => {
    const file = getProjectConfigPath('antigravity', projectRoot);
    await installHooks('antigravity', projectRoot);
    const config = await readJson(file);
    const userStop = [{ type: 'command', command: 'my-stop.sh' }];
    config.memorix.Stop = userStop;
    await fs.writeFile(file, JSON.stringify(config));

    await installHooks('antigravity', projectRoot);
    expect((await readJson(file)).memorix.Stop).toContainEqual(userStop[0]);

    await uninstallHooks('antigravity', projectRoot);
    expect((await readJson(file)).memorix).toEqual({ Stop: userStop });
  });

  it.each(['claude', 'cursor', 'windsurf', 'copilot', 'antigravity', 'gemini-cli'] as AgentName[])(
    'removes a %s config that only held Memorix hooks',
    async (agent) => {
      await installHooks(agent, projectRoot);
      await uninstallHooks(agent, projectRoot);
      await expect(fs.access(getProjectConfigPath(agent, projectRoot))).rejects.toThrow();
    },
  );

  it('leaves a file it cannot parse and reports failure', async () => {
    const file = getProjectConfigPath('claude', projectRoot);
    await installHooks('claude', projectRoot);
    const edited = `// mine\n${await fs.readFile(file, 'utf-8')}`;
    await fs.writeFile(file, edited);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(uninstallHooks('claude', projectRoot)).resolves.toBe(false);

    expect(await fs.readFile(file, 'utf-8')).toBe(edited);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('hooks not removed'));
    warn.mockRestore();
  });

  it('leaves the global settings alone on a project uninstall', async () => {
    await withHome(async () => {
      await installHooks('claude', projectRoot);
      await installHooks('claude', projectRoot, true);
      const file = getGlobalConfigPath('claude');
      const before = await fs.readFile(file, 'utf-8');

      await uninstallHooks('claude', projectRoot);

      expect(await fs.readFile(file, 'utf-8')).toBe(before);
    });
  });

  it('leaves a global config in place when reinstalling project hooks', async () => {
    await withHome(async () => {
      const globalFile = getGlobalConfigPath('claude');
      await installHooks('claude', projectRoot, true);
      await fs.writeFile(globalFile, JSON.stringify({ model: 'global-user-config' }));

      await installHooks('claude', projectRoot);

      expect(await readJson(globalFile)).toEqual({ model: 'global-user-config' });
    });
  });

  it('removes only the Memorix block from CLAUDE.md', async () => {
    const file = path.join(projectRoot, 'CLAUDE.md');
    const rules = '# My rules\n\n## Memorix notes\n\n- always use tabs\n';
    await fs.writeFile(file, rules);
    await installHooks('claude', projectRoot);

    await uninstallHooks('claude', projectRoot);

    expect(await fs.readFile(file, 'utf-8')).toBe(rules);
  });

  // The built CLI shares one record between folders with the same project id,
  // so write such a record by hand.
  it('keeps a nested checkout’s recorded skill on uninstall', async () => {
    await installHooks('cursor', projectRoot);
    const other = path.join(projectRoot, 'other', '.cursor', 'skills', 'memorix', 'SKILL.md');
    await fs.mkdir(path.dirname(other), { recursive: true });
    await fs.writeFile(other, 'other checkout');
    const auditFile = process.env.MEMORIX_AUDIT_FILE!;
    const audit = await readJson(auditFile);
    const [record] = Object.values(audit.projects) as Array<{ entries: unknown[] }>;
    record.entries.push({ type: 'rule', agent: 'cursor', path: other, createdAt: '2026-01-01T00:00:00.000Z' });
    await fs.writeFile(auditFile, JSON.stringify(audit));
    await uninstallHooks('cursor', projectRoot);
    expect(await fs.readFile(other, 'utf-8')).toBe('other checkout');
  });

  async function recordOtherFolderConfig(): Promise<string> {
    const other = path.join(projectRoot, 'other', '.claude', 'settings.local.json');
    await fs.mkdir(path.dirname(other), { recursive: true });
    await fs.writeFile(other, '{"model":"opus"}');
    const auditFile = process.env.MEMORIX_AUDIT_FILE!;
    const audit = await readJson(auditFile);
    const [record] = Object.values(audit.projects) as Array<{ entries: unknown[] }>;
    record.entries.push({ type: 'hook', agent: 'claude', path: other, createdAt: '2026-01-01T00:00:00.000Z' });
    await fs.writeFile(auditFile, JSON.stringify(audit));
    return other;
  }

  it('leaves a recorded config of another folder alone and says so', async () => {
    await installHooks('claude', projectRoot);
    const other = await recordOtherFolderConfig();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(uninstallHooks('claude', projectRoot)).resolves.toBe(true);

    expect(await fs.readFile(other, 'utf-8')).toBe('{"model":"opus"}');
    expect((await getProjectFiles(projectRoot)).map((entry) => entry.path)).toEqual([other]);
    expect(warn).toHaveBeenCalledWith(`[WARN] claude: hooks remain in ${other}`);
    warn.mockRestore();
  });

  it('does not report success when only another folder has hooks', async () => {
    await installHooks('claude', projectRoot);
    await recordOtherFolderConfig();
    await fs.rm(getProjectConfigPath('claude', projectRoot));
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(uninstallHooks('claude', projectRoot)).resolves.toBe(false);

    vi.restoreAllMocks();
  });

  it.each([
    ['cursor', '{"version":1,"hooks":{}}'],
    ['cursor', '{"model":"m","hooks":{"Stop":[]}}'],
    ['claude', '{"hooks":{"Stop":[{"matcher":"x","hooks":[]}]}}'],
    ['grok', '{"hooks":{}}'],
    ['qwen', '{"hooks":{"Stop":[]}}'],
  ] as Array<[AgentName, string]>)('does not touch a %s config without Memorix hooks: %s', async (agent, content) => {
    const file = getProjectConfigPath(agent, projectRoot);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);

    await uninstallHooks(agent, projectRoot);

    expect(await fs.readFile(file, 'utf-8')).toBe(content);
  });

  it('removes an old Cursor hook that is not in a list', async () => {
    const file = getProjectConfigPath('cursor', projectRoot);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{"model":"m","hooks":{"sessionStart":{"command":"memorix hook"}}}');

    await uninstallHooks('cursor', projectRoot);

    expect(await readJson(file)).toEqual({ model: 'm' });
  });

  it.each(['copilot', 'trae'] as AgentName[])('keeps user text in the %s rules file', async (agent) => {
    const file = getAgentRulesPath(agent, projectRoot);
    await installHooks(agent, projectRoot);
    await fs.writeFile(file, `# Mine\n\nkeep me\n\n${await fs.readFile(file, 'utf-8')}`);

    await uninstallHooks(agent, projectRoot);

    expect(await fs.readFile(file, 'utf-8')).toBe('# Mine\n\nkeep me\n');
  });

  it.each(['copilot', 'trae'] as AgentName[])('removes a %s rules file that only held Memorix text', async (agent) => {
    await installHooks(agent, projectRoot);

    await uninstallHooks(agent, projectRoot);

    await expect(fs.access(getAgentRulesPath(agent, projectRoot))).rejects.toThrow();
  });

  it('keeps the global OpenCode plugin on a project uninstall', async () => {
    await withHome(async () => {
      await installHooks('opencode', projectRoot);
      await installHooks('opencode', projectRoot, true);

      await uninstallHooks('opencode', projectRoot);

      await expect(fs.access(getGlobalConfigPath('opencode'))).resolves.toBeUndefined();
    });
  });

  it('reports the rules it removed when the config is unreadable', async () => {
    await installHooks('claude', projectRoot);
    await fs.writeFile(getProjectConfigPath('claude', projectRoot), '{ broken');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const outcome: { changed?: boolean } = {};

    await expect(uninstallHooks('claude', projectRoot, false, outcome)).resolves.toBe(false);

    expect(outcome.changed).toBe(true);
    vi.restoreAllMocks();
  });

  it.each(['claude', 'grok', 'qwen'] as AgentName[])('reads a %s config that starts with a byte order mark', async (agent) => {
    const file = getProjectConfigPath(agent, projectRoot);
    await installHooks(agent, projectRoot);
    const config = await readJson(file);
    await fs.writeFile(file, `\uFEFF${JSON.stringify({ ...config, model: 'opus' })}`);

    await expect(uninstallHooks(agent, projectRoot)).resolves.toBe(true);

    expect((await readJson(file)).hooks).toBeUndefined();
  });
});
