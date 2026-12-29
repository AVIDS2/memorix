/**
 * Installing hooks must keep the user's own settings and hooks.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { guidanceHash } from '../../src/audit/index.js';
import { installHooks, getProjectConfigPath, getGlobalConfigPath, getAgentRulesPath } from '../../src/hooks/installers/index.js';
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
  it('leaves malformed Antigravity hook groups untouched', async () => {
    const original = JSON.stringify({ memorix: { Stop: 'personal script' } });
    const file = await writeConfig('antigravity', original);
    await expect(installHooks('antigravity', projectRoot)).rejects.toThrow('must be a list');
    expect(await fs.readFile(file, 'utf-8')).toBe(original);
  });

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
    expect((await readJson(file)).hooks.beforeSubmitPrompt).toEqual([
      { command: expect.stringContaining('hook --agent cursor --event beforeSubmitPrompt') },
    ]);

    expect((await readJson(file)).hooks.sessionStart).toEqual([{ command: expect.stringMatching(/^memorix/) }]);
  });

  it('reads a config that starts with a byte order mark', async () => {
    const file = await writeConfig('claude', '\uFEFF{"model":"opus"}');

    await installHooks('claude', projectRoot);

    expect((await readJson(file)).model).toBe('opus');
  });

  it.each(['copilot', 'trae'] as AgentName[])('keeps user text in the %s rules file on a reinstall', async (agent) => {
    const file = getAgentRulesPath(agent, projectRoot);
    await installHooks(agent, projectRoot);
    const written = await fs.readFile(file, 'utf-8');
    await fs.writeFile(file, `# Mine\n\nkeep me\n\n${written}`);

    await installHooks(agent, projectRoot);

    const after = await fs.readFile(file, 'utf-8');
    expect(after).toContain('keep me');
    expect(after.match(/^# Memorix/gm)).toHaveLength(1);
  });

  // The built CLI shares one record between folders with the same project id,
  // so write such a record by hand.
  it('leaves the files of another folder alone', async () => {
    const other = path.join(projectRoot, 'a', '.cursor', 'rules', 'memorix.mdc');
    await fs.mkdir(path.dirname(other), { recursive: true });
    await fs.writeFile(other, 'mine');
    const root = path.join(projectRoot, 'b');
    await installHooks('cursor', root);
    const auditFile = process.env.MEMORIX_AUDIT_FILE!;
    const audit = await readJson(auditFile);
    const [record] = Object.values(audit.projects) as Array<{ entries: unknown[] }>;
    record.entries.push({ type: 'rule', agent: 'cursor', path: other, createdAt: '2026-01-01T00:00:00.000Z' });
    await fs.writeFile(auditFile, JSON.stringify(audit));

    await installHooks('cursor', root);

    expect(await fs.readFile(other, 'utf-8')).toBe('mine');
  });

  // A worktree inside the project has the same project id, so it shares records.
  it.each(['cursor', 'opencode'] as AgentName[])('leaves the %s files of a nested worktree alone', async (agent) => {
    const nested = path.join(projectRoot, '.claude', 'worktrees', 'x');
    await installHooks(agent, nested);
    await installHooks(agent, projectRoot);
    const audit = await readJson(process.env.MEMORIX_AUDIT_FILE!);
    const records = Object.values(audit.projects) as Array<{ entries: Array<{ path: string }> }>;
    const nestedFiles = records.flatMap((r) => r.entries).map((e) => e.path).filter((p) => p.startsWith(nested));
    expect(nestedFiles.length).toBeGreaterThan(1);
    for (const record of records) record.entries = records.flatMap((r) => r.entries);
    await fs.writeFile(process.env.MEMORIX_AUDIT_FILE!, JSON.stringify(audit));

    await installHooks(agent, projectRoot);

    for (const file of nestedFiles) await expect(fs.access(file), file).resolves.toBeUndefined();
  });

  it.each([true, false])('removes a retired skill only with verified ownership (fingerprint %s)', async verified => {
    const old = path.join(projectRoot, '.cursor', 'skills', 'memorix-old', 'SKILL.md');
    await installHooks('cursor', projectRoot);
    await fs.mkdir(path.dirname(old), { recursive: true });
    await fs.writeFile(old, 'old');
    const audit = await readJson(process.env.MEMORIX_AUDIT_FILE!);
    const [record] = Object.values(audit.projects) as Array<{ entries: unknown[] }>;
    record.entries.push({ type: 'rule', agent: 'cursor', path: old, createdAt: '2026-01-01T00:00:00.000Z',
      generatedHash: verified ? guidanceHash('old') : undefined });
    await fs.writeFile(process.env.MEMORIX_AUDIT_FILE!, JSON.stringify(audit));

    await installHooks('cursor', projectRoot);

    if (verified) await expect(fs.access(old)).rejects.toThrow();
    else expect(await fs.readFile(old, 'utf8')).toBe('old');
  });

  describe('with its own home folder', () => {
    let home: string;
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

    beforeEach(() => {
      home = path.join(projectRoot, 'home');
      process.env.HOME = process.env.USERPROFILE = home;
    });

    afterEach(() => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });

    it.each(['project', 'home'])('keeps the global OpenCode plugin on a project install in the %s folder', async (folder) => {
      const root = folder === 'home' ? home : path.join(projectRoot, 'project');
      await installHooks('opencode', root, true);

      await installHooks('opencode', root);

      await expect(fs.access(getGlobalConfigPath('opencode'))).resolves.toBeUndefined();
    });

    it.each(['codex', 'kiro'] as AgentName[])('installs %s globally without reading ~/.memorix/hooks.json', async (agent) => {
      const file = path.join(home, '.memorix', 'hooks.json');
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, '// not JSON');

      await installHooks(agent, projectRoot, true);

      await expect(fs.access(getAgentRulesPath(agent, home, true))).resolves.toBeUndefined();
      expect(await fs.readFile(file, 'utf-8')).toBe('// not JSON');
    });
  });
});
