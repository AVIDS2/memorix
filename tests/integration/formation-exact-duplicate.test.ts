import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/embedding/provider.js', () => ({
  getEmbeddingProvider: async () => null,
  isVectorSearchAvailable: async () => false,
  isEmbeddingExplicitlyDisabled: () => true,
  resetProvider: () => {},
}));

vi.mock('../../src/llm/provider.js', () => ({
  initLLM: () => null,
  isLLMEnabled: () => false,
  getLLMConfig: () => null,
  setLLMConfig: () => {},
}));

vi.mock('../../src/config.js', () => ({
  getLLMApiKey: () => null,
  getLLMProvider: () => 'openai',
  getLLMModel: (fallback?: string) => fallback ?? 'gpt-4.1-nano',
  getLLMBaseUrl: (fallback?: string) => fallback ?? 'https://api.openai.com/v1',
}));

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMemorixServer } from '../../src/server.js';
import { resetDb } from '../../src/store/orama-store.js';
import { getObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { resetResolvedConfigCache } from '../../src/config/resolved-config.js';
import { resetTomlConfigCache } from '../../src/config/toml-loader.js';

function getHandler(server: any, name: string): (args: Record<string, unknown>) => Promise<any> {
  const handler = server._registeredTools?.[name]?.handler;
  expect(handler).toBeTypeOf('function');
  return handler;
}

function toolText(result: any): string {
  return (result?.content ?? [])
    .filter((item: any) => item?.type === 'text')
    .map((item: any) => item.text)
    .join('\n');
}

async function storedIds(projectId: string): Promise<number[]> {
  return (await getObservationStore().loadAll())
    .filter(observation => observation.projectId === projectId)
    .map(observation => observation.id)
    .sort((a, b) => a - b);
}

describe('Formation exact duplicate through memorix_store', () => {
  const previousDataDir = process.env.MEMORIX_DATA_DIR;
  const previousFormationMode = process.env.MEMORIX_FORMATION_MODE;
  let root = '';
  let projectDir = '';
  let dataDir = '';

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'memorix-exact-duplicate-'));
    projectDir = path.join(root, 'project');
    dataDir = path.join(root, 'data');
    await fs.mkdir(path.join(projectDir, '.git'), { recursive: true });
    await fs.writeFile(path.join(projectDir, 'package.json'), JSON.stringify({
      name: 'formation-exact-duplicate-test',
      version: '1.0.0',
    }));
    process.env.MEMORIX_DATA_DIR = dataDir;
    process.env.MEMORIX_FORMATION_MODE = 'active';
    resetTomlConfigCache();
    resetResolvedConfigCache();
    resetObservationStore();
    await resetDb();
  });

  afterEach(async () => {
    if (previousDataDir === undefined) delete process.env.MEMORIX_DATA_DIR;
    else process.env.MEMORIX_DATA_DIR = previousDataDir;
    if (previousFormationMode === undefined) delete process.env.MEMORIX_FORMATION_MODE;
    else process.env.MEMORIX_FORMATION_MODE = previousFormationMode;
    resetTomlConfigCache();
    resetResolvedConfigCache();
    resetObservationStore();
    await resetDb();
    closeAllDatabases();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('skips an identical second store and reports the existing observation id', async () => {
    const { server, projectId } = await createMemorixServer(
      projectDir,
      undefined,
      undefined,
      { toolProfile: 'micro' } as any,
    );
    const store = getHandler(server as any, 'memorix_store');
    const input = {
      entityName: 'auth-module',
      type: 'decision',
      title: 'Use Redis-backed session cache',
      narrative: 'Session cache uses Redis on port 6379 with a 30 minute timeout.',
      facts: ['Session cache: Redis', 'Timeout: 30m'],
    };

    const first = await store(input);
    expect(first.isError).not.toBe(true);
    expect(toolText(first)).toContain('#1');

    const second = await store(input);
    expect(second.isError).not.toBe(true);
    expect(toolText(second)).toContain('[SKIP] Formation DISCARD');
    expect(toolText(second)).toContain('#1');
    expect(await storedIds(projectId)).toEqual([1]);
  }, 60_000);

  it('still finds the duplicate when 30 other observations exist', async () => {
    const { server, projectId } = await createMemorixServer(
      projectDir,
      undefined,
      undefined,
      { toolProfile: 'micro' } as any,
    );
    const store = getHandler(server as any, 'memorix_store');
    for (let index = 1; index <= 30; index++) {
      const stored = await store({
        entityName: `background-${index}`,
        type: 'discovery',
        title: `Background component note ${index}`,
        narrative: `Background record ${index} documents queue worker behaviour for component ${index}.`,
        facts: [`Component: background-${index}`],
      });
      expect(stored.isError).not.toBe(true);
    }
    const input = {
      entityName: 'quorum-store',
      type: 'gotcha',
      title: 'Quorum lease expires after failover',
      narrative: 'A quorum lease expires after 45 seconds when the primary replica fails over.',
      facts: ['Quorum lease: 45s'],
    };

    const first = await store(input);
    expect(toolText(first)).toContain('#31');
    const second = await store(input);
    expect(toolText(second)).toContain('[SKIP] Formation DISCARD');
    expect(toolText(second)).toContain('#31');
    expect(await storedIds(projectId)).toHaveLength(31);
  }, 90_000);

  it('stores two records when the narrative differs by a number, negation or case', async () => {
    const { server, projectId } = await createMemorixServer(
      projectDir,
      undefined,
      undefined,
      { toolProfile: 'micro' } as any,
    );
    const store = getHandler(server as any, 'memorix_store');
    const base = {
      entityName: 'retry-policy',
      type: 'decision',
      title: 'Worker retry budget',
      narrative: 'Worker retry budget is 5 attempts per batch.',
    };
    // Each pair differs only by one digit, one negation word or letter case.
    const pairs = [
      [base, { ...base, narrative: 'Worker retry budget is 6 attempts per batch.' }],
      [
        { ...base, title: 'Negative retry budget', narrative: 'Worker retry budget does enable 5 attempts per batch.' },
        { ...base, title: 'Negative retry budget', narrative: 'Worker retry budget does not enable 5 attempts per batch.' },
      ],
      [
        {
          entityName: 'cache-policy',
          type: 'decision',
          title: 'Compression settings for responses',
          narrative: 'Enable response compression with gzip for all API responses.',
        },
        {
          entityName: 'cache-policy',
          type: 'decision',
          title: 'Compression settings for responses',
          narrative: 'Enable response compression with gzip for all api responses.',
        },
      ],
    ];
    for (const [firstInput, secondInput] of pairs) {
      const first = await store(firstInput);
      expect(first.isError).not.toBe(true);
      const second = await store(secondInput);
      expect(second.isError).not.toBe(true);
      expect(toolText(second)).toContain('[OK] Stored');
    }
    expect(await storedIds(projectId)).toHaveLength(6);
  }, 90_000);

  it('stores two records when the second write adds filesModified or relatedCommits', async () => {
    const { server, projectId } = await createMemorixServer(
      projectDir,
      undefined,
      undefined,
      { toolProfile: 'micro' } as any,
    );
    const store = getHandler(server as any, 'memorix_store');
    const base = {
      entityName: 'storage-layout',
      type: 'decision',
      title: 'Store snapshots beside the ledger',
      narrative: 'Snapshot files stay beside the ledger directory for local recovery.',
    };

    expect((await store(base)).isError).not.toBe(true);
    const withFiles = await store({ ...base, filesModified: ['src/storage/snapshot.ts'] });
    expect(withFiles.isError).not.toBe(true);
    expect(toolText(withFiles)).toContain('[OK] Stored');

    const secondBase = {
      entityName: 'migration-policy',
      type: 'decision',
      title: 'Run migrations before workers start',
      narrative: 'Database migrations run before queue workers accept new jobs.',
    };
    expect((await store(secondBase)).isError).not.toBe(true);
    const withCommit = await store({ ...secondBase, relatedCommits: ['abc1234'] });
    expect(withCommit.isError).not.toBe(true);
    expect(toolText(withCommit)).toContain('[OK] Stored');
    expect(await storedIds(projectId)).toHaveLength(4);
  }, 90_000);

  it('stores a project write when an identical personal record exists', async () => {
    const { server, projectId } = await createMemorixServer(
      projectDir,
      undefined,
      undefined,
      { toolProfile: 'team' } as any,
    );
    const start = getHandler(server as any, 'memorix_session_start');
    const started = await start({ agent: 'duplicate-owner', agentType: 'codex', joinTeam: true });
    expect(toolText(started)).toContain('Agent ID:');
    const store = getHandler(server as any, 'memorix_store');
    const input = {
      entityName: 'personal-prefs',
      type: 'decision',
      title: 'Keep local preview cache enabled',
      narrative: 'Local preview cache stays enabled for faster rendering during development.',
    };

    const personal = await store({ ...input, visibility: 'personal' });
    expect(personal.isError).not.toBe(true);
    expect(toolText(personal)).toContain('#1');
    const project = await store({ ...input, visibility: 'project' });
    expect(project.isError).not.toBe(true);
    expect(toolText(project)).toContain('[OK] Stored');
    expect(toolText(project)).toContain('#2');
    expect(await storedIds(projectId)).toEqual([1, 2]);
  }, 90_000);

  it('stores the record again after the existing one is archived', async () => {
    const { server, projectId } = await createMemorixServer(
      projectDir,
      undefined,
      undefined,
      { toolProfile: 'micro' } as any,
    );
    const store = getHandler(server as any, 'memorix_store');
    const resolve = getHandler(server as any, 'memorix_resolve');
    const input = {
      entityName: 'release-policy',
      type: 'decision',
      title: 'Verify signed artifacts before publishing',
      narrative: 'Publishing checks the signed artifact manifest before uploading packages.',
    };

    expect((await store(input)).isError).not.toBe(true);
    const archived = await resolve({ ids: [1], status: 'archived' });
    expect(archived.isError).not.toBe(true);
    expect(toolText(archived)).toContain('Resolved 1 observation');
    const restored = await store(input);
    expect(restored.isError).not.toBe(true);
    expect(toolText(restored)).toContain('[OK] Stored');
    expect(toolText(restored)).toContain('#2');
    expect(await storedIds(projectId)).toEqual([1, 2]);
  }, 90_000);

  it('stores an unkeyed duplicate when the existing record has a topicKey', async () => {
    const { server, projectId } = await createMemorixServer(
      projectDir,
      undefined,
      undefined,
      { toolProfile: 'micro' } as any,
    );
    const store = getHandler(server as any, 'memorix_store');
    const input = {
      entityName: 'ops-migrations',
      type: 'decision',
      title: 'Run migrations before workers',
      narrative: 'Database migrations run before queue workers accept new jobs.',
    };

    const keyed = await store({ ...input, topicKey: 'ops/migration-order' });
    expect(keyed.isError).not.toBe(true);
    expect(toolText(keyed)).toContain('#1');
    const unkeyed = await store(input);
    expect(unkeyed.isError).not.toBe(true);
    expect(toolText(unkeyed)).toContain('[OK] Stored');
    expect(toolText(unkeyed)).toContain('#2');
    expect(await storedIds(projectId)).toEqual([1, 2]);
  }, 90_000);

  it('stores two records when the narrative differs only by whitespace or indentation', async () => {
    const { server, projectId } = await createMemorixServer(
      projectDir,
      undefined,
      undefined,
      { toolProfile: 'micro' } as any,
    );
    const store = getHandler(server as any, 'memorix_store');
    const input = {
      entityName: 'release-checklist',
      type: 'decision',
      title: 'Run release smoke checks',
      narrative: 'Release checklist\nchecks smoke tests before upload and publish.',
    };

    expect((await store(input)).isError).not.toBe(true);
    const indented = await store({
      ...input,
      narrative: 'Release checklist\n  checks smoke tests before upload and publish.',
    });
    expect(indented.isError).not.toBe(true);
    expect(toolText(indented)).toContain('[OK] Stored');
    expect(toolText(indented)).toContain('#2');
    expect(await storedIds(projectId)).toEqual([1, 2]);
  }, 90_000);
});
