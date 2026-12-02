/**
 * Verify FIX-2: Git worktree compatibility for hook path resolution.
 *
 * Tests that resolveGitDir and resolveHooksDir handle:
 * 1. Normal repo (.git is a directory)
 * 2. Worktree (.git is a file with "gitdir: /path/to/actual/git/dir")
 * 3. Missing .git
 */

import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveGitDir, resolveCommonGitDir, resolveHooksDir, ensureHooksDir } from '../../src/git/hooks-path.js';

describe('resolveGitDir', () => {
  const base = join(tmpdir(), 'memorix-git-test-' + Date.now());

  afterEach(() => {
    try { rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('should return .git path when .git is a directory', () => {
    const projDir = join(base, 'normal-repo');
    const gitDir = join(projDir, '.git');
    mkdirSync(gitDir, { recursive: true });

    const result = resolveGitDir(projDir);
    expect(result).toBe(gitDir);
  });

  it('should follow gitdir pointer when .git is a file (worktree)', () => {
    const projDir = join(base, 'worktree');
    mkdirSync(projDir, { recursive: true });

    // Create the actual git dir elsewhere
    const actualGitDir = join(base, 'actual-git-dir');
    mkdirSync(actualGitDir, { recursive: true });

    // Write .git file pointing to actual dir
    writeFileSync(join(projDir, '.git'), `gitdir: ${actualGitDir}\n`, 'utf-8');

    const result = resolveGitDir(projDir);
    expect(result).toBe(actualGitDir);
  });

  it('should handle relative gitdir paths in worktree .git file', () => {
    const projDir = join(base, 'worktree-rel');
    mkdirSync(projDir, { recursive: true });

    // Create the actual git dir as a sibling
    const actualGitDir = join(base, 'shared-git');
    mkdirSync(actualGitDir, { recursive: true });

    // Write .git file with relative path
    const relPath = '../shared-git';
    writeFileSync(join(projDir, '.git'), `gitdir: ${relPath}\n`, 'utf-8');

    const result = resolveGitDir(projDir);
    // Should resolve to absolute path
    expect(result).toBeTruthy();
    expect(existsSync(result!)).toBe(true);
  });

  it('should return null when no .git exists', () => {
    const projDir = join(base, 'no-git');
    mkdirSync(projDir, { recursive: true });

    const result = resolveGitDir(projDir);
    expect(result).toBeNull();
  });
});

describe('resolveHooksDir', () => {
  const base = join(tmpdir(), 'memorix-hooks-test-' + Date.now());

  afterEach(() => {
    try { rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('should return paths WITHOUT creating hooks dir (read-only)', () => {
    const projDir = join(base, 'normal');
    mkdirSync(join(projDir, '.git'), { recursive: true });

    const result = resolveHooksDir(projDir);
    expect(result).toBeTruthy();
    expect(result!.hooksDir).toContain('hooks');
    expect(result!.hookPath).toContain('post-commit');
    // P2 fix: resolveHooksDir must NOT create directories
    expect(existsSync(result!.hooksDir)).toBe(false);
  });

  it('should resolve hooks path through worktree .git file (read-only)', () => {
    const projDir = join(base, 'wt-proj');
    mkdirSync(projDir, { recursive: true });

    const actualGitDir = join(base, 'wt-git');
    mkdirSync(actualGitDir, { recursive: true });

    writeFileSync(join(projDir, '.git'), `gitdir: ${actualGitDir}\n`, 'utf-8');

    const result = resolveHooksDir(projDir);
    expect(result).toBeTruthy();
    expect(result!.hooksDir).toBe(join(actualGitDir, 'hooks'));
    expect(result!.hookPath).toBe(join(actualGitDir, 'hooks', 'post-commit'));
    // P2 fix: should NOT create hooks/ dir
    expect(existsSync(result!.hooksDir)).toBe(false);
  });

  it('should return null when no .git exists', () => {
    const projDir = join(base, 'empty');
    mkdirSync(projDir, { recursive: true });

    const result = resolveHooksDir(projDir);
    expect(result).toBeNull();
  });
});

describe('ensureHooksDir', () => {
  const base = join(tmpdir(), 'memorix-ensure-hooks-test-' + Date.now());

  afterEach(() => {
    try { rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('should create hooks dir on disk (write path)', () => {
    const projDir = join(base, 'normal');
    mkdirSync(join(projDir, '.git'), { recursive: true });

    const result = ensureHooksDir(projDir);
    expect(result).toBeTruthy();
    expect(existsSync(result!.hooksDir)).toBe(true);
  });

  it('should create hooks dir through worktree .git file', () => {
    const projDir = join(base, 'wt');
    mkdirSync(projDir, { recursive: true });

    const actualGitDir = join(base, 'wt-git');
    mkdirSync(actualGitDir, { recursive: true });

    writeFileSync(join(projDir, '.git'), `gitdir: ${actualGitDir}\n`, 'utf-8');

    const result = ensureHooksDir(projDir);
    expect(result).toBeTruthy();
    expect(existsSync(result!.hooksDir)).toBe(true);
    expect(result!.hooksDir).toBe(join(actualGitDir, 'hooks'));
  });

  it('should return null when no .git exists', () => {
    const projDir = join(base, 'empty');
    mkdirSync(projDir, { recursive: true });

    const result = ensureHooksDir(projDir);
    expect(result).toBeNull();
  });
});

describe('linked git worktree commondir resolution', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'memorix-worktree-hooks-'));
    dirs.push(dir);
    return dir;
  }

  it('resolves hooks to the shared commondir for linked worktrees with relative commondir', () => {
    const root = makeTempDir();
    const mainGitDir = join(root, 'main-repo', '.git');
    const worktreeGitDir = join(mainGitDir, 'worktrees', 'feat-branch');
    const worktreeDir = join(root, 'wt-feat');

    mkdirSync(worktreeGitDir, { recursive: true });
    mkdirSync(worktreeDir, { recursive: true });
    writeFileSync(join(worktreeDir, '.git'), `gitdir: ${worktreeGitDir}\n`, 'utf-8');
    writeFileSync(join(worktreeGitDir, 'commondir'), '../..\n', 'utf-8');

    expect(resolveGitDir(worktreeDir)).toBe(worktreeGitDir);
    expect(resolveCommonGitDir(worktreeDir)).toBe(mainGitDir);

    const resolved = resolveHooksDir(worktreeDir);
    expect(resolved).toEqual({
      hooksDir: join(mainGitDir, 'hooks'),
      hookPath: join(mainGitDir, 'hooks', 'post-commit'),
    });
    expect(existsSync(resolved!.hooksDir)).toBe(false);

    const ensured = ensureHooksDir(worktreeDir);
    expect(ensured).toEqual(resolved);
    expect(existsSync(join(mainGitDir, 'hooks'))).toBe(true);
    expect(existsSync(join(worktreeGitDir, 'hooks'))).toBe(false);
  });

  it('supports absolute paths in commondir', () => {
    const root = makeTempDir();
    const mainGitDir = join(root, 'shared-common-git');
    const worktreeGitDir = join(root, 'detached-wt-git');
    const worktreeDir = join(root, 'wt-abs');

    mkdirSync(mainGitDir, { recursive: true });
    mkdirSync(worktreeGitDir, { recursive: true });
    mkdirSync(worktreeDir, { recursive: true });
    writeFileSync(join(worktreeDir, '.git'), `gitdir: ${worktreeGitDir}\n`, 'utf-8');
    writeFileSync(join(worktreeGitDir, 'commondir'), `${mainGitDir}\n`, 'utf-8');

    expect(resolveCommonGitDir(worktreeDir)).toBe(mainGitDir);
    expect(resolveHooksDir(worktreeDir)?.hooksDir).toBe(join(mainGitDir, 'hooks'));
  });

  it('falls back to gitDir when commondir points to a missing directory', () => {
    const root = makeTempDir();
    const worktreeGitDir = join(root, 'wt-git');
    const worktreeDir = join(root, 'wt-broken');

    mkdirSync(worktreeGitDir, { recursive: true });
    mkdirSync(worktreeDir, { recursive: true });
    writeFileSync(join(worktreeDir, '.git'), `gitdir: ${worktreeGitDir}\n`, 'utf-8');
    writeFileSync(join(worktreeGitDir, 'commondir'), '../does-not-exist\n', 'utf-8');

    expect(resolveCommonGitDir(worktreeDir)).toBe(worktreeGitDir);
    expect(resolveHooksDir(worktreeDir)?.hooksDir).toBe(join(worktreeGitDir, 'hooks'));
  });

  it('returns null when .git file points to a regular file instead of a directory', () => {
    const root = makeTempDir();
    const projDir = join(root, 'bad-gitdir');
    const bogusTarget = join(root, 'not-a-dir');

    mkdirSync(projDir, { recursive: true });
    writeFileSync(bogusTarget, 'not a dir', 'utf-8');
    writeFileSync(join(projDir, '.git'), `gitdir: ${bogusTarget}\n`, 'utf-8');

    expect(resolveGitDir(projDir)).toBeNull();
    expect(resolveCommonGitDir(projDir)).toBeNull();
    expect(resolveHooksDir(projDir)).toBeNull();
  });

  it('matches git rev-parse --git-common-dir for a real git worktree', () => {
    const root = makeTempDir();
    const mainDir = join(root, 'main');
    const worktreeDir = join(root, 'linked-wt');
    const git = (cwd: string, args: string[]) =>
      execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

    mkdirSync(mainDir, { recursive: true });
    git(mainDir, ['init']);
    git(mainDir, ['config', 'user.email', 'test@example.com']);
    git(mainDir, ['config', 'user.name', 'Memorix Test']);
    writeFileSync(join(mainDir, 'README.md'), 'hello\n', 'utf-8');
    git(mainDir, ['add', 'README.md']);
    git(mainDir, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'init']);
    git(mainDir, ['worktree', 'add', '-b', 'wt-hooks-test', worktreeDir]);

    const expectedGitDir = realpathSync(resolve(worktreeDir, git(worktreeDir, ['rev-parse', '--git-dir'])));
    const expectedCommonDir = realpathSync(resolve(worktreeDir, git(worktreeDir, ['rev-parse', '--git-common-dir'])));

    expect(realpathSync(resolveGitDir(worktreeDir)!)).toBe(expectedGitDir);
    expect(realpathSync(resolveCommonGitDir(worktreeDir)!)).toBe(expectedCommonDir);

    const ensured = ensureHooksDir(worktreeDir);
    expect(ensured).toBeTruthy();
    expect(realpathSync(ensured!.hooksDir)).toBe(join(expectedCommonDir, 'hooks'));
    expect(ensured!.hookPath).toBe(join(ensured!.hooksDir, 'post-commit'));
    expect(existsSync(join(expectedGitDir, 'hooks'))).toBe(false);
  });
});
