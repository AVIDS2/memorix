import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { initObservationStore, getObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { resetDb } from '../../src/store/orama-store.js';
import {
  initObservations,
  resetObservationRuntime,
  storeObservation,
  resolveObservations,
} from '../../src/memory/observations.js';
import {
  isValidAtTimestamp,
  applyBiTemporalValidity,
  computeRecencyBoost,
  applyAdmissionPreference,
  applySurfacedDemotion,
  applyTokenBudget,
} from '../../src/core/retrieval-policy.js';
import { createRetrievalFacade } from '../../src/core/retrieval-facade.js';
import { retrievalFacade } from '../../src/search/retrieval-facade.js';
import { runSleepReflection } from '../../src/memory/sleep-reflection.js';
import { EvidenceCardStore } from '../../src/store/evidence-store.js';
import type { IndexEntry } from '../../src/types.js';

describe('Bi-Temporal Invalidation & RetrievalPolicy Consolidation', () => {
  let dataDir = '';
  const projectId = 'org/bitemporal-test';
  let prevEmbedding: string | undefined;

  beforeEach(async () => {
    prevEmbedding = process.env.MEMORIX_EMBEDDING;
    process.env.MEMORIX_EMBEDDING = 'off';
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-bitemporal-'));
    await initObservationStore(dataDir);
    await initObservations(dataDir);
  });

  afterEach(async () => {
    await resetDb();
    resetObservationRuntime();
    resetObservationStore();
    closeAllDatabases();
    if (prevEmbedding === undefined) delete process.env.MEMORIX_EMBEDDING;
    else process.env.MEMORIX_EMBEDDING = prevEmbedding;
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it('evaluates half-open [validFrom, validUntil) windows and open legacy bounds accurately', () => {
    const t = Date.parse('2026-06-01T00:00:00.000Z');
    expect(isValidAtTimestamp({}, t)).toBe(true);
    expect(isValidAtTimestamp({ validFrom: '2026-05-01T00:00:00.000Z' }, t)).toBe(true);
    expect(isValidAtTimestamp({ validFrom: '2026-07-01T00:00:00.000Z' }, t)).toBe(false);
    expect(isValidAtTimestamp({ validUntil: '2026-06-01T00:00:00.000Z' }, t)).toBe(false);
    expect(isValidAtTimestamp({ validUntil: '2026-06-02T00:00:00.000Z' }, t)).toBe(true);

    // Pure policy helpers consolidated from orama-store
    expect(computeRecencyBoost('2026-06-01T00:00:00.000Z', t)).toBe(1.0);
    expect(computeRecencyBoost('2026-05-29T00:00:00.000Z', t)).toBe(0.85);
    expect(computeRecencyBoost('2026-05-15T00:00:00.000Z', t)).toBe(0.6);
    expect(computeRecencyBoost('2026-01-01T00:00:00.000Z', t)).toBe(0.35);

    expect(applyAdmissionPreference([
      { id: 1, admissionState: 'candidate' },
      { id: 2, admissionState: 'qualified' },
    ]).map((e) => e.id)).toEqual([2]);

    expect(applySurfacedDemotion([
      { id: 1, score: 1.0 },
      { id: 2, score: 0.8 },
    ], [1]).map((e) => e.id)).toEqual([2, 1]);

    const entries: IndexEntry[] = [
      { id: 1, time: '10:00', type: 'decision', icon: '[D]', title: 'A', tokens: 60 },
      { id: 2, time: '10:01', type: 'decision', icon: '[D]', title: 'B', tokens: 60 },
    ];
    expect(applyTokenBudget(entries, 80)).toHaveLength(1);
  });

  it('persists validFrom, validUntil, and supersededBy in SQLite and filters expired facts in RetrievalFacade', async () => {
    const { observation: oldObs } = await storeObservation({
      entityName: 'auth',
      type: 'decision',
      title: 'Legacy JWT signing key rotation policy',
      narrative: 'Rotate legacy JWT keys every 90 days.',
      facts: ['Legacy JWT rotation: 90 days'],
      projectId,
      validFrom: '2026-01-01T00:00:00.000Z',
    });
    const { observation: newObs } = await storeObservation({
      entityName: 'auth',
      type: 'decision',
      title: 'Current JWT signing key rotation policy',
      narrative: 'Rotate JWT keys every 30 days using KMS.',
      facts: ['Current JWT rotation: 30 days'],
      projectId,
      validFrom: '2026-06-01T00:00:00.000Z',
    });
    const { observation: expiredActive } = await storeObservation({
      entityName: 'auth',
      type: 'gotcha',
      title: 'Temporary JWT feature flag expires soon',
      narrative: 'Temporary flag valid only in May 2026.',
      facts: ['Temporary JWT flag'],
      projectId,
      validFrom: '2026-05-01T00:00:00.000Z',
      validUntil: '2026-05-31T00:00:00.000Z',
    });

    await resolveObservations([oldObs.id], 'resolved', {
      supersededBy: newObs.id,
      validUntil: '2026-06-01T00:00:00.000Z',
    });

    // Verify SQLite round-trip persistence
    const store = getObservationStore();
    const persistedOld = await store.getById(oldObs.id);
    expect(persistedOld?.status).toBe('resolved');
    expect(persistedOld?.supersededBy).toBe(newObs.id);
    expect(persistedOld?.validFrom).toBe('2026-01-01T00:00:00.000Z');
    expect(persistedOld?.validUntil).toBe('2026-06-01T00:00:00.000Z');

    // Default retrieval omits expired active observation (#expiredActive)
    const currentSearch = await retrievalFacade.search({
      query: 'JWT',
      projectId,
      quality: 'fast',
    });
    const currentIds = currentSearch.entries.map((e) => e.id);
    expect(currentIds).toContain(newObs.id);
    expect(currentIds).not.toContain(expiredActive.id);
    expect(currentIds).not.toContain(oldObs.id);

    // Point-in-time asOf query recovers May 2026 truth
    const maySearch = await retrievalFacade.search({
      query: 'JWT',
      projectId,
      status: 'all',
      asOf: '2026-05-15T00:00:00.000Z',
      quality: 'fast',
    });
    const mayIds = maySearch.entries.map((e) => e.id);
    expect(mayIds).toContain(oldObs.id);
    expect(mayIds).toContain(expiredActive.id);
    expect(mayIds).not.toContain(newObs.id);

    // Sleep-reflection marks expiredActive as stale in EvidenceCardStore without mutating observations
    const reflection = await runSleepReflection({
      dataDir,
      projectId,
      now: new Date('2026-06-15T00:00:00.000Z'),
      useLLM: false,
      codeStore: null,
    });
    expect(reflection.staleFindings.some((f) => f.observationId === expiredActive.id)).toBe(true);
    const evidence = new EvidenceCardStore();
    await evidence.init(dataDir);
    expect(evidence.get(projectId, 'observation', String(expiredActive.id))?.freshness).toBe('stale');
  });

  it('supports composable RetrievalPolicy pipelines on createRetrievalFacade', async () => {
    const facade = createRetrievalFacade(
      async () => ({
        entries: [
          { id: 1, time: '10:00', type: 'decision', icon: '[D]', title: 'Expired', tokens: 10, validUntil: '2026-01-01T00:00:00.000Z' },
          { id: 2, time: '10:01', type: 'decision', icon: '[D]', title: 'Valid', tokens: 10, validFrom: '2026-01-01T00:00:00.000Z' },
        ],
        receipt: {
          version: '1',
          mode: 'test',
          candidateCount: 2,
          selectedCount: 2,
          omittedCount: 0,
          omittedByTokenBudget: 0,
          fallbackUsed: false,
          elapsedMs: 1,
        },
        views: {},
      }),
      [
        (exec, plan) => applyBiTemporalValidity(exec, {
          status: plan.status,
          asOf: plan.asOf,
          includeExpired: plan.includeExpired,
          nowMs: Date.parse('2026-06-01T00:00:00.000Z'),
        }),
      ],
    );

    const res = await facade.search({ query: 'test' });
    expect(res.entries.map((e) => e.id)).toEqual([2]);
    expect(res.receipt.omittedByValidity).toBe(1);
    expect(res.receipt.selectedCount).toBe(1);
  });
});
