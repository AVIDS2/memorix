/**
 * getCommitInfo on root commits and non-ASCII paths
 *
 * `git diff-tree` prints nothing for a parentless commit unless `--root` is
 * given, and it C-quotes non-ASCII paths ("caf\303\251.md") unless `-z` is
 * used. Both made the extracted file list wrong, and a repository's first
 * commit (0 files, 0 lines) with a short subject such as "Initial import" was
 * then dropped by the noise filter as a trivial change.
 */

import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCommitInfo, getRecentCommits, ingestCommit } from '../../src/git/extractor.js';
import { filterCommits, shouldFilterCommit } from '../../src/git/noise-filter.js';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' });
}

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'memorix-extractor-root-'));
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  return dir;
}

function commitFile(dir: string, name: string, content: string, message: string): void {
  writeFileSync(join(dir, name), content);
  git(dir, 'add', '--', name);
  git(dir, 'commit', '-q', '--allow-empty-message', '-m', message);
}

describe('getCommitInfo: root commit', () => {
  it('lists the files and counts the lines of a root commit', () => {
    const dir = makeRepo();
    writeFileSync(join(dir, 'a.ts'), 'export const a = 1;\nexport const b = 2;\n');
    writeFileSync(join(dir, 'b.ts'), 'export const c = 3;\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'Initial commit');

    const commit = getCommitInfo(dir, 'HEAD');
    expect([...commit.filesChanged].sort()).toEqual(['a.ts', 'b.ts']);
    expect(commit.insertions).toBe(3);
    expect(commit.deletions).toBe(0);
    expect(commit.diffSummary).toContain('a.ts');
  });

  it('is not dropped by the noise filter as a trivial change', () => {
    const dir = makeRepo();
    writeFileSync(join(dir, 'a.ts'), 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'Initial import');

    expect(shouldFilterCommit(getCommitInfo(dir, 'HEAD'), {})).toEqual({ skip: false });
  });

  it('still reports a commit that has a parent as before', () => {
    const dir = makeRepo();
    commitFile(dir, 'a.ts', 'one\ntwo\n', 'Initial commit');
    commitFile(dir, 'b.ts', 'three\n', 'feat: add b');

    const commit = getCommitInfo(dir, 'HEAD');
    expect(commit.filesChanged).toEqual(['b.ts']);
    expect(commit.insertions).toBe(1);
  });
});

describe('commits with an empty message', () => {
  it('filters a trivial change without interrupting the rest of the batch', () => {
    const dir = makeRepo();
    commitFile(dir, 'a.ts', 'one\ntwo\nthree\n', 'feat: add examples');
    commitFile(dir, 'b.ts', 'four\n', '');

    const commits = getRecentCommits(dir, 2);
    const { kept, skipped } = filterCommits(commits);
    expect(skipped.map(({ commit }) => commit.subject)).toEqual(['']);
    expect(kept.map(commit => commit.subject)).toEqual(['feat: add examples']);
  });

  it('uses the short hash for the memory title and preserves the empty Git subject', () => {
    const dir = makeRepo();
    commitFile(dir, 'a.ts', 'one\ntwo\nthree\n', '');

    const commit = getCommitInfo(dir);
    expect(shouldFilterCommit(commit).skip).toBe(false);
    expect(ingestCommit(commit).title).toBe(`Commit ${commit.shortHash}`);
    expect(commit.subject).toBe('');
  });
});

describe('getCommitInfo: non-ASCII paths', () => {
  it('returns file names verbatim instead of C-quoted', () => {
    const dir = makeRepo();
    commitFile(dir, 'x.txt', 'x\n', 'chore: seed');
    commitFile(dir, 'café.md', 'hello\nworld\n', 'docs: add café notes');

    const commit = getCommitInfo(dir, 'HEAD');
    expect(commit.filesChanged).toEqual(['café.md']);
    expect(commit.insertions).toBe(2);
  });

  it('keeps CJK paths and paths with spaces intact in a root commit', () => {
    const dir = makeRepo();
    writeFileSync(join(dir, '设计 文档.md'), '# design\n');
    writeFileSync(join(dir, 'notes with space.md'), 'notes\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'Initial commit');

    const commit = getCommitInfo(dir, 'HEAD');
    expect([...commit.filesChanged].sort()).toEqual(['notes with space.md', '设计 文档.md'].sort());
  });
});
