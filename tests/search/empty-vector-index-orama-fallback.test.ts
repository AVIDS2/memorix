import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Observation } from '../../src/types.js';

const state = vi.hoisted(() => ({
  embed: vi.fn(async () => [1, 0]),
  semanticHits: vi.fn(async () => []),
}));
vi.mock('../../src/embedding/provider.js', () => ({
  getEmbeddingProvider: vi.fn(async () => ({ name: 'test-api', dimensions: 2, embed: state.embed })),
  isEmbeddingExplicitlyDisabled: vi.fn(() => false),
  resetProvider: vi.fn(),
}));
vi.mock('../../src/search/semantic-index.js', () => ({
  createSemanticIndexProfile: vi.fn(() => ({ key: 'test-api:2', provider: 'test-api', dimensions: 2 })),
  searchSemanticVectors: state.semanticHits,
  semanticVectorKey: (project: string, id: number) => `${project}:${id}`,
  upsertSemanticVectors: vi.fn(async () => undefined),
}));
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { getObservationStore, initObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { initObservations, resetObservationRuntime } from '../../src/memory/observations.js';
import { insertObservation, makeOramaObservationId, resetDb, searchObservations } from '../../src/store/orama-store.js';

describe('empty persistent vector index with hydrated Orama vectors', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'memorix-vector-query-'));
    await initObservationStore(dir);
    const lexical: Observation = {
      id: 1, entityName: 'example', type: 'discovery', title: 'quasar lexical record',
      narrative: 'quasar text', facts: [], filesModified: [], concepts: [], tokens: 10,
      createdAt: new Date().toISOString(), projectId: 'project-a', status: 'active',
    };
    await getObservationStore().insert(lexical);
    await initObservations(dir);
    await resetDb();
    const now = new Date().toISOString();
    for (const [projectId, observationId] of [['project-a', 2], ['project-b', 3]] as const) {
      await getObservationStore().insert({
        ...lexical, projectId, id: observationId, entityName: 'semantic',
        title: 'distant star', narrative: 'A luminous body',
      });
      await insertObservation({
        id: makeOramaObservationId(projectId, observationId), observationId, projectId,
        entityName: 'semantic', type: 'discovery', title: 'distant star',
        narrative: 'A distant luminous body', facts: '', filesModified: '', concepts: '',
        tokens: 10, createdAt: now, lastAccessedAt: now, accessCount: 0,
        status: 'active', source: 'agent', embedding: [1, 0],
      });
    }
    state.embed.mockClear();
    state.semanticHits.mockClear();
  });
  afterEach(async () => {
    resetObservationRuntime(); resetObservationStore(); closeAllDatabases(); await resetDb();
    await rm(dir, { recursive: true, force: true });
  });
  it('uses the query vector despite lexical hits and excludes another project', async () => {
    const entries = await searchObservations({ query: 'quasar object', projectId: 'project-a', limit: 10, trackAccess: false });
    expect(state.embed).toHaveBeenCalledTimes(1);
    expect(state.semanticHits).toHaveBeenCalled();
    expect(entries.map(entry => entry.id)).toContain(1);
    expect(entries.map(entry => entry.id)).toContain(2);
    expect(entries.map(entry => entry.id)).not.toContain(3);

    state.embed.mockResolvedValueOnce([0, 1]);
    const orthogonal = await searchObservations({ query: 'quasar object', projectId: 'project-a', trackAccess: false });
    expect(orthogonal.map(entry => entry.id)).toEqual([1]);
  });
  it('does not request a query vector in fast mode', async () => {
    await searchObservations({ query: 'quasar object', projectId: 'project-a', quality: 'fast', trackAccess: false });
    expect(state.embed).not.toHaveBeenCalled();
    expect(state.semanticHits).not.toHaveBeenCalled();
  });
});
