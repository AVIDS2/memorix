import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CodeGraphStore } from '../../src/codegraph/store.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import {
  initObservations,
  resetObservationRuntime,
  resolveObservations,
  storeObservation,
} from '../../src/memory/observations.js';
import { getObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { resetDb } from '../../src/store/orama-store.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  resetObservationRuntime();
  resetObservationStore();
  closeAllDatabases();
  await resetDb();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('P0 storage & codegraph regressions', () => {
  it('resolves observations directly against canonical SQLite even when corpus is not hydrated in memory', async () => {
    const dataDir = createTempDir('memorix-resolve-lazy-');
    await initObservations(dataDir);
    const created = await storeObservation({
      type: 'problem-solution',
      entityName: 'resolve-lazy',
      title: 'Fix lazy resolve lookup',
      narrative: 'Canonical SQLite must be consulted when in-memory corpus is empty.',
      facts: ['canonical first'],
      filesModified: ['src/memory/observations.ts'],
      concepts: ['lazy-mode'],
      projectId: 'test/lazy-resolve',
    });

    // Re-init without hydrating observations[] into memory (simulates largeCorpusLazyMode / hook write)
    resetObservationRuntime();
    resetObservationStore();
    await initObservations(dataDir, { skipCorpusLoad: true });

    const result = await resolveObservations([created.observation.id, 999999], 'resolved');
    expect(result.resolved).toEqual([created.observation.id]);
    expect(result.notFound).toEqual([999999]);

    const persisted = await getObservationStore().getById(created.observation.id);
    expect(persisted?.status).toBe('resolved');
  });

  it('prunes >1000 stale CodeGraph symbols in batches without hitting SQLite variable limits', async () => {
    const dataDir = createTempDir('memorix-cg-batch-');
    const store = new CodeGraphStore();
    await store.init(dataDir);

    const projectId = 'org/large-repo';
    store.upsertFiles([
      {
        id: 'file:big',
        projectId,
        path: 'src/big.ts',
        contentHash: 'v1',
        indexedAt: '2026-12-11T00:00:00.000Z',
      },
    ]);

    const staleCount = 1200;
    const symbols = Array.from({ length: staleCount }, (_, idx) => ({
      id: `sym:${idx}`,
      projectId,
      fileId: 'file:big',
      path: 'src/big.ts',
      name: `fn_${idx}`,
      qualifiedName: `fn_${idx}`,
      kind: 'function' as const,
      indexedAt: '2026-12-11T00:00:00.000Z',
      stale: true,
    }));
    store.upsertSymbols(symbols);

    const snapshot = store.recordCodeStateSnapshot({
      projectId,
      provider: 'lite',
      baseRevision: 'a'.repeat(40),
      worktreeFingerprint: 'b'.repeat(64),
      worktreeState: 'clean',
      changedPathCount: 0,
      indexedAt: '2026-12-11T00:01:00.000Z',
      completeness: {
        scannedFiles: 1,
        maxFiles: 5000,
        changedFiles: 1,
        unchangedFiles: 0,
        metadataOnlyFiles: 0,
        removedFiles: 0,
        skippedOversizedFiles: 0,
        removalScanDeferred: false,
      },
    });

    expect(snapshot.id).toBeTruthy();
    expect(store.status(projectId).staleSymbols).toBe(0);
  });
});
