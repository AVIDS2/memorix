import { execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getResolvedConfig, getResolvedConfigForCwd } from '../../src/config/resolved-config.js';
import { detectProject } from '../../src/project/detector.js';

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execSync: vi.fn(() => 'https://example.invalid/team/repo.git\n'),
}));

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'memorix-root-'));
  mkdirSync(join(root, 'sub'));
  writeFileSync(join(root, 'memorix.toml'), '[embedding]\nmodel = "fixture"\n');
  vi.mocked(execSync).mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

it.each(['directory', 'gitfile'])('loads project config without querying origin (%s)', kind => {
  if (kind === 'directory') mkdirSync(join(root, '.git'));
  else writeFileSync(join(root, '.git'), 'gitdir: ../external\n');
  const cwd = join(root, 'sub');
  vi.spyOn(process, 'cwd').mockReturnValue(cwd);
  const config = join(root, 'memorix.toml');
  expect(getResolvedConfig().sources.toml).toContain(config);
  expect(getResolvedConfigForCwd(cwd).sources.toml).toContain(config);
  expect(getResolvedConfig({ projectRoot: null }).sources.toml).not.toContain(config);
  expect(execSync).not.toHaveBeenCalled();

  // The identity consumer still asks Git, including for worktree gitfiles.
  expect(detectProject(cwd)).toMatchObject({ rootPath: root, id: 'team/repo' });
  expect(execSync).toHaveBeenCalledTimes(1);
  expect(vi.mocked(execSync).mock.calls[0][0]).toContain('remote get-url origin');
});

it('does not inherit config from a parent of a missing path or a file', () => {
  mkdirSync(join(root, '.git'));
  const config = join(root, 'memorix.toml');
  for (const path of [join(root, 'missing'), config]) {
    expect(getResolvedConfigForCwd(path).sources.toml).not.toContain(config);
  }
  expect(execSync).not.toHaveBeenCalled();
});
