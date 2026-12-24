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
    expect(commit.parentCount).toBe(0);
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

describe('getCommitInfo: revision names', () => {
  it('resolves a branch even when a tracked file has the same name', () => {
    const dir = makeRepo();
    commitFile(dir, 'release-notes', 'draft\n', 'docs: draft release notes');
    git(dir, 'branch', 'release-notes');
    commitFile(dir, 'release-notes', 'final\n', 'docs: finalize release notes');

    expect(getCommitInfo(dir, 'release-notes').subject).toBe('docs: draft release notes');
  });

  it('rejects a path instead of returning the last commit that touched it', () => {
    const dir = makeRepo();
    commitFile(dir, 'guide.md', 'guide\n', 'docs: add user guide');

    expect(() => getCommitInfo(dir, 'guide.md')).toThrow();
  });
});

describe('merge filtering with Git history', () => {
  function makeMerge(subject: string): string {
    const dir = makeRepo();
    commitFile(dir, 'base.ts', 'one\n', 'Set up the import pipeline');
    commitFile(dir, 'records.ts', 'two\n', 'Merge duplicate customer records');
    git(dir, 'branch', 'records-topic');
    git(dir, 'checkout', '-q', '--detach', 'HEAD^');
    git(dir, 'merge', '-q', '--no-ff', '-m', subject, 'records-topic');
    return dir;
  }

  it('skips a custom-titled merge and keeps a regular change starting with Merge', () => {
    const dir = makeMerge('Release the new import pipeline');
    const { kept, skipped } = filterCommits(getRecentCommits(dir, 3));

    expect(skipped.map(({ commit }) => commit.subject)).toEqual(['Release the new import pipeline']);
    expect(kept.map(commit => commit.subject)).toContain('Merge duplicate customer records');
  });

  it('recognizes a merge at the boundary of a shallow clone', () => {
    const dir = makeMerge('Release the new import pipeline');
    const shallow = mkdtempSync(join(tmpdir(), 'memorix-shallow-'));
    git(dir, 'clone', '-q', '--depth=1', '--no-local', dir, shallow);

    const commit = getCommitInfo(shallow);
    expect(commit.parentCount).toBe(2);
    expect(shouldFilterCommit(commit).skip).toBe(true);
  });

  it('honors skipMergeCommits without bypassing custom keywords', () => {
    const commit = getCommitInfo(makeMerge("Merge branch 'records-topic'"));
    expect(shouldFilterCommit(commit).skip).toBe(true);
    expect(shouldFilterCommit(commit, { skipMergeCommits: false })).toEqual({ skip: false });
    expect(shouldFilterCommit(commit, {
      skipMergeCommits: false,
      noiseKeywords: ['records-topic'],
    }).reason).toContain('user noise keyword');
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
