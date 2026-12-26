import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Observation } from '../../src/types.js';
import { getDatabase, closeDatabase } from '../../src/store/sqlite-db.js';
import { SqliteBackend } from '../../src/store/sqlite-store.js';
import { listObservationRevisions, readObservationRevisionAsOf } from '../../src/memory/observation-history.js';

describe('transactional topic history', () => {
  let dataDir: string;
  let store: SqliteBackend;
  const request = () => ({ dataDir, projectId: 'p', observationId: 7 });
  const history = () => listObservationRevisions(request());
  const count = () => getDatabase(dataDir).prepare('SELECT COUNT(*) AS n FROM observation_revisions').get().n;
  const row = (n: number, extra: Partial<Observation> = {}) => ({
    id: 7, entityName: 'build', type: 'decision', status: 'active', projectId: 'p', topicKey: 'build',
    title: 'Build path', narrative: 'value ' + n, revisionCount: n, facts: [], filesModified: [], concepts: [],
    source: 'manual', tokens: 5, createdAt: '2025-01-01T00:00:00Z', updatedAt: new Date(Date.UTC(2025, 0, n)).toISOString(),
    ...extra,
  } as Observation);
  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'mx-revisions-'));
    store = new SqliteBackend();
    await store.init(dataDir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    store.close();
    closeDatabase(dataDir);
    rmSync(dataDir, { recursive: true, force: true });
  });
  it('rolls back both records, bounds prior versions and physically purges on delete', async () => {
    await store.insert(row(1));
    await expect(store.atomic(async tx => {
      await tx.update(row(2));
      throw new Error('stop');
    })).rejects.toThrow('stop');
    expect(count()).toBe(0);
    expect(history().map(v => v.revision)).toEqual([1]);
    await store.atomic(async tx => {
      for (let n = 2; n <= 55; n++) await tx.update(row(n));
    });
    expect(count()).toBe(50);
    expect(history().map(v => v.revision)).toEqual(Array.from({ length: 51 }, (_, i) => i + 5));
    expect(readObservationRevisionAsOf({ ...request(), asOf: row(1).updatedAt! })).toBeUndefined();
    await store.remove(7);
    expect(count()).toBe(0);
  });
  it('checks each version independently and restricts access when the current version becomes private', async () => {
    const owner = { ...request(), reader: { projectId: 'p', agentId: 'a' } };
    await store.insert(row(1, { visibility: 'personal', createdByAgentId: 'a' }));
    await store.update(row(2));
    expect(history().map(v => v.revision)).toEqual([2]);
    expect(listObservationRevisions(owner)).toHaveLength(2);
    await store.update(row(3, { visibility: 'personal', createdByAgentId: 'b' }));
    expect(history()).toEqual([]);
    expect(listObservationRevisions(owner)).toEqual([]);
    expect(listObservationRevisions({ ...request(), reader: { projectId: 'p', agentId: 'b' } }).map(v => v.revision)).toEqual([2, 3]);
  });
  it('excludes expired history and purges resolved topics', async () => {
    const until = Date.now() + 60000;
    await store.insert(row(1, { validUntil: new Date(until).toISOString() }));
    await store.update(row(2));
    expect(history()).toHaveLength(2);
    vi.spyOn(Date, 'now').mockReturnValue(until);
    expect(history().map(v => v.revision)).toEqual([2]);
    await store.update(row(3, { status: 'resolved' }));
    expect(count()).toBe(0);
  });
});
