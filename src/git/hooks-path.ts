/**
 * Git hooks path resolver — worktree-safe.
 *
 * In a normal repo:        .git is a directory  → hooks at .git/hooks/
 * In a linked git worktree: .git is a FILE containing "gitdir: /path/to/main/.git/worktrees/<name>"
 *                           whose `<gitdir>/commondir` points (e.g. `../..`) to the shared `.git/`
 *                           directory → Git loads hooks from `<commondir>/hooks/`, NOT `<gitdir>/hooks/`.
 * In a git submodule / standalone pointer without `commondir`:
 *                           hooks live at `<gitdir>/hooks/`.
 *
 * This utility ensures all hook install/uninstall/check operations
 * work correctly across normal repos, linked worktrees, and submodules.
 */

import { existsSync, readFileSync, statSync, mkdirSync } from 'node:fs';
import path from 'node:path';

/**
 * Resolve the actual .git directory path, following worktree/submodule indirection.
 *
 * Note: For a linked git worktree, this returns the per-worktree gitdir
 * (e.g. `<main>/.git/worktrees/<name>`), matching `git rev-parse --git-dir`.
 * Use `resolveCommonGitDir` for shared repository paths such as `hooks/`.
 *
 * @param projectRoot - The root of the working tree (where .git lives)
 * @returns Absolute path to the real git dir, or null if no .git found
 */
export function resolveGitDir(projectRoot: string): string | null {
  const dotGit = path.join(projectRoot, '.git');

  if (!existsSync(dotGit)) return null;

  let stat;
  try {
    stat = statSync(dotGit);
  } catch {
    return null;
  }

  if (stat.isDirectory()) {
    // Normal repo — .git is a directory
    return dotGit;
  }

  if (stat.isFile()) {
    // Worktree or submodule — .git is a file: "gitdir: /path/to/actual/git/dir"
    try {
      const content = readFileSync(dotGit, 'utf-8').trim();
      const match = content.match(/^gitdir:\s*(.+)$/);
      if (match) {
        const gitdir = match[1].trim();
        // Resolve relative paths against the project root
        const resolved = path.isAbsolute(gitdir)
          ? path.resolve(gitdir)
          : path.resolve(projectRoot, gitdir);
        if (existsSync(resolved) && statSync(resolved).isDirectory()) {
          return resolved;
        }
      }
    } catch {
      // Unreadable .git file — fall through
    }
  }

  return null;
}

/**
 * Resolve the shared common git directory, matching `git rev-parse --git-common-dir`.
 *
 * In a linked git worktree, `<gitdir>/commondir` points to the main repository's
 * `.git` directory where Git stores shared resources including `hooks/`.
 * When no valid `commondir` file is present, returns the gitdir itself.
 */
export function resolveCommonGitDir(projectRoot: string): string | null {
  const gitDir = resolveGitDir(projectRoot);
  if (!gitDir) return null;

  const commonDirFile = path.join(gitDir, 'commondir');
  if (existsSync(commonDirFile)) {
    try {
      if (statSync(commonDirFile).isFile()) {
        const raw = readFileSync(commonDirFile, 'utf-8').trim();
        if (raw) {
          const resolved = path.isAbsolute(raw)
            ? path.resolve(raw)
            : path.resolve(gitDir, raw);
          if (existsSync(resolved) && statSync(resolved).isDirectory()) {
            return resolved;
          }
        }
      }
    } catch {
      // Unreadable commondir file — fall back to gitDir
    }
  }

  return gitDir;
}

/**
 * Resolve the hooks directory for a project (read-only — does NOT create directories).
 * Handles normal repos, linked git worktrees (via `commondir`), and submodules.
 *
 * @param projectRoot - The root of the working tree
 * @returns Object with hooksDir and hookPath for post-commit, or null if no .git found
 */
export function resolveHooksDir(projectRoot: string): { hooksDir: string; hookPath: string } | null {
  const commonGitDir = resolveCommonGitDir(projectRoot);
  if (!commonGitDir) return null;

  const hooksDir = path.join(commonGitDir, 'hooks');

  return {
    hooksDir,
    hookPath: path.join(hooksDir, 'post-commit'),
  };
}

/**
 * Resolve hooks directory AND ensure it exists on disk.
 * Use this only in write paths (hook install / autoHook).
 */
export function ensureHooksDir(projectRoot: string): { hooksDir: string; hookPath: string } | null {
  const resolved = resolveHooksDir(projectRoot);
  if (!resolved) return null;

  mkdirSync(resolved.hooksDir, { recursive: true });
  return resolved;
}
