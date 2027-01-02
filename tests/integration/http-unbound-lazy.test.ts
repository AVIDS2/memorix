import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createMemorixServer } from '../../src/server.js';
import { getObservationCount, getSearchIndexStatus, resetObservationRuntime } from '../../src/memory/observations.js';
import { getObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { countIndexedDocuments, resetDb } from '../../src/store/orama-store.js';
import { resetMiniSkillStore } from '../../src/store/mini-skill-store.js';
import { resetSessionStore } from '../../src/store/session-store.js';
import { promoteToMiniSkill } from '../../src/skills/mini-skills.js';
import { resetMiniSkillFreshness } from '../../src/memory/freshness.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';

it.each(['1', '10000'])('keeps unbound reads on SQLite at hydration threshold %s', async (threshold) => {
  const root = await mkdtemp(join(tmpdir(), 'mx-unbound-lazy-'));
  vi.stubEnv('MEMORIX_DATA_DIR', join(root, 'data'));
  vi.stubEnv('MEMORIX_ORAMA_HYDRATION_THRESHOLD', threshold);
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
  vi.stubEnv('MEMORIX_LLM', 'off');
  try {
    const runtime = await createMemorixServer(root, undefined, undefined, {
      dashboardMode: 'control-plane',
      allowUntrackedFallback: false, deferProjectInitUntilBound: true, deferProjectRuntimeInit: true,
    });
    expect(runtime.projectId).toBe('__unresolved__');
    const store = getObservationStore();
    expect(store.hasLexicalIndex?.()).toBe(true);
    await store.insert({
      id: 1, projectId: 'workspace/birch57', type: 'decision', entityName: 'books',
      title: '青岚书屋', narrative: '统一身份认证流程', facts: [], filesModified: [],
      concepts: [], tokens: 12, createdAt: new Date().toISOString(), status: 'active',
    });
    const loadAll = vi.spyOn(store, 'loadAll');
    const loadProject = vi.spyOn(store, 'loadByProject');
    const search = (runtime.server as any)._registeredTools.memorix_search.handler;
    const result = await search({ query: '身份认证', scope: 'global', quality: 'fast' });
    expect(result.structuredContent.results).toMatchObject([{ title: '青岚书屋' }]);
    expect(loadAll).not.toHaveBeenCalled();
    expect(loadProject).not.toHaveBeenCalled();
    expect(getObservationCount()).toBe(0);
    expect(await countIndexedDocuments()).toBe(0);
    expect(getSearchIndexStatus().prepared).toBe(false);
    expect(runtime.isExplicitlyBound()).toBe(false);

    // A promoted instruction is indexed separately and may not occur in SQLite observations.
    const source = await store.getById(1);
    await promoteToMiniSkill(join(root, 'data'), 'workspace/birch57', [source!], {
      instruction: 'Follow the mapleworkflow checklist',
    });
    const skill = await search({ query: 'mapleworkflow', scope: 'global', quality: 'fast' });
    expect(skill.structuredContent.results).toMatchObject([{ title: '青岚书屋' }]);
  } finally {
    vi.restoreAllMocks();
    resetObservationRuntime();
    resetObservationStore();
    resetMiniSkillFreshness();
    resetMiniSkillStore();
    resetSessionStore();
    closeAllDatabases();
    await resetDb();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
