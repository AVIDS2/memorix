/**
 * Installing hooks must keep the user's own settings and hooks.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { installHooks, getProjectConfigPath } from '../../src/hooks/installers/index.js';
import type { AgentName } from '../../src/hooks/types.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

let projectRoot: string;

beforeEach(async () => {
  projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'memorix-install-'));
  process.env.MEMORIX_AUDIT_FILE = path.join(projectRoot, '.memorix', 'audit.json');
});

afterEach(async () => {
  delete process.env.MEMORIX_AUDIT_FILE;
  await fs.rm(projectRoot, { recursive: true, force: true });
});

const readJson = async (file: string) => JSON.parse(await fs.readFile(file, 'utf-8'));

async function writeConfig(agent: AgentName, content: string): Promise<string> {
  const file = getProjectConfigPath(agent, projectRoot);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
  return file;
}

describe('hooks install keeps user settings', () => {
  it('keeps the user hooks on the events Memorix uses', async () => {
    const notify = { hooks: [{ type: 'command', command: 'my-notify.sh' }] };
    const guard = { matcher: 'Bash', hooks: [{ type: 'command', command: 'guard.sh' }] };
    const file = await writeConfig('claude', JSON.stringify({ model: 'opus', hooks: { Stop: [notify], PreToolUse: [guard] } }));

    await installHooks('claude', projectRoot);

    const config = await readJson(file);
    expect(config.model).toBe('opus');
    expect(config.hooks.PreToolUse).toEqual([guard]);
    expect(config.hooks.Stop).toHaveLength(2);
    expect(config.hooks.Stop[0]).toEqual(notify);
    expect(config.hooks.Stop[1].hooks[0].command).toMatch(/^memorix/);
  });

  it.each(['claude', 'cursor', 'windsurf', 'copilot', 'antigravity', 'gemini-cli'] as AgentName[])(
    'does not add %s hooks twice',
    async (agent) => {
      const file = getProjectConfigPath(agent, projectRoot);
      await installHooks(agent, projectRoot);
      const first = await readJson(file);

      await installHooks(agent, projectRoot);

      expect(await readJson(file)).toEqual(first);
    },
  );

  it('keeps settings and CLAUDE.md on a second install', async () => {
    const rules = path.join(projectRoot, 'CLAUDE.md');
    await fs.writeFile(rules, '# My rules\n\n- always use tabs\n');
    const file = await writeConfig('claude', JSON.stringify({ model: 'opus' }));
    await installHooks('claude', projectRoot);

    await installHooks('claude', projectRoot);

    expect((await readJson(file)).model).toBe('opus');
    expect(await fs.readFile(rules, 'utf-8')).toContain('always use tabs');
  });

  it.each(['claude', 'cursor', 'gemini-cli'] as AgentName[])(
    'refuses to overwrite a %s config it cannot parse',
    async (agent) => {
      const content = '// my settings\n{ "model": "opus" }\n';
      const file = await writeConfig(agent, content);

      await expect(installHooks(agent, projectRoot)).rejects.toThrow(`Cannot safely update ${agent} hook config`);

      expect(await fs.readFile(file, 'utf-8')).toBe(content);
    },
  );

  it('keeps the user preToolUse hook for Copilot', async () => {
    const mine = { type: 'command', bash: 'guard.sh' };
    const file = await writeConfig('copilot', JSON.stringify({
      version: 1,
      hooks: { preToolUse: [mine, { type: 'command', bash: 'memorix hook' }] },
    }));

    await installHooks('copilot', projectRoot);

    expect((await readJson(file)).hooks.preToolUse).toEqual([mine]);
  });

  it('replaces Memorix hooks on events it no longer uses', async () => {
    const file = await writeConfig('claude', JSON.stringify({
      hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'memorix hook' }] }], Stop: [] },
    }));

    await installHooks('claude', projectRoot);

    const config = await readJson(file);
    expect(config.hooks.PreToolUse).toBeUndefined();
    expect(config.hooks.Stop).toHaveLength(1);
  });

  it('keeps the user empty events', async () => {
    const file = await writeConfig('claude', '{"hooks":{"PreToolUse":[]}}');

    await installHooks('claude', projectRoot);

    expect((await readJson(file)).hooks.PreToolUse).toEqual([]);
  });

  it.each([
    ['claude', '{"hooks":[{"hooks":[{"command":"mine.sh"}]}]}'],
    ['claude', '{"hooks":{"Stop":{"command":"mine.sh"}}}'],
    ['cursor', '{"hooks":{"stop":"mine.sh"}}'],
    ['qwen', '{"hooks":{"Stop":{"command":"mine.sh"}}}'],
  ] as Array<[AgentName, string]>)('refuses a wrongly shaped %s config: %s', async (agent, content) => {
    const file = await writeConfig(agent, content);

    await expect(installHooks(agent, projectRoot)).rejects.toThrow('Cannot safely update');

    expect(await fs.readFile(file, 'utf-8')).toBe(content);
  });

  it('upgrades an old Cursor hook that is not in a list', async () => {
    const file = await writeConfig('cursor', '{"hooks":{"sessionStart":{"command":"memorix hook"}}}');

    await installHooks('cursor', projectRoot);

    expect((await readJson(file)).hooks.sessionStart).toEqual([{ command: expect.stringMatching(/^memorix/) }]);
  });

  it('reads a config that starts with a byte order mark', async () => {
    const file = await writeConfig('claude', '\uFEFF{"model":"opus"}');

    await installHooks('claude', projectRoot);

    expect((await readJson(file)).model).toBe('opus');
  });
});
