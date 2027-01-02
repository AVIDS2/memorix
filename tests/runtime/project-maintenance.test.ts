import { beforeEach, describe, expect, it, vi } from 'vitest';

const { runMaintenanceInChildProcess } = vi.hoisted(() => ({
  runMaintenanceInChildProcess: vi.fn(),
}));

const isEmbeddingExplicitlyDisabled = vi.fn();
const backfillVectorEmbeddings = vi.fn();
const getVectorStatus = vi.fn();
const waitForMissingVectorDetection = vi.fn();
const archiveExpiredBatch = vi.fn();
const codeStoreInit = vi.fn();
const latestSnapshot = vi.fn();
const codeStatus = vi.fn();
const listObservationRefs = vi.fn();
const CodeGraphStore = vi.fn(function CodeGraphStoreMock() {
  return { init: codeStoreInit, latestSnapshot, status: codeStatus, listObservationRefs };
});
const refreshProjectLite = vi.fn();
const backfillMissingObservationCodeRefs = vi.fn();
const getResolvedConfig = vi.fn();
const loadByProject = vi.fn();
const getById = vi.fn();
const getObservationStore = vi.fn(() => ({ loadByProject, getById }));
const claimStoreInit = vi.fn();
const ClaimStore = vi.fn(function ClaimStoreMock() {
  return { init: claimStoreInit, transaction: (run: () => void) => run() };
});
const bindObservationToCode = vi.fn();
const bindObservationToCodeSync = vi.fn();
const deriveLowRiskClaimsFromObservation = vi.fn();
const requalifyClaimsForCodeState = vi.fn();
const updateObservationAdmission = vi.fn();
const qualifyCandidateFromCurrentCode = vi.fn();
const queueEnqueue = vi.fn();
const evidenceInit = vi.fn();
const evidenceUpsertObservation = vi.fn();
const EvidenceCardStore = vi.fn(function EvidenceCardStoreMock() {
  return { init: evidenceInit, upsertObservation: evidenceUpsertObservation };
});

vi.mock('../../src/embedding/provider.js', () => ({
  isEmbeddingExplicitlyDisabled,
}));

vi.mock('../../src/memory/observations.js', () => ({
  backfillVectorEmbeddings,
  getVectorStatus,
  updateObservationAdmission,
  waitForMissingVectorDetection,
}));

vi.mock('../../src/memory/admission.js', () => ({
  EDIT_EVIDENCE: 'file mutation awaits Code Memory qualification',
  qualifyCandidateFromCurrentCode,
}));

vi.mock('../../src/memory/retention.js', () => ({
  archiveExpiredBatch,
}));

vi.mock('../../src/codegraph/store.js', () => ({ CodeGraphStore }));
vi.mock('../../src/codegraph/lite-provider.js', () => ({ refreshProjectLite }));
vi.mock('../../src/codegraph/binder.js', () => ({
  backfillMissingObservationCodeRefs,
  bindObservationToCode,
  bindObservationToCodeSync,
}));
vi.mock('../../src/store/obs-store.js', () => ({ getObservationStore }));
vi.mock('../../src/store/evidence-store.js', () => ({ EvidenceCardStore }));
vi.mock('../../src/config/resolved-config.js', () => ({ getResolvedConfig }));
vi.mock('../../src/runtime/isolated-maintenance.js', () => ({ runMaintenanceInChildProcess }));
vi.mock('../../src/knowledge/claim-store.js', () => ({ ClaimStore }));
vi.mock('../../src/knowledge/claims.js', () => ({
  deriveLowRiskClaimsFromObservation,
  requalifyClaimsForCodeState,
}));

import { createProjectMaintenanceDispatcher, createProjectMaintenanceHandler } from '../../src/runtime/project-maintenance.js';
import type { MaintenanceJob } from '../../src/runtime/maintenance-jobs.js';

function makeJob(overrides: Partial<MaintenanceJob> = {}): MaintenanceJob {
  return {
    id: 'job-1',
    projectId: 'project-a',
    kind: 'vector-backfill',
    dedupeKey: 'vectors',
    payload: { limit: 2 },
    status: 'running',
    attempts: 1,
    maxAttempts: 8,
    runAfter: 1_000,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

describe('createProjectMaintenanceHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isEmbeddingExplicitlyDisabled.mockReturnValue(false);
    waitForMissingVectorDetection.mockResolvedValue(undefined);
    getResolvedConfig.mockReturnValue({ codegraph: { excludePatterns: ['generated/**'] } });
    getObservationStore.mockReturnValue({ loadByProject, getById });
    latestSnapshot.mockReturnValue({ id: 'snapshot-a' });
    codeStatus.mockReturnValue({ indexedAt: '2026-07-24T00:00:00.000Z' });
    listObservationRefs.mockReturnValue([]);
    qualifyCandidateFromCurrentCode.mockReturnValue(undefined);
    queueEnqueue.mockReset();
  });

  it('reschedules claim requalification with the last observation cursor after batched processing', async () => {
    const observations = Array.from({ length: 21 }, (_, i) => ({ id: i + 101, projectId: 'project-a' }));
    loadByProject.mockResolvedValue(observations);
    deriveLowRiskClaimsFromObservation.mockReturnValue([]);
    const result = await createProjectMaintenanceHandler('project-a', 'C:/memorix-data')(
      makeJob({ kind: 'claim-requalification', payload: { cursor: 100, limit: 21 } }),
    );
    expect(loadByProject).toHaveBeenCalledWith('project-a', { status: 'active', afterId: 100, limit: 21 });
    expect(bindObservationToCodeSync).toHaveBeenCalledTimes(21);
    expect(result).toEqual({
      action: 'reschedule', delayMs: 0, resetAttempts: true, payload: { cursor: 121, limit: 21 },
    });
  });

  it('processes vector work in the requested bounded batch and reschedules remaining work', async () => {
    getVectorStatus
      .mockReturnValueOnce({ missing: 3 })
      .mockReturnValueOnce({ missing: 1 });
    backfillVectorEmbeddings.mockResolvedValue({ attempted: 2, succeeded: 2, failed: 0 });

    const result = await createProjectMaintenanceHandler('project-a', 'C:/memorix-data')(makeJob());

    expect(backfillVectorEmbeddings).toHaveBeenCalledWith({ projectId: 'project-a', limit: 2 });
    expect(result).toEqual({
      action: 'reschedule', delayMs: 0, resetAttempts: true,
      progress: { attempted: 2, succeeded: 2, failed: 0, remaining: 1 },
    });
  });

  it('waits for deferred missing-vector detection before checking vector status', async () => {
    let markWaitStarted!: () => void;
    const waitStarted = new Promise<void>((resolve) => {
      markWaitStarted = resolve;
    });
    let resolveDetection!: () => void;
    const detectionPending = new Promise<void>((resolve) => {
      resolveDetection = resolve;
    });
    let missingCount = 0;
    waitForMissingVectorDetection.mockImplementation(() => {
      markWaitStarted();
      return detectionPending;
    });
    getVectorStatus.mockImplementation(() => ({ missing: missingCount }));
    backfillVectorEmbeddings.mockImplementation(async () => {
      missingCount = 0;
      return { attempted: 2, succeeded: 2, failed: 0 };
    });

    const resultPromise = createProjectMaintenanceHandler('project-a', 'C:/memorix-data')(makeJob());

    await waitStarted;
    expect(waitForMissingVectorDetection).toHaveBeenCalledOnce();
    expect(getVectorStatus).not.toHaveBeenCalled();

    missingCount = 2;
    resolveDetection();

    const result = await resultPromise;
    expect(backfillVectorEmbeddings).toHaveBeenCalledWith({ projectId: 'project-a', limit: 2 });
    expect(result).toEqual({
      action: 'complete',
      progress: { attempted: 2, succeeded: 2, failed: 0, remaining: 0 },
    });
  });

  it('skips automatic cleanup jobs when auto_cleanup is disabled at execution time', async () => {
    getResolvedConfig.mockReturnValue({
      codegraph: { excludePatterns: ['generated/**'] },
      memory: { autoCleanup: false },
    });
    const handler = createProjectMaintenanceHandler('project-a', 'C:/memorix-data', 'C:/workspace/project-a');

    for (const kind of ['retention-archive', 'consolidation', 'long-term-maintenance'] as const) {
      const result = await handler(makeJob({ kind }));
      expect(result).toEqual({ action: 'complete' });
    }
    expect(archiveExpiredBatch).not.toHaveBeenCalled();
  });

  it('keeps a no-progress vector batch in durable cooldown with its real diagnostic', async () => {
    getVectorStatus
      .mockReturnValueOnce({ missing: 3 })
      .mockReturnValueOnce({ missing: 3 });
    backfillVectorEmbeddings.mockResolvedValue({
      attempted: 2,
      succeeded: 0,
      failed: 2,
      lastError: 'Embedding API timed out; using BM25 until embedding recovers',
    });

    const result = await createProjectMaintenanceHandler('project-a', 'C:/memorix-data')(makeJob());

    expect(result).toEqual({
      action: 'reschedule',
      status: 'retry',
      delayMs: 60_000,
      resetAttempts: true,
      payload: { limit: 2, vectorBackfillFailureStreak: 1 },
      progress: { attempted: 2, succeeded: 0, failed: 2, remaining: 3 },
      lastError: 'Embedding API timed out; using BM25 until embedding recovers',
    });
  });

  it('completes vector work immediately when embeddings are explicitly disabled', async () => {
    isEmbeddingExplicitlyDisabled.mockReturnValue(true);

    const result = await createProjectMaintenanceHandler('project-a', 'C:/memorix-data')(makeJob());

    expect(result).toEqual({ action: 'complete' });
    expect(backfillVectorEmbeddings).not.toHaveBeenCalled();
  });

  it('continues retention through a durable cursor instead of scanning from the beginning', async () => {
    archiveExpiredBatch.mockResolvedValue({ archived: 1, scanned: 25, nextCursor: 50 });

    const result = await createProjectMaintenanceHandler('project-a', 'C:/memorix-data')(
      makeJob({
        kind: 'retention-archive',
        payload: { cursor: 25, limit: 25 },
      }),
    );

    expect(archiveExpiredBatch).toHaveBeenCalledWith('C:/memorix-data', {
      projectId: 'project-a',
      afterId: 25,
      limit: 25,
    });
    expect(result).toEqual({
      action: 'reschedule',
      delayMs: 0,
      resetAttempts: true,
      payload: { cursor: 50, limit: 25 },
    });
  });

  it('refreshes and binds Code Memory through the registered maintenance handler', async () => {
    const observations = [
      { id: 1, projectId: 'project-a', title: 'Current', narrative: '', createdAt: '2026-01-01T00:00:00.000Z', status: 'active' },
      { id: 2, projectId: 'project-b', title: 'Other project', narrative: '', createdAt: '2026-01-01T00:00:00.000Z', status: 'active' },
      { id: 3, projectId: 'project-a', title: 'Archived', narrative: '', createdAt: '2026-01-01T00:00:00.000Z', status: 'archived' },
    ];
    loadByProject.mockResolvedValue([observations[0]]);
    refreshProjectLite.mockResolvedValue({ changedFiles: 1 });
    backfillMissingObservationCodeRefs.mockResolvedValue({ observationsBackfilled: 1, refsBackfilled: 2 });

    const result = await createProjectMaintenanceHandler(
      'project-a',
      'C:/memorix-data',
      'C:/workspace/project-a',
      { maintenanceQueue: { enqueue: queueEnqueue } },
    )(makeJob({ kind: 'codegraph-refresh', payload: { maxFiles: 250 } }));

    expect(codeStoreInit).toHaveBeenCalledWith('C:/memorix-data');
    expect(refreshProjectLite).toHaveBeenCalledWith(expect.anything(), {
      projectId: 'project-a',
      projectRoot: 'C:/workspace/project-a',
      exclude: ['generated/**'],
      maxFiles: 250,
    });
    expect(backfillMissingObservationCodeRefs).toHaveBeenCalledWith(
      expect.anything(),
      [observations[0]],
    );
    expect(loadByProject).toHaveBeenCalledWith('project-a', { status: 'active' });
    expect(queueEnqueue).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'claim-requalification',
      projectId: 'project-a',
    }));
    expect(result).toEqual({ action: 'complete' });
  });

  it('derives an eligible observation through a durable maintenance job, then schedules reviewable knowledge updates', async () => {
    const observation = {
      id: 42,
      projectId: 'project-a',
      entityName: 'auth',
      type: 'decision',
      title: 'Use signed sessions',
      narrative: 'The auth service uses signed sessions.',
      facts: [],
      filesModified: ['src/auth.ts'],
      source: 'manual',
      sourceDetail: 'explicit',
      status: 'active',
      createdAt: '2026-07-17T00:00:00.000Z',
    };
    getById.mockResolvedValue(observation);
    bindObservationToCode.mockResolvedValue([]);
    deriveLowRiskClaimsFromObservation.mockReturnValue([{ id: 'claim-1' }]);

    const result = await createProjectMaintenanceHandler(
      'project-a',
      'C:/memorix-data',
      'C:/workspace/project-a',
      { maintenanceQueue: { enqueue: queueEnqueue } },
    )(makeJob({
      kind: 'claim-derive' as any,
      payload: { observationId: 42 },
    }));

    expect(claimStoreInit).toHaveBeenCalledWith('C:/memorix-data');
    expect(bindObservationToCode).toHaveBeenCalledWith(expect.anything(), observation);
    expect(deriveLowRiskClaimsFromObservation).toHaveBeenCalledWith(
      expect.anything(),
      observation,
      expect.anything(),
    );
    expect(queueEnqueue).toHaveBeenCalledWith(expect.objectContaining({ kind: 'knowledge-compile' }));
    expect(result).toEqual({ action: 'complete' });
  });

  it('rebuilds a failed CodeGraph/evidence observation projection from the outbox', async () => {
    const observation = {
      id: 44,
      projectId: 'project-a',
      entityName: 'auth',
      type: 'decision',
      title: 'Recover projection',
      narrative: 'Rebuild derived views from the canonical row.',
      filesModified: ['src/auth.ts'],
      status: 'active',
    };
    getById.mockResolvedValue(observation);
    bindObservationToCode.mockResolvedValue([]);
    evidenceInit.mockResolvedValue(undefined);

    const result = await createProjectMaintenanceHandler(
      'project-a', 'C:/memorix-data', 'C:/workspace/project-a',
    )(makeJob({ kind: 'observation-project' as any, payload: { observationId: 44 } }));

    expect(codeStoreInit).toHaveBeenCalledWith('C:/memorix-data');
    expect(bindObservationToCode).toHaveBeenCalledWith(expect.anything(), observation);
    expect(evidenceInit).toHaveBeenCalledWith('C:/memorix-data');
    expect(evidenceUpsertObservation).toHaveBeenCalledWith(observation);
    expect(result).toEqual({ action: 'complete' });
  });

  it('qualifies a candidate only after current Code Memory references exist', async () => {
    const candidate = {
      id: 43,
      projectId: 'project-a',
      entityName: 'auth',
      type: 'what-changed',
      title: 'Hook observed auth edit',
      narrative: 'Changed src/auth.ts.',
      facts: [],
      filesModified: ['src/auth.ts'],
      source: 'agent',
      sourceDetail: 'hook',
      valueCategory: 'contextual',
      admissionState: 'candidate',
      status: 'active',
      createdAt: '2026-07-23T00:00:00.000Z',
    };
    loadByProject.mockResolvedValue([candidate]);
    bindObservationToCode.mockResolvedValue([]);
    listObservationRefs.mockReturnValue([{ status: 'current' }]);
    qualifyCandidateFromCurrentCode.mockReturnValue({
      admissionState: 'qualified',
      admissionReason: 'automatic record qualified against 1 current Code Memory reference(s)',
    });

    const result = await createProjectMaintenanceHandler('project-a', 'C:/memorix-data')(
      makeJob({ kind: 'observation-qualify' as any, payload: { limit: 10 } }),
    );

    expect(bindObservationToCode).toHaveBeenCalledWith(expect.anything(), candidate);
    expect(qualifyCandidateFromCurrentCode).toHaveBeenCalledWith({
      observation: candidate,
      currentCodeReferenceCount: 1,
    });
    expect(updateObservationAdmission).toHaveBeenCalledWith(expect.objectContaining({
      observationId: 43,
      projectId: 'project-a',
      expectedState: 'candidate',
      admissionState: 'qualified',
    }));
    expect(result).toEqual({ action: 'complete' });
  });

  it('keeps vector backfill in the live process and moves disk-heavy work into an isolated runner', async () => {
    runMaintenanceInChildProcess.mockResolvedValue({ action: 'complete' });
    const dispatcher = createProjectMaintenanceDispatcher(
      'project-a',
      'C:/memorix-data',
      'C:/workspace/project-a',
    );

    const result = await dispatcher(makeJob({ kind: 'codegraph-refresh' }));

    expect(result).toEqual({ action: 'complete' });
    expect(runMaintenanceInChildProcess).toHaveBeenCalledWith({
      job: makeJob({ kind: 'codegraph-refresh' }),
      projectRoot: 'C:/workspace/project-a',
      dataDir: 'C:/memorix-data',
    });
    expect(refreshProjectLite).not.toHaveBeenCalled();
  });

  it('moves claim derivation into the isolated maintenance lane too', async () => {
    runMaintenanceInChildProcess.mockResolvedValue({ action: 'complete' });
    const dispatcher = createProjectMaintenanceDispatcher(
      'project-a',
      'C:/memorix-data',
      'C:/workspace/project-a',
    );
    const claimJob = makeJob({ kind: 'claim-derive' as any, payload: { observationId: 42 } });

    await expect(dispatcher(claimJob)).resolves.toEqual({ action: 'complete' });
    expect(runMaintenanceInChildProcess).toHaveBeenCalledWith({
      job: claimJob,
      projectRoot: 'C:/workspace/project-a',
      dataDir: 'C:/memorix-data',
    });
  });
});
