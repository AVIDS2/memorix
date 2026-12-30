import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGitMemoryAnchor, createMemoryClient, detectProject, type MemoryClient } from '../../src/sdk.js';
import { initAliasRegistry, resetAliasCache } from '../../src/project/aliases.js';

describe('Git memory identity without a server checkout', () => {
  let root: string;
  let dataDir: string;
  let server: string;
  const clients = new Set<MemoryClient>();
  const projectId = 'library/catalog';
  const input = (title: string) => ({
    entityName: 'delivery', type: 'decision' as const, topicKey: 'channel', title,
    narrative: `Use ${title} for delivery`, source: 'manual' as const,
  });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'memorix-git-anchor-'));
    dataDir = join(root, 'data');
    server = join(root, 'service');
    await mkdir(server);
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
    // A Git hook can export the parent checkout. Never let fixture commands
    // (especially remote add/set-url) operate on that repository.
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY']) {
      vi.stubEnv(key, undefined);
    }
    vi.stubEnv('GIT_CEILING_DIRECTORIES', root);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'empty.gitconfig'));
    vi.stubEnv('MEMORIX_DATA_DIR', dataDir);
    vi.stubEnv('MEMORIX_EMBEDDING', 'off');
    vi.stubEnv('MEMORIX_LLM', 'off');
    initAliasRegistry(dataDir);
  });

  afterEach(async () => {
    for (const client of clients) await client.close();
    clients.clear();
    resetAliasCache();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  async function checkout(name: string, remote: string) {
    const repo = join(root, name);
    const cwd = join(repo, 'nested', 'work');
    await mkdir(cwd, { recursive: true });
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', remote]);
    return { repo, cwd };
  }

  async function open(id: string) {
    const anchor = createGitMemoryAnchor({ id, rootPath: server });
    const client = await createMemoryClient({ anchor, dataDir, silent: true });
    clients.add(client);
    return client;
  }

  it('retains the origin after switching hosts at the same path, including nested groups', async () => {
    // These synthetic remotes are local Git config only. No fetch or clone.
    const first = 'https://github.com/library/catalog.git';
    const second = 'git@gitlab.com:library/catalog.git';
    const { repo, cwd } = await checkout('station', first);
    expect(detectProject(cwd)).toMatchObject({ gitRemote: first, id: projectId });
    execFileSync('git', ['-C', repo, 'remote', 'set-url', 'origin', second]);
    expect(detectProject(cwd)?.gitRemote).toBe(second);
    const nested = 'ssh://git@gitlab.com/group/library/catalog.git';
    execFileSync('git', ['-C', repo, 'remote', 'set-url', 'origin', nested]);
    expect(detectProject(cwd)).toMatchObject({ gitRemote: nested, id: 'group/library/catalog' });
  });

  it.each([
    'git@forge.example.invalid:library/catalog.git',
    'ssh://git@forge.example.invalid/library/catalog.git',
  ])('keeps a Git topic and its revisions across HTTPS and %s', async ssh => {
    const https = 'https://forge.example.invalid/library/catalog.git';
    const a = await checkout('desktop', https);
    const b = await checkout('other-name', ssh);
    expect(detectProject(a.cwd)).toMatchObject({ id: projectId, gitRemote: https });
    expect(detectProject(b.cwd)).toMatchObject({ id: projectId, gitRemote: ssh });
    const legacy = await createMemoryClient({ projectRoot: a.cwd, dataDir, silent: true });
    clients.add(legacy);
    const { observation: original } = await legacy.store(input('Falconbridge'));
    expect(original.projectId).toBe(projectId);
    await legacy.close();
    for (const { repo } of [a, b]) await rm(repo, { recursive: true, force: true, maxRetries: 5 });
    expect(detectProject(server)).toBeNull();
    await expect(createMemoryClient({ projectRoot: server, dataDir, silent: true })).rejects.toThrow(/No Git repository/);

    const first = await open(original.projectId);
    expect((await first.get(original.id))?.title).toBe('Falconbridge');
    expect((await first.store(input('Amberbridge'))).observation).toMatchObject({ id: original.id, projectId, revisionCount: 2 });
    await first.close();
    const second = await open(original.projectId);
    expect((await second.store(input('Jadebridge'))).observation).toMatchObject({ id: original.id, projectId, revisionCount: 3 });
    await second.close();
    const again = await open(projectId);
    expect(await again.count()).toBe(1);
    expect((await again.history(original.id)).map(row => row.title)).toEqual(['Falconbridge', 'Amberbridge', 'Jadebridge']);
    expect(await again.search({ query: 'Jadebridge', quality: 'fast' })).toMatchObject([{ title: 'Jadebridge' }]);
    await again.resolve([original.id]);
    expect(await again.search({ query: 'Jadebridge', quality: 'fast' })).toEqual([]);
    expect(await again.get(original.id)).toMatchObject({ status: 'resolved', revisionCount: 3 });
    expect(await again.history(original.id)).toEqual([]);
  });

  it('keeps the same topic key separate for two registered Git IDs on one non-Git root', async () => {
    const a = await open(projectId);
    const b = await open('archive/catalog');
    const one = (await a.store(input('Nightbridge'))).observation;
    const two = (await b.store(input('Sunbridge'))).observation;
    expect(one.id).not.toBe(two.id);
    expect(await b.get(one.id)).toBeUndefined();
    expect(await b.history(one.id)).toEqual([]);
    expect(await b.search({ query: 'Nightbridge', quality: 'fast' })).toEqual([]);
    expect(await a.search({ query: 'Sunbridge', quality: 'fast' })).toEqual([]);
    await b.resolve([one.id]);
    expect(await a.get(one.id)).toMatchObject({ status: 'active', revisionCount: 1, title: 'Nightbridge' });
    expect(await b.get(two.id)).toMatchObject({ projectId: 'archive/catalog', title: 'Sunbridge' });
  });
});
