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
  it('keeps settings and CLAUDE.md on a second install', async () => {
    const rules = path.join(projectRoot, 'CLAUDE.md');
    await fs.writeFile(rules, '# My rules\n\n- always use tabs\n');
    const file = await writeConfig('claude', JSON.stringify({ model: 'opus' }));
    await installHooks('claude', projectRoot);

    await installHooks('claude', projectRoot);

    expect((await readJson(file)).model).toBe('opus');
    expect(await fs.readFile(rules, 'utf-8')).toContain('always use tabs');
  });
});
