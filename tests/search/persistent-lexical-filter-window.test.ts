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

const QUERY_TOKEN = 'starvationtoken';
const LONG_FILLER = 'filler '.repeat(200);

function observation(overrides: Partial<Observation> = {}): Observation {
  return {
    id: 1,
    entityName: 'persistent-lexical-window',
    type: 'decision',
    title: 'Persistent lexical observation',
    narrative: 'Durable observation matched by the lexical index.',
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

describe('persistent lexical search candidate window', () => {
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

  function strongMatch(overrides: Partial<Observation> = {}): Partial<Observation> {
    return {
      title: QUERY_TOKEN,
      narrative: QUERY_TOKEN,
      facts: [QUERY_TOKEN],
      concepts: [QUERY_TOKEN],
      ...overrides,
    };
  }

  function weakMatch(overrides: Partial<Observation> = {}): Partial<Observation> {
    return {
      title: 'Weak lexical match',
      narrative: `${QUERY_TOKEN} ${LONG_FILLER}`,
      ...overrides,
    };
  }

  beforeEach(async () => {
    process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD = '1';
    process.env.MEMORIX_EMBEDDING = 'off';
    resetProvider();
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-persistent-lexical-window-'));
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

  it('returns readable matches when unreadable personal records fill the FTS window', async () => {
    for (let index = 0; index < 120; index++) {
      await seed(strongMatch({
        visibility: 'personal',
        createdByAgentId: 'agent-b',
      }));
    }
    const readable: Observation[] = [];
    for (let index = 0; index < 3; index++) {
      readable.push(await seed(weakMatch({
        visibility: 'project',
        createdByAgentId: 'agent-b',
      })));
    }

    const { searchObservations } = await import('../../src/store/orama-store.js');
    const results = await searchObservations({
      query: QUERY_TOKEN,
      projectId: 'org/persistent',
      reader: { projectId: 'org/persistent', agentId: 'agent-a' },
      limit: 5,
    });

    expect(results.map((entry) => entry.id).sort()).toEqual(readable.map((entry) => entry.id).sort());
  });

  it('returns in-window matches when out-of-window records fill the FTS window', async () => {
    for (let index = 0; index < 80; index++) {
      await seed(strongMatch({ createdAt: '2026-01-01T00:00:00.000Z' }));
    }
    const recent: Observation[] = [];
    for (let index = 0; index < 4; index++) {
      recent.push(await seed(weakMatch({ createdAt: '2026-06-01T00:00:00.000Z' })));
    }

    const { searchObservations } = await import('../../src/store/orama-store.js');
    const results = await searchObservations({
      query: QUERY_TOKEN,
      projectId: 'org/persistent',
      since: '2026-05-01T00:00:00.000Z',
      limit: 5,
    });

    expect(results.map((entry) => entry.id).sort()).toEqual(recent.map((entry) => entry.id).sort());
    expect(results.every((entry) => entry.title === 'Weak lexical match')).toBe(true);
  });

  it('keeps matches without a createdAt timestamp when a since filter is applied', async () => {
    const untimed = await seed(strongMatch({ createdAt: '' }));
    const inRange = await seed(weakMatch({ createdAt: '2026-06-01T00:00:00.000Z' }));

    const { searchObservations } = await import('../../src/store/orama-store.js');
    const results = await searchObservations({
      query: QUERY_TOKEN,
      projectId: 'org/persistent',
      since: '2026-05-01T00:00:00.000Z',
      limit: 5,
    });

    expect(results.map((entry) => entry.id).sort()).toEqual([untimed.id, inRange.id].sort());
  });

  it('keeps the unfiltered lexical order and limit unchanged', async () => {
    const seeded: Observation[] = [];
    for (let index = 0; index < 8; index++) {
      seeded.push(await seed(strongMatch({
        title: `Identical ${QUERY_TOKEN} match`,
        narrative: `Identical ${QUERY_TOKEN} match`,
        facts: ['identical'],
        concepts: ['identical'],
        createdAt: '2026-01-01T00:00:00.000Z',
      })));
    }

    const { searchObservations } = await import('../../src/store/orama-store.js');
    const results = await searchObservations({
      query: QUERY_TOKEN,
      projectId: 'org/persistent',
      limit: 5,
    });
    const direct = await store.searchLexical!({
      query: QUERY_TOKEN,
      projectId: 'org/persistent',
      status: 'active',
      limit: 5,
    });

    expect(results.map((entry) => entry.id)).toEqual(direct.map((hit) => hit.observation.id));
    expect(results.length).toBe(5);
    expect(results.every((entry) => seeded.some((record) => record.id === entry.id))).toBe(true);
  });

  it('widens the window past expired records and honors includeExpired/asOf', async () => {
    const expired: Observation[] = [];
    for (let index = 0; index < 60; index++) {
      expired.push(await seed(strongMatch({
        createdAt: '2026-01-01T00:00:00.000Z',
        validFrom: '2020-01-01T00:00:00.000Z',
        validUntil: '2020-06-01T00:00:00.000Z',
      })));
    }
    const current: Observation[] = [];
    for (let index = 0; index < 2; index++) {
      current.push(await seed(weakMatch({
        createdAt: '2026-01-01T00:00:00.000Z',
        validFrom: '2020-01-01T00:00:00.000Z',
        validUntil: '2999-01-01T00:00:00.000Z',
      })));
    }

    const { searchObservations } = await import('../../src/store/orama-store.js');
    const defaultResults = await searchObservations({
      query: QUERY_TOKEN,
      projectId: 'org/persistent',
      limit: 5,
    });
    expect(defaultResults.map((entry) => entry.id).sort()).toEqual(current.map((entry) => entry.id).sort());

    const includeExpired = await searchObservations({
      query: QUERY_TOKEN,
      projectId: 'org/persistent',
      includeExpired: true,
      limit: 5,
    });
    const expiredIds = new Set(expired.map((entry) => entry.id));
    expect(includeExpired.length).toBe(5);
    expect(includeExpired.every((entry) => expiredIds.has(entry.id))).toBe(true);

    const asOf = await searchObservations({
      query: QUERY_TOKEN,
      projectId: 'org/persistent',
      asOf: '2020-03-01T00:00:00.000Z',
      limit: 5,
    });
    expect(asOf.length).toBe(5);
    expect(asOf.every((entry) => expiredIds.has(entry.id))).toBe(true);
  });
});
