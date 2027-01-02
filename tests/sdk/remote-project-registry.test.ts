import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registerRemoteProject, lookupRemoteProject } from '../../src/sdk.js';

let dir: string;
const input = { accountId: 'alice', origin: 'https://example.com/team/repo', projectId: 'team/repo' };
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'mx-registry-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('remote project registry', () => {
  it('persists an idempotent registration and isolates account lookups', () => {
    registerRemoteProject(dir, input);
    registerRemoteProject(dir, input);
    expect(lookupRemoteProject(dir, 'alice', input.origin)).toBe('team/repo');
    expect(lookupRemoteProject(dir, 'bob', input.origin)).toBeNull();
    expect(lookupRemoteProject(dir, 'alice', 'https://example.com/team/other')).toBeNull();
  });

  it('does not create a database on a missing lookup', () => {
    expect(lookupRemoteProject(dir, 'alice', input.origin)).toBeNull();
    expect(existsSync(join(dir, 'remote-projects.sqlite'))).toBe(false);
  });

  it('distinguishes two hosts with the same path and different historical IDs', () => {
    const other = { accountId: 'bob', origin: 'https://other.example/team/repo', projectId: 'legacy/repo' };
    registerRemoteProject(dir, input);
    registerRemoteProject(dir, other);
    expect(lookupRemoteProject(dir, 'alice', other.origin)).toBeNull();
    expect(lookupRemoteProject(dir, 'bob', other.origin)).toBe('legacy/repo');
    expect(lookupRemoteProject(dir, 'bob', input.origin)).toBeNull();
    expect(lookupRemoteProject(dir, 'alice', 'team/repo')).toBeNull();
    expect(existsSync(join(dir, 'memorix.db'))).toBe(false);
  });

  it('rejects conflicting bindings without altering the original', () => {
    registerRemoteProject(dir, input);
    expect(() => registerRemoteProject(dir, { ...input, accountId: 'bob' })).toThrow();
    expect(() => registerRemoteProject(dir, { ...input, projectId: 'team/other' })).toThrow();
    expect(() => registerRemoteProject(dir, { ...input, origin: 'https://other.example/team/repo' })).toThrow();
    expect(lookupRemoteProject(dir, 'alice', input.origin)).toBe(input.projectId);
  });

  it('rejects noncanonical URLs, credentials, reserved and invalid IDs', () => {
    for (const origin of ['https://EXAMPLE.com/team/repo', 'https://example.com:443/team/repo', 'https://example.com/team/repo.git', 'https://user@example.com/team/repo', 'https://example.com/team/../repo']) {
      expect(() => registerRemoteProject(dir, { ...input, origin })).toThrow();
    }
    for (const projectId of ['local/repo', 'untracked/repo', 'device/repo', 'workspace/repo', 'team/../repo', 'repo']) {
      expect(() => registerRemoteProject(dir, { ...input, projectId })).toThrow();
    }
    expect(() => registerRemoteProject('relative', input)).toThrow();
  });
});
