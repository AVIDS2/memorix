import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { retrySqliteBusySync } from '../../src/store/sqlite-reliability.js';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';
import { initObservationStore, getObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { EvidenceCardStore } from '../../src/store/evidence-store.js';
import { CodeGraphStore } from '../../src/codegraph/store.js';
import { MaintenanceJobStore } from '../../src/runtime/maintenance-jobs.js';
import { createProjectMaintenanceHandler } from '../../src/runtime/project-maintenance.js';
import { applyDeduplicationPlan } from '../../src/memory/deduplication.js';
import { executeConsolidation } from '../../src/memory/consolidation.js';
import { applyCleanupMutations } from '../../src/memory/cleanup.js';
import { archiveExpiredBatch } from '../../src/memory/retention.js';
import { deleteDashboardObservation } from '../../src/dashboard/shared-routes.js';
import type { Observation } from '../../src/types.js';

function makeObs(overrides: Partial<Observation> & { id: number; projectId: string }): Observation {
  return {
    entityName: 'auth',
    type: 'gotcha',
    title: `Observation ${overrides.id}`,
    narrative: `Narrative for observation ${overrides.id}`,
    facts: [`fact-${overrides.id}`],
    filesModified: ['src/auth.ts'],
    concepts: ['auth'],
    tokens: 12,
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'active',
    ...overrides,
  };
}

describe('Campaign 3B: SQLite busy retry and canonical outbox coverage', () => {
  let dataDir = '';
  const projectId = 'org/outbox-test';

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-c3b-'));
    await initObservationStore(dataDir);
  });

  afterEach(async () => {
    resetObservationStore();
    closeAllDatabases();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it('retries transient SQLITE_BUSY errors synchronously and refuses to retry SQLITE_LOCKED', () => {
    let busyAttempts = 0;
    const result = retrySqliteBusySync(() => {
      busyAttempts++;
      if (busyAttempts < 3) {
        const err = new Error('database is busy') as Error & { code?: string };
        err.code = 'SQLITE_BUSY';
        throw err;
      }
      return 'recovered';
    }, 'unit-test-busy', 3);
    expect(result).toBe('recovered');
    expect(busyAttempts).toBe(3);

    let lockedAttempts = 0;
    expect(() => retrySqliteBusySync(() => {
      lockedAttempts++;
      const err = new Error('table locked') as Error & { code?: string };
      err.code = 'SQLITE_LOCKED';
      throw err;
    }, 'unit-test-locked', 3)).toThrow('table locked');
    expect(lockedAttempts).toBe(1);
  });

  it('updates pending outbox payloads (update -> delete) and revives failed vector-backfill jobs', async () => {
    const store = getObservationStore();
    await store.atomic(async (tx) => {
      await tx.enqueueMaintenanceJob?.({
        projectId,
        kind: 'observation-project',
        dedupeKey: 'observation-project:10',
        payload: { observationId: 10 },
      });
    });
    await store.atomic(async (tx) => {
      await tx.enqueueMaintenanceJob?.({
        projectId,
        kind: 'observation-project',
        dedupeKey: 'observation-project:10',
        payload: { observationId: 10, deleted: true },
      });
    });

    const db = getDatabase(dataDir);
    const projRows = db.prepare(
      `SELECT payload_json, status FROM maintenance_jobs WHERE project_id = ? AND dedupe_key = 'observation-project:10'`,
    ).all(projectId) as Array<{ payload_json: string; status: string }>;
    expect(projRows).toHaveLength(1);
    expect(JSON.parse(projRows[0].payload_json)).toEqual({ observationId: 10, deleted: true });

    // Simulate a previously failed vector-backfill job and confirm atomic enqueue revives it in-place
    const queue = new MaintenanceJobStore(dataDir);
    const job = queue.enqueue({ projectId, kind: 'vector-backfill', dedupeKey: 'vector-backfill' });
    db.prepare(`UPDATE maintenance_jobs SET status = 'failed', attempts = 8, last_error = 'boom' WHERE id = ?`).run(job.id);

    await store.atomic(async (tx) => {
      await tx.enqueueMaintenanceJob?.({
        projectId,
        kind: 'vector-backfill',
        dedupeKey: 'vector-backfill',
        payload: { limit: 12 },
      });
    });

    const vecRows = db.prepare(
      `SELECT id, status, attempts, last_error FROM maintenance_jobs WHERE project_id = ? AND kind = 'vector-backfill'`,
    ).all(projectId) as Array<{ id: string; status: string; attempts: number; last_error: string | null }>;
    expect(vecRows).toHaveLength(1);
    expect(vecRows[0]).toMatchObject({ id: job.id, status: 'pending', attempts: 0, last_error: null });
  });

  it('enqueues observation-project on dashboard delete and prunes downstream evidence cards and code refs', async () => {
    const store = getObservationStore();
    const obs = makeObs({ id: 42, projectId });
    await store.insert(obs);

    const evidence = new EvidenceCardStore();
    await evidence.init(dataDir);
    evidence.upsertObservation(obs);
    expect(evidence.get(projectId, 'observation', '42')).toBeDefined();

    const codeStore = new CodeGraphStore();
    await codeStore.init(dataDir);
    codeStore.replaceObservationRefs(projectId, 42, [{
      id: 'ref-42',
      projectId,
      observationId: 42,
      path: 'src/auth.ts',
      refKind: 'file',
      status: 'current',
      confidence: 1,
      createdAt: new Date().toISOString(),
      verifiedAt: new Date().toISOString(),
    }]);
    expect(codeStore.listObservationRefs(projectId, 42)).toHaveLength(1);

    const deleted = await deleteDashboardObservation({ obsId: 42, projectId, dataDir, store });
    expect(deleted.status).toBe(200);

    const queue = new MaintenanceJobStore(dataDir);
    const pending = queue.list({ projectId, kind: 'observation-project', status: 'pending' });
    expect(pending.some((j) => j.dedupeKey === 'observation-project:42')).toBe(true);

    // Run observation-project handler WITHOUT projectRoot (must succeed and prune downstream views)
    const handler = createProjectMaintenanceHandler(projectId, dataDir);
    const job = pending.find((j) => j.dedupeKey === 'observation-project:42')!;
    const result = await handler(job);
    expect(result.action).toBe('complete');
    expect(evidence.get(projectId, 'observation', '42')).toBeUndefined();
    expect(codeStore.listObservationRefs(projectId, 42)).toHaveLength(0);
  });

  it('enqueues canonical outbox jobs across dedup, consolidation, retention, and cleanup', async () => {
    const store = getObservationStore();
    const obs1 = makeObs({ id: 1, projectId, type: 'discovery', title: 'JWT token expiry handling', narrative: 'Always verify exp claim on JWT tokens', createdAt: '2025-01-01T00:00:00.000Z' });
    const obs2 = makeObs({ id: 2, projectId, type: 'discovery', title: 'JWT token expiry handling', narrative: 'Always verify exp claim on JWT tokens carefully', createdAt: '2025-01-02T00:00:00.000Z' });
    const obs3 = makeObs({ id: 3, projectId, type: 'discovery', title: 'Stale note', narrative: 'Old note', createdAt: '2024-01-01T00:00:00.000Z' });
    const obs4 = makeObs({ id: 4, projectId, type: 'discovery', title: 'To archive', narrative: 'Cleanup archive', createdAt: '2026-01-01T00:00:00.000Z' });
    const obs5 = makeObs({ id: 5, projectId, type: 'discovery', title: 'To delete', narrative: 'Cleanup delete', createdAt: '2026-01-01T00:00:00.000Z' });
    const obs6 = makeObs({ id: 6, projectId, type: 'discovery', title: 'To dedup', narrative: 'Dedup target', createdAt: '2026-01-01T00:00:00.000Z' });
    for (const o of [obs1, obs2, obs3, obs4, obs5, obs6]) await store.insert(o);

    // 1. Consolidation (merges obs1 + obs2)
    const cons = await executeConsolidation(dataDir, projectId, { threshold: 0.5, dryRun: false });
    expect(cons.observationsMerged).toBe(1);

    // 2. Deduplication (resolves obs6)
    const dedup = await applyDeduplicationPlan(store, projectId, [6]);
    expect(dedup.resolved).toEqual([6]);

    // 3. Retention archive (archives obs3 from 2024)
    const ret = await archiveExpiredBatch(dataDir, { projectId, referenceTime: new Date('2026-06-01T00:00:00.000Z') });
    expect(ret.archived).toBeGreaterThanOrEqual(1);

    // 4. Cleanup mutations (archives obs4, deletes obs5)
    await applyCleanupMutations(store, [obs4], [obs5]);

    const queue = new MaintenanceJobStore(dataDir);
    const keys = new Set(queue.list({ projectId }).map((j) => `${j.kind}:${j.dedupeKey}`));
    expect(keys.has('observation-project:observation-project:1')).toBe(true);
    expect(keys.has('observation-project:observation-project:2')).toBe(true);
    expect(keys.has('vector-backfill:vector-backfill')).toBe(true);
    expect(keys.has('observation-project:observation-project:3')).toBe(true);
    expect(keys.has('observation-project:observation-project:4')).toBe(true);
    expect(keys.has('observation-project:observation-project:5')).toBe(true);
    expect(keys.has('observation-project:observation-project:6')).toBe(true);
  });
});
