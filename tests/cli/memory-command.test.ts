import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MemoryFeedbackStore } from '../../src/memory/feedback.js';
import evidenceCommand from '../../src/cli/commands/evidence.js';
import memoryCommand from '../../src/cli/commands/memory.js';
import { setLLMConfig } from '../../src/llm/provider.js';
import { getAllObservations, resetObservationRuntime } from '../../src/memory/observations.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { getObservationStore, getObservationStoreDataDir, resetObservationStore } from '../../src/store/obs-store.js';
import { resetMiniSkillStore } from '../../src/store/mini-skill-store.js';
import { resetSessionStore } from '../../src/store/session-store.js';
import { resetTeamStore } from '../../src/team/team-store.js';
import { resetDb } from '../../src/store/orama-store.js';

async function runCommand(command: any, args: Record<string, unknown>) {
  const logs: string[] = [];
  const errors: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...parts) => logs.push(parts.map(String).join(' ')));
  const errorSpy = vi.spyOn(console, 'error').mockImplementation((...parts) => errors.push(parts.map(String).join(' ')));
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    await command.run?.({ args, rawArgs: [], cmd: command } as any);
    return { stdout: logs.join('\n'), stderr: errors.join('\n'), exitCode: process.exitCode ?? 0 };
  } finally {
    process.exitCode = previousExitCode;
    logSpy.mockRestore();
    errorSpy.mockRestore();
  }
}

describe('memory store CLI argument coercion', () => {
  const originalCwd = process.cwd();
  const originalDataDir = process.env.MEMORIX_DATA_DIR;
  const originalEmbedding = process.env.MEMORIX_EMBEDDING;
  let root = '';
  let project = '';

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'memorix-memory-cli-'));
    project = path.join(root, 'project');
    mkdirSync(project, { recursive: true });
    writeFileSync(path.join(project, 'README.md'), '# test\n', 'utf8');
    execSync('git init', { cwd: project, stdio: 'ignore' });
    execSync('git config user.email test@example.com', { cwd: project, stdio: 'ignore' });
    execSync('git config user.name "Memorix Test"', { cwd: project, stdio: 'ignore' });
    process.chdir(project);
    process.env.MEMORIX_DATA_DIR = path.join(root, 'data');
    process.env.MEMORIX_EMBEDDING = 'off';
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    if (originalDataDir === undefined) delete process.env.MEMORIX_DATA_DIR;
    else process.env.MEMORIX_DATA_DIR = originalDataDir;
    if (originalEmbedding === undefined) delete process.env.MEMORIX_EMBEDDING;
    else process.env.MEMORIX_EMBEDDING = originalEmbedding;
    resetObservationRuntime();
    resetObservationStore();
    resetMiniSkillStore();
    resetSessionStore();
    resetTeamStore();
    await resetDb();
    closeAllDatabases();
    rmSync(root, { recursive: true, force: true });
  });

  it('expands only the selected search hits using the same scoped detail read', async () => {
    const engine = await import('../../src/compact/engine.js');
    const search = vi.spyOn(engine, 'compactSearch');
    const detail = vi.spyOn(engine, 'compactDetail');
    try {
      for (const name of ['east', 'west', 'north']) {
        const stored = await runCommand(memoryCommand, {
          _: ['store'], title: `Harbor ${name}`, text: `Harbor note from ${name}`, json: true,
        });
        expect(stored.exitCode).toBe(0);
      }
      const args = { _: ['search'], query: 'Harbor', limit: '2', quality: 'fast', json: true };
      const compact = JSON.parse((await runCommand(memoryCommand, args)).stdout);
      expect(compact).not.toHaveProperty('documents');
      expect(detail).not.toHaveBeenCalled();

      const expanded = await runCommand(memoryCommand, { ...args, 'include-details': true });
      expect(expanded.exitCode).toBe(0);
      const { project, entries, retrieval, documents } = JSON.parse(expanded.stdout);
      expect(search).toHaveBeenCalledTimes(2);
      expect(entries.map(({ id }: { id: number }) => id)).toEqual(compact.entries.map(({ id }: { id: number }) => id));
      expect(entries).toHaveLength(2);
      expect(retrieval.resultCount).toBe(2);
      expect(detail).toHaveBeenCalledTimes(1);
      expect(detail).toHaveBeenCalledWith(
        entries.map(({ id }: { id: number }) => ({ id, projectId: project.id })),
        { reader: expect.objectContaining({ projectId: project.id }) },
      );
      expect(documents).toEqual(entries.map(({ id, title }: { id: number; title: string }) =>
        expect.objectContaining({ projectId: project.id, observationId: id, title, narrative: expect.stringContaining('Harbor note') })));
    } finally {
      search.mockRestore();
      detail.mockRestore();
    }
  });

  it('returns an empty documents list without a detail lookup for an empty search', async () => {
    const engine = await import('../../src/compact/engine.js');
    const detail = vi.spyOn(engine, 'compactDetail');
    try {
      const result = await runCommand(memoryCommand, {
        _: ['search'], query: 'nothing', 'include-details': true, json: true,
      });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ entries: [], documents: [] });
      expect(detail).not.toHaveBeenCalled();
    } finally {
      detail.mockRestore();
    }
  });

  it('does not expand a mini-skill as an observation or drop the project from a hit', async () => {
    const engine = await import('../../src/compact/engine.js');
    const search = vi.spyOn(engine, 'compactSearch');
    const detail = vi.spyOn(engine, 'compactDetail');
    try {
      const { observation } = JSON.parse((await runCommand(memoryCommand, {
        _: ['store'], title: 'Fixture', text: 'Do not return this body.', json: true,
      })).stdout);
      const { id, projectId } = observation;
      await getObservationStore().insert({
        ...observation, id: id + 1, narrative: 'Private body', visibility: 'personal', createdByAgentId: 'other',
      });
      const base = { id, time: '', type: observation.type, icon: '', title: 'Hit', tokens: 1 };
      search.mockResolvedValueOnce({
        entries: [
          { ...base, documentType: 'mini-skill', projectId },
          { ...base, projectId: 'another/project' },
          { ...base, id: id + 1 },
        ],
        formatted: '', totalTokens: 0, receipt: {} as Awaited<ReturnType<typeof engine.compactSearch>>['receipt'],
      });
      const result = await runCommand(memoryCommand, {
        _: ['search'], query: 'Hit', 'include-details': true, json: true,
      });
      expect(result.exitCode).toBe(0);
      expect(detail).toHaveBeenCalledWith(
        [{ id, projectId: 'another/project' }, { id: id + 1, projectId }],
        { reader: expect.objectContaining({ projectId }) },
      );
      expect(JSON.parse(result.stdout).documents).toEqual([]);
    } finally {
      detail.mockRestore();
      search.mockRestore();
    }
  });

  it('requires JSON for search details', async () => {
    const result = await runCommand(memoryCommand, { _: ['search'], query: 'test', 'include-details': true });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('--json');
    expect(result.stdout).toBe('');
  });

  it('flushes pending API embeddings after printing search results', async () => {
    const shared = await import('../../src/cli/commands/operator-shared.js');
    const api = await import('../../src/embedding/api-provider.js');
    const emit = vi.spyOn(shared, 'emitResult');
    const flush = vi.spyOn(api, 'flushPendingApiEmbeddingCache').mockResolvedValue(undefined);
    try {
      const result = await runCommand(memoryCommand, { _: ['search'], query: 'cache', json: true });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout).entries).toEqual(expect.any(Array));
      expect(flush).toHaveBeenCalledTimes(1);
      expect(emit).toHaveBeenCalledBefore(flush);
    } finally {
      flush.mockRestore();
      emit.mockRestore();
    }
  });

  it('reads the latest active project topic exactly and keeps similarly named topics distinct', async () => {
    const topicKey = 'env/LAB_CACHE';
    const call = (action: string, extra = {}) => runCommand(memoryCommand, { _: [action], topicKey, json: true, ...extra });
    const first = JSON.parse((await call('store', { text: 'LAB_CACHE=drive-one' })).stdout).observation;
    await call('store', { topicKey: 'env/LAB_CACHE_ALT', text: 'unrelated note' });
    await call('store', { text: 'LAB_CACHE=drive-two' });
    const result = await call('detail');
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).documents).toMatchObject([{
      observationId: first.id, narrative: 'LAB_CACHE=drive-two', revisionCount: 2,
    }]);
    expect((await call('detail', { topicKey: 'env/lab_cache' })).exitCode).not.toBe(0);
    expect((await call('detail', { id: String(first.id) })).exitCode).not.toBe(0);
    await call('resolve', { id: String(first.id), topicKey: undefined });
    expect((await call('detail')).exitCode).not.toBe(0);
  });

  it('does not leak a credential through the generated topic or accept a credential key', async () => {
    const text = 'LAB_TOKEN=sampleSensitiveValue';
    const result = await runCommand(memoryCommand, { _: ['store'], text, json: true });
    expect(result.stdout.toLowerCase()).not.toContain('samplesensitivevalue');
    const bad = await runCommand(memoryCommand, { _: ['store'], text: 'note', topicKey: text, json: true });
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stdout + bad.stderr).not.toContain('sampleSensitiveValue');
  });

  it('stores a joined narrative when --text arrives as a repeated-flag array', async () => {
    // Citty accumulates repeated string flags into an array, and Windows
    // PowerShell 5.1 can split one long quoted argument into argv fragments
    // that re-introduce the flag mid-value. See issue #194.
    const result = await runCommand(memoryCommand, {
      _: ['store'],
      text: ['opencode upgrade: run', 'upgrade note after the quoted section'],
      json: true,
    });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toContain('named?.trim');
    const parsed = JSON.parse(result.stdout);
    expect(parsed.observation.narrative).toBe(
      'opencode upgrade: run upgrade note after the quoted section',
    );
  });

  it('restricts projected evidence and path updates to canonical project-visible observations', async () => {
    const { observation } = JSON.parse((await runCommand(memoryCommand, {
      _: ['store'], title: 'Initially shared', text: 'Hidden after capture.', files: 'private.ts', json: true,
    })).stdout);
    const store = getObservationStore();
    const check = (action: string, args = {}) => runCommand(evidenceCommand, { action, json: true, ...args });
    const id = String(observation.id);
    expect((await check('get', { id })).exitCode).toBe(0);
    await store.insert({ ...observation, visibility: 'personal', createdByAgentId: 'private-agent' });
    await store.insert({ ...observation, id: observation.id + 1, visibility: 'team' });
    await store.insert({ ...observation, id: observation.id + 2, title: 'Visible',
      filesModified: ['public.ts'], narrative: 'Allowed' });
    expect(JSON.parse((await check('list')).stdout).cards).toEqual([]);
    for (const action of ['get', 'events']) {
      const result = await check(action, { id });
      expect(result.stdout).not.toContain('Hidden after capture');
      expect(result.exitCode).toBe(1);
    }
    expect(JSON.parse((await check('sync')).stdout).synced).toBe(1);
    const listed = JSON.parse((await check('list')).stdout);
    expect(listed.cards.map((card: { title: string }) => card.title)).toEqual(['Visible']);
    expect(JSON.parse((await check('stale', { paths: 'private.ts' })).stdout).staleMarked).toBe(0);
    expect(JSON.parse((await check('stale', { paths: 'public.ts' })).stdout).staleMarked).toBe(1);
  });

  it('checks exact untracked sources, explains dependency changes and rejects foreign receipts', async () => {
    writeFileSync(path.join(project, 'package.json'), '{"version":"1"}');
    const saved = await runCommand(memoryCommand, {
      _: ['store'], text: 'Use the current local package version.', files: 'package.json', json: true,
    });
    const { observation } = JSON.parse(saved.stdout);
    const id = 'obs:' + observation.id + '@' + observation.projectId;
    const check = (action: string, extra = {}) => runCommand(evidenceCommand, { action, id, json: true, ...extra });
    const preview = await check('check');
    expect(preview.exitCode, preview.stderr).toBe(0);
    const { snapshot } = JSON.parse(preview.stdout).result;
    expect(snapshot).toMatch(/^[0-9a-f]{64}$/);
    expect((await check('pin', { snapshot })).exitCode).toBe(0);
    writeFileSync(path.join(project, 'package.json'), '{"version":"2"}');
    const changed = await check('check');
    expect(JSON.parse(changed.stdout).result).toMatchObject({ status: 'changed', files: [{ reason: 'dependency' }] });
    expect((await check('unpin', { id: 'obs:' + observation.id + '@other/project' })).exitCode).toBe(1);
    expect((await check('unpin')).exitCode).toBe(0);
  });

  it('coerces repeated scalar flags on the store path instead of throwing a TypeError', async () => {
    const result = await runCommand(memoryCommand, {
      _: ['store'],
      text: ['fragment one', 'fragment two'],
      title: ['Upgrade', 'note'],
      topicKey: ['upgrade', 'note'],
      entity: ['cli', 'memory'],
      facts: ['a,b', 'c'],
      json: true,
    });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    const parsed = JSON.parse(result.stdout);
    expect(parsed.observation.narrative).toBe('fragment one fragment two');
    expect(parsed.observation.title).toBe('Upgrade note');
    expect(parsed.observation.topicKey).toBe('upgrade note');
    expect(parsed.observation.entityName).toBe('cli memory');
    expect(parsed.observation.facts).toEqual(['a', 'b', 'c']);
  });

  it('initializes the project memory LLM before checking deduplicate availability', async () => {
    const originalKeys = {
      apiKey: process.env.MEMORIX_LLM_API_KEY,
      provider: process.env.MEMORIX_LLM_PROVIDER,
      model: process.env.MEMORIX_LLM_MODEL,
      baseUrl: process.env.MEMORIX_LLM_BASE_URL,
    };
    process.env.MEMORIX_LLM_API_KEY = 'test-memory-key';
    process.env.MEMORIX_LLM_PROVIDER = 'openai';
    process.env.MEMORIX_LLM_MODEL = 'test-memory-model';
    process.env.MEMORIX_LLM_BASE_URL = 'http://127.0.0.1:9/v1';

    try {
      const result = await runCommand(memoryCommand, {
        _: ['deduplicate'],
        dryRun: true,
        json: true,
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain('LLM not configured');
      expect(JSON.parse(result.stdout)).toMatchObject({ project: { id: expect.any(String) } });
    } finally {
      setLLMConfig(null);
      for (const [key, value] of Object.entries({
        MEMORIX_LLM_API_KEY: originalKeys.apiKey,
        MEMORIX_LLM_PROVIDER: originalKeys.provider,
        MEMORIX_LLM_MODEL: originalKeys.model,
        MEMORIX_LLM_BASE_URL: originalKeys.baseUrl,
      })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('ranks across graph pages and suppresses withheld observations from all packet fields', async () => {
    const { observation: seed } = JSON.parse((await runCommand(memoryCommand, {
      _: ['store'], title: 'Orchardcache deployment', text: 'Use the orchardcache deployment checks.',
      entity: 'release', facts: 'Validate caches', json: true,
    })).stdout);
    const store = getObservationStore();
    const feedback = new MemoryFeedbackStore();
    await feedback.init(getObservationStoreDataDir());
    for (let i = 1; i <= 530; i++) {
      await store.insert({ ...seed, id: seed.id + i, entityName: 'unrelated-' + i,
        title: 'Ordinary entry ' + i, narrative: 'Other decisions.', facts: ['Other facts'] });
    }
    const neighbor = { ...seed, id: seed.id + 531, entityName: 'sidecar', title: 'Adjacent detail',
      narrative: 'Check the logs.', relatedEntities: ['release'], facts: [], concepts: [], filesModified: [] };
    await store.insert(neighbor);
    for (const [i, change] of [
      { visibility: 'personal', createdByAgentId: 'another' }, { status: 'archived' },
      { validUntil: '2000-01-01T00:00:00Z' }, { supersededBy: seed.id }, { admissionState: 'candidate' },
      { valueCategory: 'ephemeral' }, { projectId: 'other/owner' }, {},
    ].entries()) {
      await store.insert({ ...seed, id: seed.id + 532 + i, title: 'WITHHELD orchardcache ' + i, ...change });
    }
    feedback.record({ projectId: seed.projectId, candidateKind: 'observation',
      candidateId: String(seed.id + 539), signal: 'user-correction', sourceRef: 'fixture' });
    const read = async () => JSON.parse((await runCommand(memoryCommand, {
      _: ['graph-context'], query: 'orchardcache deployment', graphLimit: '1', json: true,
    })).stdout).packet;
    const packet = await read();
    expect(JSON.stringify(packet).includes('WITHHELD')).toBe(false);
    expect(packet.memories.map((item: any) => item.id)).toEqual([seed.id, neighbor.id]);
    expect(packet.evidence[0].sourceObservationIds).toEqual([seed.id]);
    expect(packet.audit.summary.total).toBeLessThanOrEqual(259);
    expect(packet.summary).toContain('532');
    const event = { projectId: seed.projectId, candidateKind: 'observation' as const,
      candidateId: String(neighbor.id), sourceRef: 'fixture' };
    feedback.record({ ...event, signal: 'code-conflict' });
    expect(JSON.stringify(await read())).not.toContain('Adjacent detail');
    feedback.record({ ...event, signal: 'verification-success' });
    expect((await read()).evidence[0].id).toBe(neighbor.id);
  });

  it('reads newest visible rows beyond a page of private observations', async () => {
    const { observation } = JSON.parse((await runCommand(memoryCommand, {
      _: ['store'], title: 'Public decision', text: 'A project-wide decision.', json: true,
    })).stdout);
    const store = getObservationStore();
    for (let i = 1; i <= 33; i++) {
      await store.insert({ ...observation, id: observation.id + i, visibility: 'personal',
        createdByAgentId: 'private-agent', createdAt: '2099-03-01T00:00:00.000Z' });
    }
    const result = await runCommand(memoryCommand, { _: ['recent'], limit: '1', json: true });
    expect(JSON.parse(result.stdout).observations.map((row: { id: number }) => row.id)).toEqual([observation.id]);
  });

  it('serves memory subcommands from the durable store when large-corpus lazy mode is active', async () => {
    const originalThreshold = process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD;
    const originalKeys = {
      apiKey: process.env.MEMORIX_LLM_API_KEY,
      provider: process.env.MEMORIX_LLM_PROVIDER,
      model: process.env.MEMORIX_LLM_MODEL,
      baseUrl: process.env.MEMORIX_LLM_BASE_URL,
    };

    try {
      const first = JSON.parse((await runCommand(memoryCommand, {
        _: ['store'],
        title: 'Lazy mode cache decision',
        text: 'Keep large SQLite stores lazy when reading observations from the CLI.',
        entity: 'lazy-store',
        facts: 'sqlite stays lazy,cli reads durable store',
        json: true,
      })).stdout);
      const second = JSON.parse((await runCommand(memoryCommand, {
        _: ['store'],
        title: 'Lazy mode cache decision follow-up',
        text: 'Keep large SQLite stores lazy when reading observations from the CLI and avoid hydrating all rows.',
        entity: 'lazy-store',
        facts: 'sqlite stays lazy,cli avoids loadAll',
        json: true,
      })).stdout);

      // Seed a foreign-project observation to verify cross-project isolation in lazy mode.
      const store = getObservationStore();
      const foreignId = (await store.loadIdCounter()) + 10;
      await store.insert({
        id: foreignId,
        projectId: 'other-owner/other-repo',
        entityName: 'foreign-entity',
        type: 'discovery',
        title: 'Foreign project memory',
        narrative: 'Should never appear in this project CLI scope.',
        facts: ['foreign only'],
        concepts: [],
        filesRead: [],
        filesModified: [],
        tokens: 12,
        status: 'active',
        createdAt: new Date().toISOString(),
        source: 'manual',
      });
      await store.saveIdCounter(foreignId + 1);

      // Force lazy mode (durable count 3 >= threshold 2) on a fresh runtime with empty observations[].
      process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD = '2';
      resetObservationRuntime();
      resetObservationStore();
      resetMiniSkillStore();
      resetSessionStore();
      resetTeamStore();
      await resetDb();
      closeAllDatabases();

      // 1. recent
      const recentRes = await runCommand(memoryCommand, { _: ['recent'], limit: '10', json: true });
      expect(recentRes.exitCode).toBe(0);
      const recentJson = JSON.parse(recentRes.stdout);
      expect(recentJson.observations.map((o: { id: number }) => o.id)).toEqual([
        second.observation.id,
        first.observation.id,
      ]);
      expect(getAllObservations()).toHaveLength(0);

      // 2. graph-context
      const graphRes = await runCommand(memoryCommand, {
        _: ['graph-context'],
        query: 'lazy sqlite store',
        json: true,
      });
      expect(graphRes.exitCode).toBe(0);
      const graphJson = JSON.parse(graphRes.stdout);
      expect(graphJson.packet.memories.length).toBeGreaterThan(0);
      expect(graphJson.packet.entities.some((e: { name: string }) => e.name === 'lazy-store')).toBe(true);
      expect(getAllObservations()).toHaveLength(0);

      // 3. project-md --dry-run
      const projectMdRes = await runCommand(memoryCommand, {
        _: ['project-md'],
        dryRun: true,
        json: true,
      });
      expect(projectMdRes.exitCode).toBe(0);
      expect(JSON.parse(projectMdRes.stdout).stats.observations).toBe(2);
      expect(getAllObservations()).toHaveLength(0);

      // 4. promote (mini-skill)
      const promoteRes = await runCommand(memoryCommand, {
        _: ['promote'],
        ids: `${first.observation.id},${foreignId}`,
        json: true,
      });
      expect(promoteRes.exitCode).toBe(0);
      expect(JSON.parse(promoteRes.stdout).sourceObservationIds).toEqual([first.observation.id]);
      expect(getAllObservations()).toHaveLength(0);

      // 5. long-term promote
      const ltForeignRes = await runCommand(memoryCommand, {
        _: ['long-term', 'promote'],
        fromObservation: String(foreignId),
        kind: 'semantic',
        scope: 'project',
        json: true,
      });
      expect(ltForeignRes.exitCode).toBe(1);

      const ltRes = await runCommand(memoryCommand, {
        _: ['long-term', 'promote'],
        fromObservation: String(first.observation.id),
        kind: 'semantic',
        scope: 'project',
        json: true,
      });
      expect(ltRes.exitCode).toBe(0);
      expect(JSON.parse(ltRes.stdout).sourceObservationId).toBe(first.observation.id);
      expect(getAllObservations()).toHaveLength(0);

      // 6. deduplicate --dry-run (sees the 2 active observations instead of reporting < 2)
      process.env.MEMORIX_LLM_API_KEY = 'test-memory-key';
      process.env.MEMORIX_LLM_PROVIDER = 'openai';
      process.env.MEMORIX_LLM_MODEL = 'test-memory-model';
      process.env.MEMORIX_LLM_BASE_URL = 'http://127.0.0.1:9/v1';
      const dedupRes = await runCommand(memoryCommand, {
        _: ['deduplicate'],
        dryRun: true,
        json: true,
      });
      expect(dedupRes.exitCode).toBe(0);
      expect(JSON.parse(dedupRes.stdout).plan.scanned).toBe(2);
      expect(getAllObservations()).toHaveLength(0);

      // 7. resolve (--dry-run and real)
      const resolveDryRes = await runCommand(memoryCommand, {
        _: ['resolve'],
        ids: `${first.observation.id},${foreignId}`,
        dryRun: true,
        json: true,
      });
      expect(resolveDryRes.exitCode).toBe(0);
      expect(JSON.parse(resolveDryRes.stdout)).toMatchObject({
        wouldResolve: [first.observation.id],
        unavailableIds: [foreignId],
      });

      const resolveRes = await runCommand(memoryCommand, {
        _: ['resolve'],
        id: String(first.observation.id),
        json: true,
      });
      expect(resolveRes.exitCode).toBe(0);
      expect(JSON.parse(resolveRes.stdout).result.resolved).toEqual([first.observation.id]);

      const recentAfter = JSON.parse((await runCommand(memoryCommand, {
        _: ['recent'],
        limit: '10',
        json: true,
      })).stdout);
      expect(recentAfter.observations.map((o: { id: number }) => o.id)).toEqual([second.observation.id]);
      expect(getAllObservations()).toHaveLength(0);
    } finally {
      setLLMConfig(null);
      if (originalThreshold === undefined) delete process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD;
      else process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD = originalThreshold;
      for (const [key, value] of Object.entries({
        MEMORIX_LLM_API_KEY: originalKeys.apiKey,
        MEMORIX_LLM_PROVIDER: originalKeys.provider,
        MEMORIX_LLM_MODEL: originalKeys.model,
        MEMORIX_LLM_BASE_URL: originalKeys.baseUrl,
      })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
