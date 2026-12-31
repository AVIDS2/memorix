import { describe, expect, it } from 'vitest';
import { resolveGitRemoteIdentity } from '../../src/project/remote-identity.js';
import { detectProject } from '../../src/project/detector.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

describe('resolveGitRemoteIdentity', () => {
  it.each([
    'https://GitHub.com/Owner/Repo.git',
    'ssh://git@github.com:22/Owner/Repo.git',
    'git@github.com:Owner/Repo.git',
    'https://github.com:443/Owner/Repo',
  ])('normalizes %s', remote => {
    expect(resolveGitRemoteIdentity(remote)).toEqual({ origin: 'https://github.com/Owner/Repo', projectIdHint: 'Owner/Repo' });
  });

  it('retains nested paths and distinguishes hosts', () => {
    expect(resolveGitRemoteIdentity('git@gitlab.com:Group/Sub/Repo.git')).toEqual({ origin: 'https://gitlab.com/Group/Sub/Repo', projectIdHint: 'Group/Sub/Repo' });
    expect(resolveGitRemoteIdentity('https://other.example/Group/Sub/Repo')?.origin).not.toBe('https://gitlab.com/Group/Sub/Repo');
  });

  it.each([
    'https://user@github.com/Owner/Repo', 'https://github.com:444/Owner/Repo',
    'https://github.com/Owner/.git', 'https://github.com/Owner/Repo#main',
    'https://github.com/Owner/%2fRepo', 'git@github.com:Owner/Repo\n',
    'ssh://git@github.com:2222/Owner/Repo', 'http://github.com/Owner/Repo',
    '../Owner/Repo', 'https://github.com/Owner/../Repo', 'https://github.com/Owner//Repo',
    'https://github.com/Owner/Repo?x=1', 'https://github.com/Owner/Repo.git.git',
    ' https://github.com/Owner/Repo', 'https://localhost/Owner/Repo',
  ])('rejects ambiguous or unsupported input %s', remote => {
    expect(resolveGitRemoteIdentity(remote)).toBeNull();
  });

  it('keeps the existing detector project ID as a hint for the same origin', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'memorix-origin-test-'));
    try {
      execFileSync('git', ['init', '-q', dir]);
      for (const remote of [
        'git@github.com:Owner/Repo.git',
        'https://github.com/Owner/Repo.git',
        'ssh://git@gitlab.com:22/Group/Sub/Repo.git',
      ]) {
        execFileSync('git', ['-C', dir, 'config', 'remote.origin.url', remote]);
        expect(resolveGitRemoteIdentity(remote)?.projectIdHint).toBe(detectProject(dir)?.id);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
