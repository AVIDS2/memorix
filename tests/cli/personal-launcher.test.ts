import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('only routes an explicit personal profile and supported command to the light entry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'personal cli #'));
  try {
    const file = join(dir, 'index.mjs');
    await writeFile(file, await readFile(new URL('../../src/cli/launcher.ts', import.meta.url)));
    await writeFile(join(dir, 'index-runtime.js'), "console.log('regular')");
    function run(args: string[], remote = true) {
      const env: NodeJS.ProcessEnv = { ...process.env };
      delete env.MEMORIX_REMOTE_PERSONAL_URL;
      if (remote) env.MEMORIX_REMOTE_PERSONAL_URL = 'http://127.0.0.1:3213';
      const result = spawnSync(process.execPath, [file, ...args], { encoding: 'utf8', timeout: 5000, windowsHide: true, env });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    }
    // Older bundles can still use the complete guarded command implementation.
    expect(run(['context', 'task'])).toBe('regular');
    await writeFile(join(dir, 'personal-entry.js'), "console.log('personal')");
    expect(run(['context', 'task', '--cwd', dir])).toBe('personal');
    expect(run(['--cwd', dir, 'memory', 'long-term', 'add'])).toBe('personal');
    expect(run(['--project-root=' + dir, 'context', '--task', 'x'])).toBe('personal');
    expect(run(['memory', 'long-term', 'list'], false)).toBe('regular');
    expect(run(['context', 'task'], false)).toBe('regular');
    expect(run(['memory', 'search', 'context'])).toBe('regular');
    expect(run(['context', '--help'])).toBe('regular');
    expect(run(['--as', 'context', 'memory', 'store'])).toBe('regular');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
