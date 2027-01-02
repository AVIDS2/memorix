import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initAliasRegistry, resetAliasCache } from '../../src/project/aliases.js';
import { createGitMemoryAnchor, createMemoryClient, createDeviceMemoryAnchor } from '../../src/sdk.js';

const origin = 'https://atlas.example.invalid/Team/library';
const binding = { origin, projectId: 'legacy/library' };
const remoteProject = { origin, bindings: [binding] };
const record = { entityName: 'binding', type: 'discovery' as const, title: 'Binding history marker', narrative: 'Preserved project history.' };

describe('SDK explicit remote project binding', () => {
  let directory: string;
  let dataDir: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'memorix-binding-'));
    dataDir = join(directory, 'data');
    vi.stubEnv('MEMORIX_EMBEDDING', 'off');
    vi.stubEnv('MEMORIX_DATA_DIR', dataDir);
  });

  afterEach(() => {
    resetAliasCache();
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  });

  it('uses existing project history without a server checkout across client sessions', async () => {
    const anchor = createGitMemoryAnchor({ id: binding.projectId, rootPath: join(directory, 'absent-checkout') });
    const seed = await createMemoryClient({ dataDir, anchor, silent: true });
    try { await seed.store(record); } finally { await seed.close(); }

    const first = await createMemoryClient({ dataDir, remoteProject, silent: true });
    try {
      expect(first.projectId).toBe(binding.projectId);
      expect(first.projectRoot).toBe('');
      expect(existsSync(join(directory, 'absent-checkout'))).toBe(false);
      expect((await first.search({ query: record.title })).map(item => item.title)).toContain(record.title);
      await first.store({ ...record, title: 'Second binding marker' });
    } finally { await first.close(); }

    const second = await createMemoryClient({ dataDir, remoteProject, silent: true });
    try {
      expect((await second.search({ query: 'Second binding marker' })).map(item => item.title)).toContain('Second binding marker');
    } finally { await second.close(); }
  });

  it('keeps a stale local alias out of searches and detail reads', async () => {
    const otherId = 'fork/library';
    const anchor = createGitMemoryAnchor({ id: otherId, rootPath: directory });
    const other = await createMemoryClient({ dataDir, anchor, silent: true });
    let id: number;
    try { id = (await other.store(record)).observation.id; } finally { await other.close(); }
    writeFileSync(join(dataDir, '.project-aliases.json'), JSON.stringify({
      version: 1, groups: [{ canonical: binding.projectId, aliases: [binding.projectId, otherId], rootPaths: [] }],
    }));
    initAliasRegistry(dataDir);
    const client = await createMemoryClient({ dataDir, remoteProject, silent: true });
    try {
      expect(await client.search({ query: record.title })).toEqual([]);
      expect(await client.get(id)).toBeUndefined();
      expect(await client.count()).toBe(0);
    } finally { await client.close(); }
  });

  it.each(['', 'Team/library', 'https://user@atlas.example.invalid/Team/library',
    'https://atlas.example.invalid/Team/../library', 'https://atlas.example.invalid/Team/library.git',
    'https://atlas.example.invalid/Team/library?ref=main'])('rejects noncanonical key %s before initialization', async value => {
    await expect(createMemoryClient({
      dataDir, remoteProject: { origin: value, bindings: [{ origin: value, projectId: binding.projectId }] },
    })).rejects.toThrow();
    expect(existsSync(dataDir)).toBe(false);
  });

  it('requires an explicit service directory and refuses non-Git namespaces', async () => {
    await expect(createMemoryClient({ remoteProject })).rejects.toThrow();
    await expect(createMemoryClient({ remoteProject, dataDir: '.' })).rejects.toThrow();
    for (const projectId of ['device/library', 'workspace/library', 'local/library', '../library']) {
      await expect(createMemoryClient({
        dataDir, remoteProject: { origin, bindings: [{ origin, projectId }] },
      })).rejects.toThrow();
    }
    expect(existsSync(dataDir)).toBe(false);
  });

  it('rejects an unregistered host with the same path without falling back', async () => {
    await expect(createMemoryClient({ dataDir, remoteProject: { ...remoteProject, origin: 'https://other.example.invalid/Team/library' }, silent: true })).rejects.toThrow();
    const client = await createMemoryClient({ dataDir, remoteProject, silent: true });
    try { expect(await client.search({ query: record.title })).toHaveLength(0); } finally { await client.close(); }
  });

  it('rejects conflicting registrations in either direction', async () => {
    const otherOrigin = 'https://other.example.invalid/Team/library';
    for (const bindings of [
      [binding, { origin: otherOrigin, projectId: binding.projectId }],
      [binding, { origin, projectId: 'other/library' }],
    ]) {
      await expect(createMemoryClient({ dataDir, remoteProject: { origin, bindings }, silent: true })).rejects.toThrow();
    }
  });

  it('rejects mixed local selectors', async () => {
    const anchor = createGitMemoryAnchor({ id: 'local/library', rootPath: directory });
    const deviceAnchor = createDeviceMemoryAnchor({ deviceId: 'test-device' });
    for (const selector of [{ projectRoot: directory }, { deviceId: 'test-device' }, { anchor }, { anchor: deviceAnchor }]) {
      await expect(createMemoryClient({ dataDir, remoteProject, ...selector, silent: true })).rejects.toThrow();
    }
  });

  it('does not use a client-supplied projectId to override the trusted binding', async () => {
    const untrusted = { ...remoteProject, projectId: 'other/library' };
    const client = await createMemoryClient({ dataDir, remoteProject: untrusted, silent: true });
    try { expect(client.projectId).toBe(binding.projectId); } finally { await client.close(); }
  });
});
