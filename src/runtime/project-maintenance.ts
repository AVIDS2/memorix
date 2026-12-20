import {
  GraphRefreshPaused,
  MaintenanceJobStore,
  type MaintenanceJobHandler,
  type MaintenanceJobRunResult,
} from './maintenance-jobs.js';
import { runMaintenanceInChildProcess } from './isolated-maintenance.js';
import {
  enqueueClaimRequalification,
  enqueueKnowledgeFollowups,
  enqueueObservationQualification,
  type MaintenanceQueue,
} from './lifecycle.js';
import { withTimeout } from '../timeout.js';

const DEFAULT_VECTOR_BATCH_SIZE = 12;
const DEFAULT_RETENTION_BATCH_SIZE = 100;
const DEFAULT_CONSOLIDATION_BATCH_SIZE = 200;
const DEFAULT_CODEGRAPH_MAX_FILES = 5_000;
const DEFAULT_CLAIM_DERIVATION_BATCH_SIZE = 100;
const DEFAULT_OBSERVATION_QUALIFICATION_BATCH_SIZE = 100;
const VECTOR_RETRY_DELAY_MS = 5_000;
const VECTOR_FAILURE_BASE_RETRY_DELAY_MS = 60_000;
const VECTOR_FAILURE_MAX_RETRY_DELAY_MS = 15 * 60_000;
const DEDUP_PER_PAIR_TIMEOUT_MS = 5_000;

function vectorBatchSize(payload: Record<string, unknown>): number {
  const value = payload.limit;
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_VECTOR_BATCH_SIZE;
  return Math.min(100, Math.max(1, Math.floor(value)));
}

function vectorBackfillFailureStreak(payload: Record<string, unknown>): number {
  const value = payload.vectorBackfillFailureStreak;
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(16, Math.max(0, Math.floor(value)))
    : 0;
}

function vectorBackfillRetryDelayMs(streak: number): number {
  return Math.min(
    VECTOR_FAILURE_MAX_RETRY_DELAY_MS,
    VECTOR_FAILURE_BASE_RETRY_DELAY_MS * (2 ** Math.max(0, streak - 1)),
  );
}

function withoutVectorBackfillFailureStreak(payload: Record<string, unknown>): Record<string, unknown> {
  const { vectorBackfillFailureStreak: _streak, ...rest } = payload;
  return rest;
}

function resolveSupersededVectorFailures(projectDir: string, projectId: string): void {
  try {
    new MaintenanceJobStore(projectDir).resolveFailedVectorBackfills(projectId);
  } catch {
    // Health cleanup must never block the live memory path.
  }
}

function retentionBatchSize(payload: Record<string, unknown>): number {
  const value = payload.limit;
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_RETENTION_BATCH_SIZE;
  return Math.min(500, Math.max(1, Math.floor(value)));
}

function retentionCursor(payload: Record<string, unknown>): number {
  const value = payload.cursor;
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : 0;
}

function consolidationBatchSize(payload: Record<string, unknown>): number {
  const value = payload.limit;
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_CONSOLIDATION_BATCH_SIZE;
  return Math.min(500, Math.max(1, Math.floor(value)));
}

function consolidationCursor(payload: Record<string, unknown>): number {
  const value = payload.cursor;
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : 0;
}

function codeGraphMaxFiles(payload: Record<string, unknown>): number {
  const value = payload.maxFiles;
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_CODEGRAPH_MAX_FILES;
  return Math.min(20_000, Math.max(1, Math.floor(value)));
}

function claimDerivationBatchSize(payload: Record<string, unknown>): number {
  const value = payload.limit;
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_CLAIM_DERIVATION_BATCH_SIZE;
  return Math.min(500, Math.max(1, Math.floor(value)));
}

function claimDerivationCursor(payload: Record<string, unknown>): number {
  const value = payload.cursor;
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : 0;
}

function observationQualificationBatchSize(payload: Record<string, unknown>): number {
  const value = payload.limit;
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_OBSERVATION_QUALIFICATION_BATCH_SIZE;
  return Math.min(500, Math.max(1, Math.floor(value)));
}

function observationQualificationCursor(payload: Record<string, unknown>): number {
  const value = payload.cursor;
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : 0;
}

function observationId(payload: Record<string, unknown>): number | undefined {
  const value = payload.observationId;
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

async function automaticCleanupEnabled(projectRoot: string | undefined): Promise<boolean> {
  if (!projectRoot) return true;
  try {
    const { getResolvedConfig } = await import('../config/resolved-config.js');
    return getResolvedConfig({ projectRoot }).memory.autoCleanup !== false;
  } catch {
    // Keep existing behavior when configuration is malformed or unavailable.
    return true;
  }
}

function workspaceMode(payload: Record<string, unknown>): 'local' | 'versioned' | undefined {
  return payload.workspaceMode === 'local' || payload.workspaceMode === 'versioned'
    ? payload.workspaceMode
    : undefined;
}

async function loadWorkspaceForMaintenance(
  projectId: string,
  projectDir: string,
  mode?: 'local' | 'versioned',
) {
  const { loadKnowledgeWorkspace } = await import('../knowledge/workspace.js');
  if (mode) return loadKnowledgeWorkspace({ projectId, dataDir: projectDir, mode });
  const [versioned, local] = await Promise.all([
    loadKnowledgeWorkspace({ projectId, dataDir: projectDir, mode: 'versioned' }),
    loadKnowledgeWorkspace({ projectId, dataDir: projectDir, mode: 'local' }),
  ]);
  return versioned ?? local;
}

async function runAutomaticConsolidation(
  projectId: string,
  projectDir: string,
  options: { afterId: number; limit: number },
): Promise<{ nextCursor?: number }> {
  const { isLLMEnabled } = await import('../llm/provider.js');
  if (!isLLMEnabled()) {
    const { executeConsolidation } = await import('../memory/consolidation.js');
    const result = await executeConsolidation(projectDir, projectId, {
      threshold: 0.55,
      afterId: options.afterId,
      limit: options.limit,
    });
    return result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor };
  }

  const [{ getObservationStore }, { deduplicateMemory }] = await Promise.all([
    import('../store/obs-store.js'),
    import('../llm/memory-manager.js'),
  ]);
  const store = getObservationStore();
  const page = await store.loadByProject(projectId, {
    status: 'active',
    afterId: options.afterId,
    limit: options.limit + 1,
  });
  const hasMore = page.length > options.limit;
  const allObservations = hasMore ? page.slice(0, options.limit) : page;
  const nextCursor = hasMore && allObservations.length > 0
    ? allObservations[allObservations.length - 1].id
    : undefined;
  if (allObservations.length <= 10) {
    return nextCursor === undefined ? {} : { nextCursor };
  }

  const grouped = new Map<string, typeof allObservations>();
  for (const observation of allObservations) {
    const key = `${observation.entityName}::${observation.type}`;
    const group = grouped.get(key) ?? [];
    group.push(observation);
    grouped.set(key, group);
  }

  const toResolve: number[] = [];
  const maxDedupCalls = 15;
  let dedupCalls = 0;
  for (const group of grouped.values()) {
    if (group.length < 2 || dedupCalls >= maxDedupCalls) continue;
    group.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    for (let index = 0; index < group.length - 1 && index < 3 && dedupCalls < maxDedupCalls; index++) {
      try {
        dedupCalls++;
        const older = group[index];
        const newer = group[index + 1];
        const decision = await withTimeout(
          deduplicateMemory(
            { title: newer.title, narrative: newer.narrative, facts: newer.facts },
            [{ id: older.id, title: older.title, narrative: older.narrative, facts: older.facts.join('\n') }],
          ),
          DEDUP_PER_PAIR_TIMEOUT_MS,
          `Dedup pair #${older.id}<->#${newer.id}`,
        );
        if (decision && (decision.action === 'UPDATE' || decision.action === 'NONE')) {
          toResolve.push(decision.action === 'UPDATE' ? older.id : newer.id);
        } else if (decision?.action === 'DELETE' && decision.targetId) {
          toResolve.push(decision.targetId);
        }
      } catch {
        // One slow or malformed LLM decision must not abandon the maintenance job.
      }
    }
  }
  if (toResolve.length > 0) {
    const uniqueToResolve = [...new Set(toResolve)];
    await store.atomic(async (tx) => {
      const updates = await Promise.all(
        uniqueToResolve.map((id) => tx.setStatus(id, 'resolved', 'active')),
      );
      const changedIds = uniqueToResolve.filter((_, index) => updates[index]);
      await Promise.all(changedIds.map((id) => tx.enqueueMaintenanceJob?.({
        projectId,
        kind: 'observation-project',
        dedupeKey: `observation-project:${id}`,
        payload: { observationId: id },
      })));
    });
  }
  return nextCursor === undefined ? {} : { nextCursor };
}

export function createProjectMaintenanceHandler(
  projectId: string,
  projectDir: string,
  projectRoot?: string,
  options: { maintenanceQueue?: MaintenanceQueue } = {},
): MaintenanceJobHandler {
  return async (job): Promise<MaintenanceJobRunResult> => {
    if (job.projectId !== projectId) {
      return { action: 'reschedule', delayMs: VECTOR_RETRY_DELAY_MS };
    }

    if (
      (job.kind === 'retention-archive'
        || job.kind === 'consolidation'
        || job.kind === 'long-term-maintenance'
        || job.kind === 'sleep-reflection')
      && !(await automaticCleanupEnabled(projectRoot))
    ) {
      return { action: 'complete' };
    }

    if (job.kind === 'media-video-generation') {
      const { runMiniMaxVideoGenerationJob } = await import('../media/video-jobs.js');
      return runMiniMaxVideoGenerationJob(job, { dataDir: projectDir, projectId });
    }

    if (job.kind === 'media-audio-transcription') {
      const { runAudioTranscriptionJob } = await import('../media/audio-jobs.js');
      return runAudioTranscriptionJob(job, { dataDir: projectDir, projectId });
    }

    if (job.kind === 'retention-archive') {
      const { archiveExpiredBatch } = await import('../memory/retention.js');
      const limit = retentionBatchSize(job.payload);
      const result = await archiveExpiredBatch(projectDir, {
        projectId,
        afterId: retentionCursor(job.payload),
        limit,
      });
      if (result.nextCursor !== undefined) {
        return {
          action: 'reschedule',
          delayMs: 0,
          resetAttempts: true,
          payload: { cursor: result.nextCursor, limit },
        };
      }
      return { action: 'complete' };
    }

    if (job.kind === 'long-term-maintenance') {
      const { maintainLongTermMemories } = await import('../memory/long-term.js');
      await maintainLongTermMemories({ dataDir: projectDir, projectId, projectRoot });
      // Decay and supersede thresholds are measured in days: one daily pass is
      // plenty. Rescheduling the same row keeps a quiet, durable heartbeat.
      return { action: 'reschedule', delayMs: 24 * 60 * 60 * 1000, resetAttempts: true };
    }

    if (job.kind === 'sleep-reflection') {
      const { runSleepReflection } = await import('../memory/sleep-reflection.js');
      const limit = consolidationBatchSize(job.payload);
      const result = await runSleepReflection({
        projectRoot,
        dataDir: projectDir,
        projectId,
        afterId: consolidationCursor(job.payload),
        limit,
        useLLM: job.payload.useLLM !== false,
      });
      const progress = {
        attempted: result.scanned,
        succeeded: result.scanned,
        failed: 0,
        remaining: result.nextCursor !== undefined ? 1 : 0,
      };
      if (result.nextCursor !== undefined) {
        return {
          action: 'reschedule',
          delayMs: 0,
          resetAttempts: true,
          payload: { ...job.payload, cursor: result.nextCursor, limit },
          progress,
        };
      }
      if (job.payload.periodic === true) {
        return {
          action: 'reschedule',
          delayMs: 12 * 60 * 60 * 1000,
          resetAttempts: true,
          payload: { source: 'heartbeat', periodic: true, limit },
          progress: { ...progress, remaining: 0 },
        };
      }
      return { action: 'complete', progress: { ...progress, remaining: 0 } };
    }

    if (job.kind === 'consolidation') {
      const limit = consolidationBatchSize(job.payload);
      const result = await runAutomaticConsolidation(projectId, projectDir, {
        afterId: consolidationCursor(job.payload),
        limit,
      });
      if (result.nextCursor !== undefined) {
        return {
          action: 'reschedule',
          delayMs: 0,
          resetAttempts: true,
          payload: { cursor: result.nextCursor, limit },
        };
      }
      return { action: 'complete' };
    }

    if (job.kind === 'codegraph-refresh') {
      if (!projectRoot) {
        throw new Error(`CodeGraph refresh requires a project root for ${projectId}`);
      }
      const [
        { CodeGraphStore },
        { createCodeGraphDerivedView },
        { backfillMissingObservationCodeRefs },
        { getObservationStore },
        { getResolvedConfig },
      ] = await Promise.all([
        import('../codegraph/store.js'),
        import('../codegraph/derived-view.js'),
        import('../codegraph/binder.js'),
        import('../store/obs-store.js'),
        import('../config/resolved-config.js'),
      ]);
      const codegraphConfig = getResolvedConfig({ projectRoot }).codegraph;
      // Re-check queued automatic work if configuration changed while it waited.
      if (codegraphConfig.autoRefresh === 'never' &&
          (job.payload?.source === 'hook-file-mutation' || job.payload?.source === 'startup')) {
        return { action: 'complete' };
      }
      const checkpoint = job.leaseOwner ? new MaintenanceJobStore(projectDir).graphCheckpoint(job) : undefined;
      const codeGraphView = createCodeGraphDerivedView(projectDir);
      try {
        await codeGraphView.refresh({
          projectId,
          projectRoot,
          exclude: codegraphConfig.excludePatterns,
          maxFiles: codeGraphMaxFiles(job.payload),
          maxFileBytes: codegraphConfig.maxFileBytes,
          ...(checkpoint ? { checkpoint } : {}),
        });
        // The database is shared with live memory writers. Reserve VACUUM for explicit maintenance.
      } catch (error) {
        if (error instanceof GraphRefreshPaused) return { action: 'reschedule', delayMs: 0 };
        throw error;
      } finally {
        await codeGraphView.close();
      }
      const store = new CodeGraphStore();
      await store.init(projectDir);
      const activeObservations = await getObservationStore().loadByProject(projectId, { status: 'active' });
      await backfillMissingObservationCodeRefs(store, activeObservations);
      const snapshot = store.latestSnapshot(projectId);
      enqueueClaimRequalification({
        projectId,
        dataDir: projectDir,
        source: 'codegraph-refresh',
        ...(snapshot?.id ? { snapshotId: snapshot.id } : {}),
        ...(options.maintenanceQueue ? { queue: options.maintenanceQueue } : {}),
      });
      enqueueObservationQualification({
        projectId,
        dataDir: projectDir,
        source: 'codegraph-refresh',
        ...(options.maintenanceQueue ? { queue: options.maintenanceQueue } : {}),
      });
      return { action: 'complete' };
    }

    if (job.kind === 'observation-project') {
      const id = observationId(job.payload);
      if (!id) return { action: 'complete' };
      const [
        { CodeGraphStore },
        { bindObservationToCode },
        { EvidenceCardStore },
        { getObservationStore },
      ] = await Promise.all([
        import('../codegraph/store.js'),
        import('../codegraph/binder.js'),
        import('../store/evidence-store.js'),
        import('../store/obs-store.js'),
      ]);
      const observation = await getObservationStore().getById(id);
      const codeStore = new CodeGraphStore();
      await codeStore.init(projectDir);
      const evidence = new EvidenceCardStore();
      await evidence.init(projectDir);
      if (!observation || observation.projectId !== projectId) {
        // Canonical record was deleted or moved out of this project: prune stale downstream views.
        evidence.deleteByCandidate(projectId, 'observation', String(id));
        codeStore.replaceObservationRefs(projectId, id, []);
        try {
          const [{ getActiveSemanticIndexProfile }, { deleteSemanticVector }] = await Promise.all([
            import('../store/orama-store.js'),
            import('../search/semantic-index.js'),
          ]);
          const profile = getActiveSemanticIndexProfile();
          if (profile) {
            await deleteSemanticVector(projectDir, profile, id, projectId);
          }
        } catch {
          // Semantic vector pruning is best-effort; SQLite evidence & code refs are already clean.
        }
        return { action: 'complete' };
      }
      await bindObservationToCode(codeStore, observation);
      evidence.upsertObservation(observation);
      return { action: 'complete' };
    }

    if (job.kind === 'observation-qualify') {
      const [
        { CodeGraphStore },
        { bindObservationToCode },
        { getObservationStore },
        { qualifyCandidateFromCurrentCode },
        { updateObservationAdmission },
      ] = await Promise.all([
        import('../codegraph/store.js'),
        import('../codegraph/binder.js'),
        import('../store/obs-store.js'),
        import('../memory/admission.js'),
        import('../memory/observations.js'),
      ]);
      const codeStore = new CodeGraphStore();
      await codeStore.init(projectDir);
      const limit = observationQualificationBatchSize(job.payload);
      const page = await getObservationStore().loadByProject(projectId, {
        status: 'active',
        afterId: observationQualificationCursor(job.payload),
        limit: limit + 1,
      });
      const hasMore = page.length > limit;
      const observations = hasMore ? page.slice(0, limit) : page;
      const indexedAtMs = Date.parse(codeStore.status(projectId).indexedAt ?? '');

      for (const observation of observations) {
        if (observation.admissionState !== 'candidate') continue;
        // A candidate may only earn delivery after a Code Memory scan that
        // happened at or after it was captured. A stale snapshot is evidence
        // about an earlier project state, not a reason to inject this record.
        if (!Number.isFinite(indexedAtMs) || indexedAtMs < Date.parse(observation.createdAt)) continue;
        await bindObservationToCode(codeStore, observation);
        const currentCodeReferenceCount = codeStore
          .listObservationRefs(projectId, observation.id)
          .filter((reference) => reference.status === 'current')
          .length;
        const qualification = qualifyCandidateFromCurrentCode({
          observation,
          currentCodeReferenceCount,
        });
        if (!qualification) continue;
        await updateObservationAdmission({
          observationId: observation.id,
          projectId,
          expectedState: 'candidate',
          // Automatic capture earns project visibility only after a current
          // Code Memory link exists. Explicit/private records retain scope.
          ...(observation.sourceDetail === 'hook' ? { visibility: 'project' as const } : {}),
          ...qualification,
        });
      }

      if (hasMore && observations.length > 0) {
        return {
          action: 'reschedule',
          delayMs: 0,
          resetAttempts: true,
          payload: {
            ...job.payload,
            cursor: observations[observations.length - 1].id,
            limit,
          },
        };
      }
      return { action: 'complete' };
    }

    if (job.kind === 'claim-derive') {
      const id = observationId(job.payload);
      if (!id) throw new Error('Claim derivation requires a positive observationId');
      const [
        { CodeGraphStore },
        { ClaimStore },
        { bindObservationToCode },
        { deriveLowRiskClaimsFromObservation },
        { getObservationStore },
      ] = await Promise.all([
        import('../codegraph/store.js'),
        import('../knowledge/claim-store.js'),
        import('../codegraph/binder.js'),
        import('../knowledge/claims.js'),
        import('../store/obs-store.js'),
      ]);
      const observation = await getObservationStore().getById(id);
      if (!observation || observation.projectId !== projectId) return { action: 'complete' };
      const codeStore = new CodeGraphStore();
      const claimStore = new ClaimStore();
      await Promise.all([codeStore.init(projectDir), claimStore.init(projectDir)]);
      await bindObservationToCode(codeStore, observation);
      const derived = deriveLowRiskClaimsFromObservation(claimStore, observation, codeStore);
      if (derived.length > 0) {
        enqueueKnowledgeFollowups({
          projectId,
          dataDir: projectDir,
          source: 'claim-derive:' + id,
          includeCompile: true,
          ...(options.maintenanceQueue ? { queue: options.maintenanceQueue } : {}),
        });
      }
      return { action: 'complete' };
    }

    if (job.kind === 'claim-requalification') {
      const [
        { CodeGraphStore },
        { ClaimStore },
        { bindObservationToCode },
        { deriveLowRiskClaimsFromObservation, requalifyClaimsForCodeState },
        { getObservationStore },
      ] = await Promise.all([
        import('../codegraph/store.js'),
        import('../knowledge/claim-store.js'),
        import('../codegraph/binder.js'),
        import('../knowledge/claims.js'),
        import('../store/obs-store.js'),
      ]);
      const codeStore = new CodeGraphStore();
      const claimStore = new ClaimStore();
      await Promise.all([codeStore.init(projectDir), claimStore.init(projectDir)]);
      const limit = claimDerivationBatchSize(job.payload);
      const observations = await getObservationStore().loadByProject(projectId, {
        status: 'active',
        afterId: claimDerivationCursor(job.payload),
        limit,
      });
      let derivedCount = 0;
      for (const observation of observations) {
        await bindObservationToCode(codeStore, observation);
        derivedCount += deriveLowRiskClaimsFromObservation(claimStore, observation, codeStore).length;
      }
      requalifyClaimsForCodeState(claimStore, codeStore, projectId);
      if (observations.length === limit) {
        return {
          action: 'reschedule',
          delayMs: 0,
          resetAttempts: true,
          payload: {
            ...job.payload,
            cursor: observations[observations.length - 1].id,
            limit,
          },
        };
      }
      enqueueKnowledgeFollowups({
        projectId,
        dataDir: projectDir,
        source: 'claim-requalification',
        includeCompile: derivedCount > 0,
        ...(options.maintenanceQueue ? { queue: options.maintenanceQueue } : {}),
      });
      return { action: 'complete' };
    }

    if (job.kind === 'knowledge-compile') {
      const workspace = await loadWorkspaceForMaintenance(projectId, projectDir, workspaceMode(job.payload));
      if (!workspace) return { action: 'complete' };
      if (workspace.mode === 'versioned' && job.payload.allowVersionedWrite !== true) {
        return { action: 'complete' };
      }
      const [{ ClaimStore }, { compileKnowledgeWorkspace }] = await Promise.all([
        import('../knowledge/claim-store.js'),
        import('../knowledge/wiki.js'),
      ]);
      const claims = new ClaimStore();
      await claims.init(projectDir);
      await compileKnowledgeWorkspace({ workspace, claims, projectRoot });
      enqueueKnowledgeFollowups({
        projectId,
        dataDir: projectDir,
        source: 'knowledge-compile',
        ...(options.maintenanceQueue ? { queue: options.maintenanceQueue } : {}),
      });
      return { action: 'complete' };
    }

    if (job.kind === 'workflow-index') {
      const workspace = await loadWorkspaceForMaintenance(projectId, projectDir, workspaceMode(job.payload));
      if (!workspace) return { action: 'complete' };
      const { syncCanonicalWorkflows } = await import('../knowledge/workflows.js');
      await syncCanonicalWorkflows(workspace);
      return { action: 'complete' };
    }

    if (job.kind === 'knowledge-lint') {
      const workspace = await loadWorkspaceForMaintenance(projectId, projectDir, workspaceMode(job.payload));
      if (!workspace) return { action: 'complete' };
      const [
        { ClaimStore },
        { CodeGraphStore },
        { lintKnowledgeWorkspace },
      ] = await Promise.all([
        import('../knowledge/claim-store.js'),
        import('../codegraph/store.js'),
        import('../knowledge/wiki.js'),
      ]);
      const claims = new ClaimStore();
      const codeStore = new CodeGraphStore();
      await Promise.all([claims.init(projectDir), codeStore.init(projectDir)]);
      await lintKnowledgeWorkspace({ workspace, projectRoot, claims, codeStore });
      return { action: 'complete' };
    }

    if (job.kind !== 'vector-backfill') {
      throw new Error(`No runtime handler is registered for maintenance job: ${job.kind}`);
    }

    const { isEmbeddingExplicitlyDisabled } = await import('../embedding/provider.js');
    if (isEmbeddingExplicitlyDisabled()) return { action: 'complete' };

    const {
      backfillVectorEmbeddings,
      getVectorStatus,
      waitForMissingVectorDetection,
    } = await import('../memory/observations.js');
    await waitForMissingVectorDetection?.();
    const before = getVectorStatus(projectId);
    if (before.missing === 0) {
      resolveSupersededVectorFailures(projectDir, projectId);
      return { action: 'complete' };
    }

    const result = await backfillVectorEmbeddings({
      projectId,
      limit: vectorBatchSize(job.payload),
    });
    const after = getVectorStatus(projectId);
    if (after.missing === 0) {
      resolveSupersededVectorFailures(projectDir, projectId);
      return {
        action: 'complete',
        progress: {
          attempted: result.attempted,
          succeeded: result.succeeded,
          failed: result.failed,
          remaining: 0,
        },
      };
    }

    if (result.failed > 0 && result.succeeded === 0) {
      const streak = vectorBackfillFailureStreak(job.payload) + 1;
      return {
        action: 'reschedule',
        status: 'retry',
        delayMs: vectorBackfillRetryDelayMs(streak),
        // This is a recoverable provider/index state, not a terminal job error.
        // Keeping one retry row prevents new MCP processes from creating a storm.
        resetAttempts: true,
        payload: {
          ...job.payload,
          vectorBackfillFailureStreak: streak,
        },
        progress: {
          attempted: result.attempted,
          succeeded: result.succeeded,
          failed: result.failed,
          remaining: after.missing,
        },
        lastError: result.lastError ?? `vector backfill made no progress (${result.failed}/${result.attempted} failed)`,
      };
    }

    const priorFailureStreak = vectorBackfillFailureStreak(job.payload);
    const payload = withoutVectorBackfillFailureStreak(job.payload);
    return {
      action: 'reschedule',
      delayMs: result.attempted === 0 ? VECTOR_RETRY_DELAY_MS : 0,
      resetAttempts: result.succeeded > 0,
      progress: {
        attempted: result.attempted,
        succeeded: result.succeeded,
        failed: result.failed,
        remaining: after.missing,
      },
      ...(result.succeeded > 0 ? {
        ...(priorFailureStreak > 0 ? { payload } : {}),
        ...(result.failed > 0 && result.lastError
          ? { lastError: result.lastError }
          : priorFailureStreak > 0 ? { clearLastError: true } : {}),
      } : {}),
    };
  };
}

/**
 * Keep vector writes with the active in-memory search index. Everything that
 * can scan disk or consolidate a large corpus runs in a separate process so
 * an MCP request never shares its event loop with maintenance work.
 */
export function createProjectMaintenanceDispatcher(
  projectId: string,
  projectDir: string,
  projectRoot: string,
  isolatedRunner: typeof runMaintenanceInChildProcess = runMaintenanceInChildProcess,
): MaintenanceJobHandler {
  const inProcessHandler = createProjectMaintenanceHandler(projectId, projectDir, projectRoot);
  return async (job): Promise<MaintenanceJobRunResult> => {
    if (job.kind === 'vector-backfill') {
      return (await inProcessHandler(job)) ?? { action: 'complete' };
    }
    return isolatedRunner({ job, projectRoot, dataDir: projectDir });
  };
}
