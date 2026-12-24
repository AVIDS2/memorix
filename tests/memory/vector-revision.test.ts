import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Observation } from '../../src/types.js';
import { getObservationStore, initObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { backfillVectorEmbeddings, getVectorMissingIds, initObservations, prepareSearchIndex, resetObservationRuntime } from '../../src/memory/observations.js';

const mocks = vi.hoisted(() => ({
  write: vi.fn(),
  embed: vi.fn(async () => [[0, 1]]),
  providerOff: vi.fn(() => false),
  available: vi.fn(async () => true),
}));
vi.mock('../../src/search/semantic-index.js', () => ({
  semanticVectorKey: (project: string, id: number) => project + ':' + id,
  semanticIndexEnabled: () => process.env.MEMORIX_SEMANTIC_INDEX !== 'off',
  isSemanticIndexAvailable: mocks.available,
}));
vi.mock('../../src/embedding/provider.js', () => ({
  getEmbeddingProvider: async () => ({ embedBatch: mocks.embed }),
  isEmbeddingExplicitlyDisabled: mocks.providerOff,
}));
vi.mock('../../src/store/orama-store.js', () => ({
  getDb: async () => ({}),
  hydrateIndexForStartup: async () => 1,
  hasObservationVector: () => true,
  getPersistentSemanticVectorIds: async () => new Set(['project:1']),
  getDeferredCachedVectorHydration: () => null,
  getVectorDimensions: () => 2,
  removeObservation: async () => {},
  insertObservation: async () => {},
  makeOramaObservationId: () => 'project:1',
  queueSemanticVector: mocks.write,
}));
vi.mock('../../src/runtime/maintenance-jobs.js', () => ({
  MaintenanceJobStore: class { enqueue() {} },
}));

describe('text edits to existing vector keys', () => {
  let dataDir = '';
  const initial: Observation = {
    id: 1, projectId: 'project', topicKey: 'topic', type: 'decision', entityName: 'project',
    title: 'title', narrative: 'original', facts: ['one'], concepts: [], filesModified: [],
    tokens: 3, createdAt: '2026-01-01T00:00:00Z', status: 'active',
  };
  const edited = { ...initial, narrative: 'revised' };
  async function restart(requirePersistentVectors = false) {
    resetObservationRuntime();
    resetObservationStore();
    closeAllDatabases();
    await initObservations(dataDir);
    await prepareSearchIndex({ awaitMissingVectors: true, requirePersistentVectors });
    return getVectorMissingIds(initial.projectId);
  }
  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'vector-revision-'));
    await (await initObservationStore(dataDir)).insert(initial);
    mocks.write.mockReset();
    mocks.embed.mockClear();
    mocks.providerOff.mockReturnValue(false);
    mocks.available.mockResolvedValue(true);
  });
  afterEach(async () => {
    resetObservationRuntime();
    resetObservationStore();
    closeAllDatabases();
    vi.unstubAllEnvs();
    await rm(dataDir, { recursive: true, force: true });
  });

  it.each([{ title: 'changed' }, { narrative: 'changed' }, { facts: ['changed'] }])(
    'queues an edit despite a cached vector and a matching persistent key %j', async patch => {
      await getObservationStore().atomic(async tx => tx.update({ ...initial, ...patch }));
      expect(await restart()).toEqual([1]);
    },
  );
  it('keeps failed writes pending across restarts in lazy mode', async () => {
    vi.stubEnv('MEMORIX_ORAMA_HYDRATION_THRESHOLD', '1');
    await getObservationStore().update(edited);
    expect(await restart()).toEqual([1]);
    mocks.write.mockRejectedValueOnce(new Error('write failed'));
    expect(await backfillVectorEmbeddings({ projectId: 'project' })).toMatchObject({ failed: 1 });
    expect(await restart()).toEqual([1]);
    expect(mocks.embed).toHaveBeenCalledWith(['title revised one']);
    mocks.write.mockImplementationOnce(async (_dir, record) => record.revision.markPersisted());
    expect(await backfillVectorEmbeddings({ projectId: 'project' })).toMatchObject({ succeeded: 1 });
    expect(await restart()).toEqual([]);
  });

  it('never acknowledges the next edit on behalf of a previous writer', async () => {
    const store = getObservationStore();
    await store.update(edited);
    const earlier = store.vectorRevision!(edited);
    const latest = { ...edited, title: 'third' };
    await store.update(latest);
    const later = store.vectorRevision!(latest);
    expect(earlier.isCurrent()).toBe(false);
    earlier.markPersisted();
    expect(store.pendingVectorEdits!('project')).toEqual(new Set([1]));
    expect(store.pendingVectorEdits!('other')).toEqual(new Set());
    expect(later.isCurrent()).toBe(true);
    later.markPersisted();
    expect(earlier.isCurrent()).toBe(false);
    expect(await restart()).toEqual([]);
  });

  it('rejects a late embedding after newer text has already been confirmed', async () => {
    await getObservationStore().update(edited);
    expect(await restart()).toEqual([1]);
    mocks.embed.mockImplementationOnce(async () => {
      const store = getObservationStore();
      const newer = { ...edited, narrative: 'newer' };
      await store.update(newer);
      store.vectorRevision!(newer).markPersisted();
      return [[0, 1]];
    });
    expect(await backfillVectorEmbeddings({ projectId: 'project' })).toMatchObject({ succeeded: 0 });
    expect(mocks.write).not.toHaveBeenCalled();
    expect(await restart()).toEqual([]);
  });

  it('rejects work captured before an edit and revert to the same text', async () => {
    await getObservationStore().update(edited);
    expect(await restart()).toEqual([1]);
    mocks.embed.mockImplementationOnce(async () => {
      const store = getObservationStore();
      await store.update({ ...edited, narrative: 'third' });
      await store.update(edited);
      return [[0, 1]];
    });
    await backfillVectorEmbeddings({ projectId: 'project' });
    expect(mocks.write).not.toHaveBeenCalled();
    expect(await restart()).toEqual([1]);
  });

  it.each(['provider-off', 'disabled', 'unavailable'])('retains the edit without re-embedding when %s', async mode => {
    await getObservationStore().update(edited);
    mocks.providerOff.mockReturnValue(mode === 'provider-off');
    mocks.available.mockResolvedValue(mode !== 'unavailable');
    if (mode === 'disabled') vi.stubEnv('MEMORIX_SEMANTIC_INDEX', 'off');
    expect(await restart(true)).toEqual([]);
    expect(await restart(true)).toEqual([]);
    expect(getObservationStore().pendingVectorEdits!('project')).toEqual(new Set([1]));
    expect(mocks.embed).not.toHaveBeenCalled();
  });

  it('does not acknowledge a write after the reader scope changed', async () => {
    const store = getObservationStore();
    await store.update(edited);
    const before = store.vectorRevision!(edited);
    await store.update({ ...edited, visibility: 'personal', createdByAgentId: 'owner' });
    before.markPersisted();
    expect(store.pendingVectorEdits!('project')).toEqual(new Set([1]));
  });

  it('invalidates captured work after ACL, lifecycle or removal changes', async () => {
    const store = getObservationStore();
    const original = store.vectorRevision!(initial);
    await store.update({ ...initial, visibility: 'personal', createdByAgentId: 'writer' });
    expect(original.isCurrent()).toBe(false);
    await store.update({ ...initial, status: 'archived' });
    expect(original.isCurrent()).toBe(false);
    await store.remove(initial.id);
    expect(original.isCurrent()).toBe(false);
    expect(store.pendingVectorEdits!('project')).toEqual(new Set());
  });
  it('ignores metadata changes, rollback and removed observations', async () => {
    await getObservationStore().update({ ...initial, status: 'archived', visibility: 'personal' });
    await expect(getObservationStore().atomic(async tx => {
      await tx.update(edited);
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect(await restart()).toEqual([]);
    await getObservationStore().update(edited);
    await getObservationStore().remove(1);
    expect(await restart()).toEqual([]);
  });
});
