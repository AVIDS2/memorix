import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Observation } from '../../src/types.js';

const provider = vi.hoisted(() => ({
  name: 'query-test', dimensions: 2, local: false,
  embed: vi.fn(async () => [1, 0]),
}));
vi.mock('../../src/embedding/provider.js', () => ({
  getEmbeddingProvider: vi.fn(async () => provider),
  isEmbeddingExplicitlyDisabled: vi.fn(() => false),
  resetProvider: vi.fn(),
}));
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { createObservationStore, setObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { insertObservation, makeOramaObservationId, resetDb, searchObservations } from '../../src/store/orama-store.js';

describe('unused query vectors for a durable lexical-only search', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'memorix-unused-query-vector-'));
    vi.stubEnv('MEMORIX_ORAMA_HYDRATION_THRESHOLD', '1');
    const store = await createObservationStore(dir);
    setObservationStore(store);
    const row: Observation = {
      id: 1, entityName: 'test', type: 'discovery', title: 'quasar recovery notes',
      narrative: 'quasar recovery procedure', facts: [], filesModified: [], concepts: [],
      tokens: 10, createdAt: new Date().toISOString(), projectId: 'test/project', status: 'active', source: 'agent',
    };
    await store.insert(row);
    await resetDb();
    provider.embed.mockClear();
  });
  afterEach(async () => {
    await resetDb(); resetObservationStore(); closeAllDatabases(); vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });
  it.each(['off', 'orama'])('uses FTS without requesting a query vector when semantic index is %s', async mode => {
    vi.stubEnv('MEMORIX_SEMANTIC_INDEX', mode);
    const entries = await searchObservations({ query: 'quasar recovery', projectId: 'test/project', trackAccess: false });
    expect(entries.map(entry => entry.id)).toContain(1);
    expect(provider.embed).not.toHaveBeenCalled();
  });
  it('uses FTS for a small corpus below the hydration threshold too', async () => {
    vi.stubEnv('MEMORIX_SEMANTIC_INDEX', 'off');
    vi.stubEnv('MEMORIX_ORAMA_HYDRATION_THRESHOLD', '10000');
    const entries = await searchObservations({ query: 'quasar recovery', projectId: 'test/project', trackAccess: false });
    expect(entries.map(entry => entry.id)).toContain(1);
    expect(provider.embed).not.toHaveBeenCalled();
  });
  it('retains query vectors when Orama contains documents', async () => {
    vi.stubEnv('MEMORIX_SEMANTIC_INDEX', 'off');
    const now = new Date().toISOString();
    await insertObservation({
      id: makeOramaObservationId('test/project', 2), observationId: 2, projectId: 'test/project',
      entityName: 'test', type: 'discovery', title: 'celestial object', narrative: 'distant stars',
      facts: '', filesModified: '', concepts: '', tokens: 10, createdAt: now,
      lastAccessedAt: now, accessCount: 0, status: 'active', source: 'agent', embedding: [1, 0],
    });
    provider.embed.mockClear();
    await searchObservations({ query: 'quasar recovery', projectId: 'test/project', trackAccess: false });
    expect(provider.embed).toHaveBeenCalled();
  });
});
