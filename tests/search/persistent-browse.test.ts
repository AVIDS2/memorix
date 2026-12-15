import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Observation } from '../../src/types.js';
import { resetProvider } from '../../src/embedding/provider.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import {
  createObservationStore,
  resetObservationStore,
  setObservationStore,
  type ObservationStore,
} from '../../src/store/obs-store.js';

function observation(overrides: Partial<Observation> = {}): Observation {
  return {
    id: 1,
    entityName: 'persistent-browse',
    type: 'decision',
    title: 'Persistent browse observation',
    narrative: 'Durable observation returned by an empty query.',
    facts: [],
    filesModified: [],
    concepts: [],
    tokens: 10,
    createdAt: '2026-01-01T00:00:00.000Z',
    projectId: 'org/persistent',
    status: 'active',
    source: 'agent',
    ...overrides,
  };
}

describe('persistent-mode browse queries', () => {
  let dataDir = '';
  let store: ObservationStore;
  let nextId = 1;
  const originalThreshold = process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD;
  const originalEmbedding = process.env.MEMORIX_EMBEDDING;

  async function seed(overrides: Partial<Observation> = {}): Promise<Observation> {
    const record = observation({ id: nextId++, ...overrides });
    await store.insert(record);
    return record;
  }

  beforeEach(async () => {
    process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD = '1';
    process.env.MEMORIX_EMBEDDING = 'off';
    resetProvider();
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-persistent-browse-'));
    store = await createObservationStore(dataDir);
    setObservationStore(store);
    nextId = 1;
    const { resetDb } = await import('../../src/store/orama-store.js');
    await resetDb();
  });

  afterEach(async () => {
    const { resetDb } = await import('../../src/store/orama-store.js');
    await resetDb();
    resetObservationStore();
    closeAllDatabases();
    resetProvider();
    if (originalThreshold === undefined) delete process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD;
    else process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD = originalThreshold;
    if (originalEmbedding === undefined) delete process.env.MEMORIX_EMBEDDING;
    else process.env.MEMORIX_EMBEDDING = originalEmbedding;
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it('returns newest active observations for empty and whitespace queries', async () => {
    const older = await seed({ title: 'Older active', createdAt: '2026-01-01T00:00:00.000Z' });
    const newer = await seed({ title: 'Newer active', createdAt: '2026-03-01T00:00:00.000Z' });
    await seed({
      title: 'Archived record',
      status: 'archived',
      createdAt: '2026-04-01T00:00:00.000Z',
    });
    await seed({
      title: 'Probe record',
      type: 'probe',
      createdAt: '2026-05-01T00:00:00.000Z',
    });

    const { searchObservations, getLastSearchDiagnostics } = await import('../../src/store/orama-store.js');
    const empty = await searchObservations({
      query: '',
      projectId: 'org/persistent',
      limit: 5,
    });
    expect(empty.map((entry) => entry.id)).toEqual([newer.id, older.id]);
    expect(empty.map((entry) => entry.title)).toEqual(['Newer active', 'Older active']);
    expect(getLastSearchDiagnostics('org/persistent')?.mode).toBe('sqliteBrowse');

    const whitespace = await searchObservations({
      query: '   ',
      projectId: 'org/persistent',
      limit: 5,
    });
    expect(whitespace.map((entry) => entry.id)).toEqual([newer.id, older.id]);
  });

  it('filters by project, status, type, and source', async () => {
    const projectActive = await seed({ title: 'Project active' });
    const projectArchived = await seed({ title: 'Project archived', status: 'archived' });
    const projectGit = await seed({ title: 'Project git', type: 'gotcha', source: 'git' });
    const otherManual = await seed({
      title: 'Other manual',
      projectId: 'org/other',
      source: 'manual',
    });
    const probe = await seed({ title: 'Probe row', type: 'probe' });

    const { searchObservations } = await import('../../src/store/orama-store.js');

    const active = await searchObservations({ query: '', projectId: 'org/persistent', limit: 20 });
    expect(active.map((entry) => entry.id).sort()).toEqual([projectActive.id, projectGit.id].sort());

    const archived = await searchObservations({
      query: '',
      projectId: 'org/persistent',
      status: 'archived',
      limit: 20,
    });
    expect(archived.map((entry) => entry.title)).toEqual(['Project archived']);

    const all = await searchObservations({
      query: '',
      projectId: 'org/persistent',
      status: 'all',
      limit: 20,
    });
    expect(all.map((entry) => entry.id).sort()).toEqual(
      [projectActive.id, projectArchived.id, projectGit.id].sort(),
    );
    expect(all.some((entry) => entry.title === 'Probe row')).toBe(false);

    const probes = await searchObservations({
      query: '',
      projectId: 'org/persistent',
      type: 'probe',
      limit: 20,
    });
    expect(probes.map((entry) => entry.id)).toEqual([probe.id]);

    const gotchas = await searchObservations({
      query: '',
      projectId: 'org/persistent',
      type: 'gotcha',
      limit: 20,
    });
    expect(gotchas.map((entry) => entry.id)).toEqual([projectGit.id]);

    const git = await searchObservations({
      query: '',
      projectId: 'org/persistent',
      source: 'git',
      limit: 20,
    });
    expect(git.map((entry) => entry.id)).toEqual([projectGit.id]);

    const manual = await searchObservations({
      query: '',
      projectId: 'org/other',
      source: 'manual',
      limit: 20,
    });
    expect(manual.map((entry) => entry.id)).toEqual([otherManual.id]);
  });

  it('grows the window when newer rows fall outside the since/until range', async () => {
    for (let index = 0; index < 6; index++) {
      await seed({
        title: `Recent ${index}`,
        createdAt: `2026-06-0${index + 1}T00:00:00.000Z`,
      });
    }
    const target = await seed({ title: 'Target', createdAt: '2026-03-15T00:00:00.000Z' });
    await seed({ title: 'Too old', createdAt: '2026-02-01T00:00:00.000Z' });

    const { searchObservations } = await import('../../src/store/orama-store.js');
    const results = await searchObservations({
      query: '',
      since: '2026-03-01T00:00:00.000Z',
      until: '2026-04-01T00:00:00.000Z',
      limit: 1,
    });

    expect(results.map((entry) => entry.id)).toEqual([target.id]);
  });

  it('grows the window when newer rows are hidden from the reader', async () => {
    for (let index = 0; index < 5; index++) {
      await seed({
        title: `Private ${index}`,
        visibility: 'personal',
        createdByAgentId: 'agent-b',
        createdAt: `2026-06-0${index + 1}T00:00:00.000Z`,
      });
    }
    const readable = await seed({
      title: 'Visible project record',
      visibility: 'project',
      createdByAgentId: 'agent-b',
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    const { searchObservations } = await import('../../src/store/orama-store.js');
    const results = await searchObservations({
      query: '',
      reader: { projectId: 'org/persistent', agentId: 'agent-a' },
      limit: 1,
    });

    expect(results.map((entry) => entry.id)).toEqual([readable.id]);
  });

  it('applies bi-temporal validity with includeExpired and asOf support', async () => {
    const current = await seed({
      title: 'Current truth',
      createdAt: '2026-01-10T00:00:00.000Z',
      validFrom: '2010-01-01T00:00:00.000Z',
      validUntil: '2999-01-01T00:00:00.000Z',
    });
    const expired = await seed({
      title: 'Expired truth',
      createdAt: '2026-03-10T00:00:00.000Z',
      validFrom: '2000-01-01T00:00:00.000Z',
      validUntil: '2000-06-01T00:00:00.000Z',
    });

    const { searchObservations } = await import('../../src/store/orama-store.js');

    const defaultResults = await searchObservations({
      query: '',
      projectId: 'org/persistent',
      limit: 10,
    });
    expect(defaultResults.map((entry) => entry.id)).toEqual([current.id]);

    const includeExpired = await searchObservations({
      query: '',
      projectId: 'org/persistent',
      includeExpired: true,
      limit: 10,
    });
    expect(includeExpired.map((entry) => entry.id).sort()).toEqual([current.id, expired.id].sort());

    const asOf = await searchObservations({
      query: '',
      projectId: 'org/persistent',
      asOf: '2000-03-01T00:00:00.000Z',
      limit: 10,
    });
    expect(asOf.map((entry) => entry.id)).toEqual([expired.id]);
  });

  it('lists recent rows through the durable store with safe filters', async () => {
    const probe = await seed({ title: 'Probe', type: 'probe' });
    const archived = await seed({ title: 'Archived', status: 'archived' });
    const active = await seed({ title: 'Active' });

    expect(store.listRecent).toBeDefined();
    const all = await store.listRecent!({
      projectId: ['org/persistent'],
      status: 'all',
      excludeProbe: true,
      limit: 100,
    });
    expect(all.map((row) => row.id).sort()).toEqual([active.id, archived.id].sort());
    expect(all.some((row) => row.id === probe.id)).toBe(false);
    expect(await store.listRecent!({ projectId: [], limit: 10 })).toEqual([]);
  });
});
