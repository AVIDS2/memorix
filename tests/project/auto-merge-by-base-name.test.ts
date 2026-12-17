import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  autoMergeByBaseName, canMigrateAliases, getAllAliasGroups, initAliasRegistry, registerAlias, resolveAliases,
} from '../../src/project/aliases.js';

describe('startup project alias grouping', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'memorix-alias-'));
    initAliasRegistry(dir);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it.each([
    ['owner-a/website', 'owner-b/website'],
    ['owner-a/website', 'local/website'],
    ['owner-a/website', 'untracked/website'],
    ['device/website', 'local/website'],
    ['local/website', 'local/website'],
  ])('keeps %s and %s out of new alias groups', async (a, b) => {
    expect(await autoMergeByBaseName([a, b])).toBe(0);
    expect(await getAllAliasGroups()).toEqual([]);
  });

  it('still pairs bare local and untracked names without absorbing a remote', async () => {
    const ids = ['untracked/website', 'owner-a/website', 'local/website'];
    expect(await autoMergeByBaseName(ids)).toBe(1);
    expect(await resolveAliases('owner-a/website')).toEqual(['owner-a/website']);
    expect(await resolveAliases('local/website')).toEqual(['untracked/website', 'local/website']);
    expect(await autoMergeByBaseName(ids)).toBe(0);
  });

  it('only migrates owner records when registration proved the link', async () => {
    const canonical = 'owner-a/website';
    for (const id of ['local/website', 'owner-b/website']) {
      expect(canMigrateAliases({ canonical, aliases: [canonical, id], rootPaths: ['/src/one'] })).toBe(false);
    }
    await registerAlias({ id: 'local/website', rootPath: '/src/one', name: 'website' });
    await registerAlias({ id: canonical, rootPath: '/src/one', name: 'website', gitRemote: 'one' });
    expect(canMigrateAliases((await getAllAliasGroups())[0])).toBe(true);
  });

  it('respects distinct roots and never pulls in a remote through an existing group', async () => {
    await registerAlias({ id: 'local/website', rootPath: '/src/one', name: 'website' });
    await registerAlias({ id: 'untracked/website', rootPath: '/src/two', name: 'website' });
    expect(await autoMergeByBaseName(['untracked/website', 'local/website'])).toBe(0);
    await registerAlias({ id: 'owner-a/website', rootPath: '/src/one', name: 'website', gitRemote: 'one' });
    expect(await autoMergeByBaseName(['untracked/website', 'local/website'])).toBe(0);
    expect(await resolveAliases('owner-a/website')).toEqual(['local/website', 'owner-a/website']);
  });
});
