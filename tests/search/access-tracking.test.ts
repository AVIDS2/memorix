import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getByID } from '@orama/orama';
import { initObservations, resetObservationRuntime, storeObservation } from '../../src/memory/observations.js';
import { resetObservationStore } from '../../src/store/obs-store.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import {
  countIndexedDocuments,
  getDb,
  getObservationAccessStats,
  makeOramaObservationId,
  resetDb,
  searchObservations,
} from '../../src/store/orama-store.js';

async function waitForAccessCount(
  observationId: number,
  expected: number,
): Promise<{ accessCount: number; lastAccessedAt: string }> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const stats = getObservationAccessStats().get(observationId);
    if (stats?.accessCount === expected) return stats;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for access count ${expected} on observation ${observationId}`);
}

describe('search observation access tracking', () => {
  let dataDir = '';
  let originalDataDir: string | undefined;
  let originalEmbedding: string | undefined;
  let originalThreshold: string | undefined;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-access-tracking-'));
    originalDataDir = process.env.MEMORIX_DATA_DIR;
    originalEmbedding = process.env.MEMORIX_EMBEDDING;
    originalThreshold = process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD;
    process.env.MEMORIX_DATA_DIR = dataDir;
    process.env.MEMORIX_EMBEDDING = 'off';
    delete process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD;
    await resetDb();
    resetObservationRuntime();
    resetObservationStore();
    closeAllDatabases();
    await initObservations(dataDir);
  });

  afterEach(async () => {
    await resetDb();
    resetObservationRuntime();
    resetObservationStore();
    closeAllDatabases();
    if (originalDataDir === undefined) delete process.env.MEMORIX_DATA_DIR;
    else process.env.MEMORIX_DATA_DIR = originalDataDir;
    if (originalEmbedding === undefined) delete process.env.MEMORIX_EMBEDDING;
    else process.env.MEMORIX_EMBEDDING = originalEmbedding;
    if (originalThreshold === undefined) delete process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD;
    else process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD = originalThreshold;
    await rm(dataDir, { recursive: true, force: true });
  });

  it('increments in-memory and Orama access metadata across consecutive searches', async () => {
    const { observation } = await storeObservation({
      projectId: 'org/repo',
      entityName: 'memory',
      type: 'decision',
      title: 'Access tracking with lightweight memory',
      narrative: 'Repeated searches should update access metadata without re-indexing.',
    });
    const query = { query: 'lightweight memory access tracking', projectId: 'org/repo', limit: 5 };
    const oramaId = makeOramaObservationId('org/repo', observation.id);
    const timestamps: string[] = [];

    for (const expectedCount of [1, 2, 3]) {
      const results = await searchObservations(query);
      expect(results.map((entry) => entry.id)).toContain(observation.id);

      const stats = await waitForAccessCount(observation.id, expectedCount);
      expect(stats.accessCount).toBe(expectedCount);
      expect(Number.isNaN(Date.parse(stats.lastAccessedAt))).toBe(false);
      if (timestamps.length > 0) {
        expect(stats.lastAccessedAt >= timestamps[timestamps.length - 1]).toBe(true);
      }
      timestamps.push(stats.lastAccessedAt);

      const indexed = getByID(await getDb(), oramaId) as
        | { accessCount?: number; lastAccessedAt?: string }
        | undefined;
      expect(indexed?.accessCount).toBe(expectedCount);
      expect(indexed?.lastAccessedAt).toBe(stats.lastAccessedAt);

      if (expectedCount < 3) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }

    expect(new Set(timestamps).size).toBeGreaterThan(1);
  });

  it('clears tracked access stats on resetDb', async () => {
    const { observation } = await storeObservation({
      projectId: 'org/repo',
      entityName: 'reset',
      type: 'decision',
      title: 'Reset clears tracked access stats',
      narrative: 'Resetting the store discards in-memory counters.',
    });

    const results = await searchObservations({
      query: 'Reset clears tracked access stats',
      projectId: 'org/repo',
      limit: 5,
    });
    expect(results.map((entry) => entry.id)).toContain(observation.id);
    await waitForAccessCount(observation.id, 1);
    expect(getObservationAccessStats().has(observation.id)).toBe(true);

    await resetDb();

    expect(getObservationAccessStats().size).toBe(0);
  });

  it('tracks hits through persistent FTS search while Orama is empty', async () => {
    const { observation } = await storeObservation({
      projectId: 'org/repo',
      entityName: 'persistent',
      type: 'decision',
      title: 'Persistent lexical access tracking',
      narrative: 'SQLite FTS5 serves hits when the Orama corpus has not been hydrated.',
    });
    process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD = '1';
    resetObservationRuntime();
    resetObservationStore();
    closeAllDatabases();
    await resetDb();
    await initObservations(dataDir);
    expect(await countIndexedDocuments()).toBe(0);

    const query = { query: 'persistent lexical access tracking', projectId: 'org/repo', limit: 5 };
    const oramaId = makeOramaObservationId('org/repo', observation.id);

    for (const expectedCount of [1, 2]) {
      const results = await searchObservations(query);
      expect(results.map((entry) => entry.id)).toContain(observation.id);

      const stats = await waitForAccessCount(observation.id, expectedCount);
      expect(stats.accessCount).toBe(expectedCount);
      expect(getByID(await getDb(), oramaId)).toBeUndefined();
    }
  });
});
