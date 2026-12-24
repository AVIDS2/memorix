/**
 * Uninstalling hooks must keep the user's own settings and hooks.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { installHooks, uninstallHooks, getProjectConfigPath, getGlobalConfigPath } from '../../src/hooks/installers/index.js';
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

describe('hooks uninstall keeps user settings', () => {
  const userSettings = { permissions: { deny: ['Read(.env)'] }, model: 'opus' };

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
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unchanged'));
    warn.mockRestore();
  });

  it('leaves the global settings alone on a project uninstall', async () => {
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = process.env.USERPROFILE = path.join(projectRoot, 'home');
    try {
      await installHooks('claude', projectRoot);
      await installHooks('claude', projectRoot, true);
      const file = getGlobalConfigPath('claude');
      const before = await fs.readFile(file, 'utf-8');

      await uninstallHooks('claude', projectRoot);

      expect(await fs.readFile(file, 'utf-8')).toBe(before);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('removes only the Memorix block from CLAUDE.md', async () => {
    const file = path.join(projectRoot, 'CLAUDE.md');
    const rules = '# My rules\n\n## Memorix notes\n\n- always use tabs\n';
    await fs.writeFile(file, rules);
    await installHooks('claude', projectRoot);

    await uninstallHooks('claude', projectRoot);

    expect(await fs.readFile(file, 'utf-8')).toBe(rules);
  });
});
