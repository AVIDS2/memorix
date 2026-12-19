import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { truncateToTokenBudget } from '../compact/token-budget.js';
import { getResolvedConfig } from '../config/resolved-config.js';
import { createRuntimeContext, type RuntimeContext } from '../core/runtime-context.js';
import {
  buildTaskWorkset,
  type TaskWorkset,
  type WorksetCaution,
  type WorksetContinuation,
} from '../knowledge/workset.js';
import type { ContextDeliveryTarget } from '../knowledge/context-assembly.js';
import { sanitizeCredentials } from '../memory/secret-filter.js';
import type { AgentTarget, ObservationReader, ProjectInfo } from '../types.js';
import { backfillMissingObservationCodeRefs, type CodeRefBackfillResult } from './binder.js';
import { collectCurrentProjectFacts, formatGitFact, type CurrentProjectFacts } from './current-facts.js';
import { refreshProjectLite } from './lite-provider.js';
import {
  getExternalCodeGraphContext,
  inspectExternalCodeGraph,
  type ExternalCodeGraphRunner,
} from './external-provider.js';
import type { CodeGraphOutline, CodeGraphProviderQuality } from './types.js';
import { buildSemanticContext, qualityWithPersistedSemantic } from './semantic-context.js';
import {
  buildProjectContextExplain,
  type ProjectContextExplain,
  type ProjectContextObservation,
  type ProjectContextOverview,
} from './project-context.js';
import { CodeGraphStore } from './store.js';
import { isEligibleForAutomaticDelivery } from '../memory/admission.js';
import {
  getSessionResumeBrief,
  isFreshSessionForResume,
  isMeaningfulSessionSummary,
} from '../memory/session.js';
import { listLongTermMemories } from '../memory/long-term.js';
import { filterReadableObservations } from '../memory/visibility.js';
import { initSessionStore } from '../store/session-store.js';
import { buildCodeGraphDerivedView } from '../knowledge/context-receipt.js';
import type { TaskContinuityLedger } from '../knowledge/task-continuity.js';
import {
  isContinuationTask,
  lensPathCandidates,
  lensVerificationHints,
  rankLensPaths,
  rankLensSources,
  resolveTaskLens,
  shouldShowLensSource,
  type TaskLens,
} from './task-lens.js';

export type AutoContextRefreshMode = 'auto' | 'always' | 'never';

export interface AutoContextRefreshResult {
  mode: AutoContextRefreshMode;
  performed: boolean;
  reason: 'forced' | 'empty-index' | 'missing-scan-time' | 'stale-index' | 'fresh-enough' | 'disabled' | 'queued' | 'failed';
  message: string;
  backfill?: CodeRefBackfillResult;
}

export interface AutoProjectContext {
  project: Pick<ProjectInfo, 'id' | 'name' | 'rootPath'>;
  task?: string;
  lens: TaskLens;
  currentFacts: CurrentProjectFacts;
  overview: ProjectContextOverview;
  explain: ProjectContextExplain;
  refresh: AutoContextRefreshResult;
  providerQuality: CodeGraphProviderQuality;
  /** Present only when the caller asked to continue prior work. */
  continuation?: WorksetContinuation;
  continuity?: TaskContinuityLedger;
  workset: TaskWorkset;
}

export interface AutoProjectBrief {
  lens: TaskLens['id'];
  lensDescription: string;
  startHere: string[];
  reliableMemoryIds: number[];
  visibleCautionIds: number[];
  hiddenReliableCount: number;
  hiddenCautionCount: number;
  suggestedVerification: string[];
}

const DEFAULT_MAX_AGE_MS = 10 * 60 * 1000;
const COMPACT_CHECKPOINT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function activeProjectObservations(
  observations: ProjectContextObservation[],
  projectId: string,
): ProjectContextObservation[] {
  return observations.filter(obs => obs.projectId === projectId && (obs.status ?? 'active') === 'active');
}

function deliveryEligibleProjectObservations(
  observations: ProjectContextObservation[],
  projectId: string,
): ProjectContextObservation[] {
  return activeProjectObservations(observations, projectId)
    .filter((observation) => isEligibleForAutomaticDelivery(observation));
}

/**
 * The always-on block: a small "who you are and what this workspace is
 * doing" context every brief carries, whatever the task. It mirrors the
 * memory-native feel of a per-session MEMORY.md and stays strictly bounded:
 * profile 2 lines, latest session 1 line, durable facts 2 lines.
 */
async function buildAlwaysOnBlock(input: {
  dataDir: string;
  projectId: string;
  reader: ObservationReader;
  eligible: ProjectContextObservation[];
  now: Date;
}): Promise<{ profile: string[]; state?: string; durable: string[] }> {
  // Profile: personal-visibility observations the guidance teaches as
  // entityName 'user-profile'. Only their owner's reader sees them.
  const profile = filterReadableObservations(input.eligible, input.reader)
    .filter(observation => (
      observation as unknown as { visibility?: string; entityName?: string }
    ).visibility === 'personal'
      && (
        observation as unknown as { entityName?: string }
      ).entityName === 'user-profile')
    .slice(0, 2)
    .map(observation => compactContinuationText(observation.title, 22));

  // Workspace state: the latest fresh, meaningful completed session summary.
  // Filters out implicit-end placeholders and stale sessions (>14 days old).
  let state: string | undefined;
  try {
    await initSessionStore(input.dataDir);
    const { getSessionStore } = await import('../store/session-store.js');
    const sessions = await getSessionStore().loadByProject(input.projectId);
    const nowMs = input.now.getTime();
    const latest = sessions
      .filter(session => (
        session.endedAt
        && isMeaningfulSessionSummary(session.summary)
        && isFreshSessionForResume(session, nowMs)
      ))
      .sort((a, b) => Date.parse(b.endedAt ?? '') - Date.parse(a.endedAt ?? ''))[0];
    if (latest?.summary) state = compactContinuationText(latest.summary, 40);
  } catch { /* session context is optional enrichment */ }

  // Durable facts: the most recently updated approved long-term memories.
  const durable: string[] = [];
  try {
    const items = await listLongTermMemories({
      dataDir: input.dataDir,
      reader: {
        projectId: input.projectId,
        ...(input.reader.agentId ? { agentId: input.reader.agentId } : {}),
        ...(input.reader.isTeamMember ? { isTeamMember: true } : {}),
      },
      limit: 10,
    });
    durable.push(...items
      .filter(item => item.memory.state === 'approved')
      .sort((a, b) => (b.memory.updatedAt ?? '').localeCompare(a.memory.updatedAt ?? ''))
      .slice(0, 2)
      .map(item => item.memory.kind + ': ' + compactContinuationText(item.memory.title, 22)));
  } catch { /* long-term memory is optional enrichment */ }

  return { profile, state, durable };
}

function decideRefresh(input: {
  mode: AutoContextRefreshMode;
  status: ReturnType<CodeGraphStore['status']>;
  maxAgeMs: number;
  nowMs: number;
}): Pick<AutoContextRefreshResult, 'performed' | 'reason' | 'message'> {
  if (input.mode === 'never') {
    return { performed: false, reason: 'disabled', message: 'Automatic project scan disabled.' };
  }
  if (input.mode === 'always') {
    return { performed: true, reason: 'forced', message: 'Project scan refreshed on request.' };
  }
  if (input.status.files === 0) {
    return { performed: true, reason: 'empty-index', message: 'Project scan created because no code memory existed yet.' };
  }
  if (!input.status.indexedAt) {
    return { performed: true, reason: 'missing-scan-time', message: 'Project scan refreshed because scan time was missing.' };
  }

  const indexedAtMs = Date.parse(input.status.indexedAt);
  if (!Number.isFinite(indexedAtMs)) {
    return { performed: true, reason: 'missing-scan-time', message: 'Project scan refreshed because scan time was unreadable.' };
  }
  if (input.nowMs - indexedAtMs > input.maxAgeMs) {
    return { performed: true, reason: 'stale-index', message: 'Project scan refreshed because code memory was stale.' };
  }

  return { performed: false, reason: 'fresh-enough', message: 'Existing project scan is fresh enough.' };
}

export async function buildAutoProjectContext(input: {
  project: Pick<ProjectInfo, 'id' | 'name' | 'rootPath'>;
  dataDir: string;
  observations: ProjectContextObservation[];
  task?: string;
  taskId?: string;
  conditions?: string;
  continuity?: TaskContinuityLedger;
  /** Explicit host target for task-compatible workflow selection. */
  agent?: AgentTarget;
  refresh?: AutoContextRefreshMode;
  maxAgeMs?: number;
  now?: Date;
  exclude?: string[];
  maxFileBytes?: number;
  /** Test-only injection point; production uses the bounded local runner. */
  externalRunner?: ExternalCodeGraphRunner;
  /** Reader used when continuation retrieval loads session and durable memory evidence. */
  reader?: ObservationReader;
  /** Auto detects continuation language; always is used by the explicit resume path. */
  continuation?: 'auto' | 'always' | 'never';
  /**
   * Suppress a checkpoint already delivered through a host-native channel in
   * this exact session. Other agents and later sessions remain eligible.
   */
  excludeCompactionCheckpointFor?: {
    sessionId: string;
    agent: string;
  };
  /**
   * When supplied, a needed refresh is queued instead of running in this
   * request. MCP and hook callers use this to keep their response path fast.
   */
  enqueueRefresh?: () => void | Promise<void>;
  /** The caller surface is recorded in the Workset receipt, not its prompt. */
  deliveryTarget?: ContextDeliveryTarget;
  /** Optional pre-resolved immutable RuntimeContext to avoid re-reading config files per call. */
  runtimeContext?: RuntimeContext;
}): Promise<AutoProjectContext> {
  const now = input.now ?? new Date();
  const task = input.task?.trim();
  const lens = resolveTaskLens(task);
  const continuationRequested = input.continuation === 'always'
    || (input.continuation !== 'never' && isContinuationTask(task));
  const runtime = input.runtimeContext ?? createRuntimeContext({
    projectId: input.project.id,
    projectRoot: input.project.rootPath,
    dataDir: input.dataDir,
    config: getResolvedConfig({ projectRoot: input.project.rootPath }),
  });
  const codegraphConfig = runtime.config.codegraph;
  const refreshMode = input.refresh ?? codegraphConfig.autoRefresh ?? 'auto';
  const exclude = input.exclude ?? (codegraphConfig.excludePatterns ? [...codegraphConfig.excludePatterns] : undefined);
  const maxFileBytes = input.maxFileBytes ?? codegraphConfig.maxFileBytes;
  const store = new CodeGraphStore();
  await store.init(input.dataDir);

  const initialStatus = store.status(input.project.id);
  const decision = decideRefresh({
    mode: refreshMode,
    status: initialStatus,
    maxAgeMs: input.maxAgeMs ?? DEFAULT_MAX_AGE_MS,
    nowMs: now.getTime(),
  });

  let refresh: AutoContextRefreshResult = {
    mode: refreshMode,
    ...decision,
  };

  if (decision.performed) {
    if (input.enqueueRefresh) {
      try {
        await input.enqueueRefresh();
        refresh = {
          mode: refreshMode,
          performed: false,
          reason: 'queued',
          message: 'Code Memory refresh queued; this brief uses the latest completed scan.',
        };
      } catch (error) {
        refresh = {
          mode: refreshMode,
          performed: false,
          reason: 'failed',
          message: `Could not queue Code Memory refresh: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    } else {
      try {
        await refreshProjectLite(store, {
          projectId: input.project.id,
          projectRoot: input.project.rootPath,
          exclude,
          maxFileBytes,
        });
        const backfill = await backfillMissingObservationCodeRefs(
          store,
          activeProjectObservations(input.observations, input.project.id) as any,
        );
        try {
          const { MaintenanceTargetStore } = await import('../runtime/maintenance-targets.js');
          new MaintenanceTargetStore(input.dataDir).register({
            projectId: input.project.id,
            projectRoot: input.project.rootPath,
            dataDir: input.dataDir,
          });
          const {
            enqueueClaimRequalification,
            enqueueObservationQualification,
          } = await import('../runtime/lifecycle.js');
          enqueueClaimRequalification({
            dataDir: input.dataDir,
            projectId: input.project.id,
            source: 'foreground-refresh',
            snapshotId: store.latestSnapshot(input.project.id)?.id,
          });
          enqueueObservationQualification({
            dataDir: input.dataDir,
            projectId: input.project.id,
            source: 'foreground-refresh',
          });
        } catch {
          // The completed scan remains useful even if its later maintenance cannot queue.
        }
        refresh = { ...refresh, backfill };
      } catch (error) {
        refresh = {
          mode: refreshMode,
          performed: false,
          reason: 'failed',
          message: `Project scan failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
  }

  const explain = buildProjectContextExplain({
    project: input.project,
    store,
    // Binding sees all active evidence, but automatic delivery sees only
    // evidence that has passed the control-plane admission gate.
    observations: deliveryEligibleProjectObservations(input.observations, input.project.id),
    exclude,
  });
  const overview = explain.overview;
  const currentFacts = collectCurrentProjectFacts({ project: input.project, now });
  const latestSnapshot = overview.code.latestSnapshot;
  let codeEvolution: TaskWorkset['codeEvolution'];
  if (continuationRequested && latestSnapshot?.previousSnapshotId && latestSnapshot.changedPathCount > 0) {
    const diff = store.diffSnapshots(input.project.id, latestSnapshot.previousSnapshotId, latestSnapshot.id);
    if (diff.available && diff.changes.length > 0) {
      const impact = store.impactSlice(input.project.id, diff.changes.map(change => change.path));
      const changedFileIds = new Set([
        ...store.listSnapshotFiles(diff.fromSnapshotId),
        ...store.listSnapshotFiles(diff.toSnapshotId),
      ].filter(file => diff.changes.some(change => change.path === file.path)).map(file => file.fileId));
      codeEvolution = {
        fromSnapshotId: diff.fromSnapshotId,
        toSnapshotId: diff.toSnapshotId,
        changes: diff.changes.slice(0, 5).map(change => ({ path: change.path, kind: change.kind })),
        directlyConnectedPaths: impact.directlyConnectedPaths.slice(0, 3),
        affectedMemoryCount: store.countStaleObservationRefsForFiles(input.project.id, [...changedFileIds]),
        truncated: impact.truncated || diff.changes.length > 5,
      };
    }
  }
  const sourceSets = lensSourceSets({ task, lens, explain });
  let semanticOutline: CodeGraphOutline | undefined;
  let externalCaution: string | undefined;
  let providerQuality: CodeGraphProviderQuality;
  if (task) {
    const internalOutline = buildSemanticContext({
      store,
      projectId: input.project.id,
      task,
      preferredPaths: overview.suggestedReads,
      maxNodes: 8,
      maxEdges: 12,
    });
    const external = await getExternalCodeGraphContext({
      projectRoot: input.project.rootPath,
      task,
      exclude,
      mode: codegraphConfig.externalContext,
      command: codegraphConfig.externalCommand,
      timeoutMs: codegraphConfig.externalTimeoutMs,
      ...(input.externalRunner ? { runner: input.externalRunner } : {}),
    });
    semanticOutline = external.outline ?? internalOutline;
    externalCaution = external.outline ? external.caution : internalOutline ? undefined : external.caution;
    providerQuality = qualityWithPersistedSemantic(external.quality, store.status(input.project.id));
  } else {
    const external = await inspectExternalCodeGraph({
      projectRoot: input.project.rootPath,
      mode: codegraphConfig.externalContext,
      command: codegraphConfig.externalCommand,
      timeoutMs: codegraphConfig.externalTimeoutMs,
      ...(input.externalRunner ? { runner: input.externalRunner } : {}),
    });
    providerQuality = qualityWithPersistedSemantic(external.quality, store.status(input.project.id));
  }
  const externalStartHere = semanticOutline
    ? semanticOutline.entryPoints.map(entry => entry.path)
    : [];
  const startHere = [...new Set([
    ...rankLensPaths([
      ...existingLensCandidates(input.project.rootPath, lens),
      ...overview.suggestedReads,
    ], lens, task),
    ...externalStartHere,
  ])].slice(0, 5);
  const runtimeCautions: WorksetCaution[] = [];
  if (refresh.reason === 'queued') {
    runtimeCautions.push({ kind: 'codegraph-refresh-queued', message: refresh.message });
  } else if (refresh.reason === 'failed') {
    runtimeCautions.push({ kind: 'codegraph-refresh-failed', message: refresh.message });
  }
  if (externalCaution) {
    runtimeCautions.push({ kind: 'external-codegraph-fallback', message: externalCaution });
  }
  // Project Context is also used by lightweight callers that have not touched
  // session APIs yet. Initialize only when continuation was requested so a
  // normal Workset remains independent of session persistence.
  let continuation: WorksetContinuation | undefined;
  if (continuationRequested) {
    await initSessionStore(input.dataDir);
    continuation = await getSessionResumeBrief(input.project.id, task, input.reader, { now });
    const { CompactionCheckpointStore } = await import('../store/compaction-checkpoint-store.js');
    const checkpoint = new CompactionCheckpointStore(input.dataDir).findLatestCompleted(
      input.project.id,
      input.excludeCompactionCheckpointFor
        ? { excludeSession: input.excludeCompactionCheckpointFor }
        : undefined,
    );
    const completedAtMs = checkpoint ? Date.parse(checkpoint.completedAt ?? checkpoint.preCapturedAt) : Number.NaN;
    if (
      checkpoint
      && Number.isFinite(completedAtMs)
      && completedAtMs <= now.getTime()
      && now.getTime() - completedAtMs <= COMPACT_CHECKPOINT_MAX_AGE_MS
    ) {
      continuation.compactCheckpoint = {
        id: checkpoint.id,
        agent: checkpoint.agent,
        captureKind: checkpoint.captureKind === 'native-summary' ? 'native-summary' : 'lifecycle',
        reason: checkpoint.reason,
        ...(checkpoint.completedAt ? { completedAt: checkpoint.completedAt } : {}),
        summary: checkpoint.summary
          ?? 'The host completed context compaction without exposing a native summary. Reconstruct only what the current task needs from current code and durable evidence.',
      };
    }
  }
  let continuity: TaskContinuityLedger | undefined = input.continuity;
  if (!continuity && input.taskId) {
    try {
      const { TaskContinuityStore } = await import('../knowledge/task-continuity.js');
      const continuityStore = new TaskContinuityStore();
      await continuityStore.init(input.dataDir);
      continuity = continuityStore.forContext(input.project.id, input.taskId, {
        root: input.project.rootPath,
        conditions: input.conditions,
      });
    } catch {
      // Continuity is optional enrichment; current source context remains usable.
    }
  }
  const alwaysOn = await buildAlwaysOnBlock({
    dataDir: input.dataDir,
    projectId: input.project.id,
    reader: input.reader ?? { projectId: input.project.id },
    eligible: deliveryEligibleProjectObservations(input.observations, input.project.id),
    now,
  });
  const workset = await buildTaskWorkset({
    conditions: input.conditions,
    projectId: input.project.id,
    dataDir: input.dataDir,
    ...(task ? { task } : {}),
    ...(input.agent ? { agent: input.agent } : {}),
    lens: lens.id,
    startHere,
    ...(alwaysOn.profile.length > 0 || alwaysOn.state || alwaysOn.durable.length > 0
      ? { alwaysOn }
      : {}),
    ...(semanticOutline ? { semanticCode: semanticOutline } : {}),
    providerQuality,
    retrieval: {
      mode: semanticOutline ? 'hybrid' : 'lexical',
      codeProvider: providerQuality.selected,
      ...(externalCaution ? { fallbackReason: externalCaution } : {}),
      derivedViews: {
        graph: buildCodeGraphDerivedView({
          providerQuality,
          ...(latestSnapshot
            ? {
              snapshot: {
                id: latestSnapshot.id,
                sourceEpoch: latestSnapshot.sourceEpoch,
                incomplete: latestSnapshot.completeness.skippedOversizedFiles > 0
                  || (latestSnapshot.completeness.unreadableFiles ?? 0) > 0
                  || latestSnapshot.completeness.removalScanDeferred,
              },
            }
            : {}),
        }),
      },
    },
    currentFacts: worksetFactLines(currentFacts),
    ...(continuation ? { continuation } : {}),
    ...(continuity ? { continuity } : {}),
    codeState: codeStateLine(overview),
    ...(codeEvolution ? { codeEvolution } : {}),
    reliableMemory: sourceSets.reliableSources
      .slice(0, lens.sourceLimit)
      .map(source => ({
        id: source.observationId,
        title: source.title,
        type: source.type,
        status: source.status,
        ...(source.path ? { path: source.path } : {}),
        ...(source.symbol ? { symbol: source.symbol } : {}),
      })),
    cautionMemory: sourceSets.cautionSources
      .slice(0, lens.cautionLimit)
      .map(source => ({
        id: source.observationId,
        title: source.title,
        type: source.type,
        status: source.status,
        ...(source.path ? { path: source.path } : {}),
        ...(source.symbol ? { symbol: source.symbol } : {}),
      })),
    hiddenCautionMemoryCount: sourceSets.hiddenCautionCount,
    verificationHints: lensVerificationHints(lens),
    worktreeDirty: currentFacts.git.dirty,
    ...(latestSnapshot
      ? {
        snapshot: {
          id: latestSnapshot.id,
          sourceEpoch: latestSnapshot.sourceEpoch,
          worktreeState: latestSnapshot.worktreeState,
          incomplete: latestSnapshot.completeness.skippedOversizedFiles > 0
            || (latestSnapshot.completeness.unreadableFiles ?? 0) > 0
            || latestSnapshot.completeness.removalScanDeferred,
        },
      }
      : {}),
    freshness: {
      suspect: overview.freshness.suspect,
      stale: overview.freshness.stale,
    },
    runtimeCautions,
    ...(input.reader ? { reader: input.reader } : {}),
    ...(input.deliveryTarget ? { deliveryTarget: input.deliveryTarget } : {}),
  });

  return {
    project: input.project,
    ...(task ? { task } : {}),
    lens,
    currentFacts,
    overview,
    explain,
    refresh,
    providerQuality,
    ...(continuationRequested && workset.continuation ? { continuation: workset.continuation } : {}),
    ...(workset.continuity ? { continuity: workset.continuity } : {}),
    workset,
  };
}

function formatLanguages(overview: ProjectContextOverview): string {
  return overview.code.languages.length > 0
    ? overview.code.languages.map(item => `${item.language} ${item.files}`).join(', ')
    : 'none indexed yet';
}

function compactContinuationText(text: string, budget: number): string {
  return truncateToTokenBudget(
    sanitizeCredentials(text).replace(/\s+/g, ' ').trim(),
    budget,
  );
}

function codeStateLine(overview: ProjectContextOverview): string {
  const snapshot = overview.code.latestSnapshot;
  if (!snapshot) return '- Code state: no completed snapshot yet';
  const revision = snapshot.baseRevision ? snapshot.baseRevision.slice(0, 12) : 'Git unavailable';
  const scanState = snapshot.completeness.skippedOversizedFiles > 0
    || (snapshot.completeness.unreadableFiles ?? 0) > 0
    || snapshot.completeness.removalScanDeferred
    ? 'incomplete scan'
    : 'complete scan';
  return '- Code state: ' + revision
    + ', ' + snapshot.worktreeState + ' worktree'
    + ', ' + snapshot.changedPathCount + ' changed path(s)'
    + ', epoch ' + snapshot.sourceEpoch
    + ', ' + scanState;
}

function dedupeSourcesByObservation(
  sources: ProjectContextExplain['sources'],
): ProjectContextExplain['sources'] {
  const byObservation = new Map<number, ProjectContextExplain['sources'][number]>();
  for (const source of sources) {
    const existing = byObservation.get(source.observationId);
    if (!existing || (!existing.symbol && source.symbol)) {
      byObservation.set(source.observationId, source);
    }
  }
  return [...byObservation.values()];
}

function existingLensCandidates(rootPath: string, lens: TaskLens): string[] {
  const out: string[] = [];
  for (const candidate of lensPathCandidates(lens)) {
    const absolute = path.join(rootPath, candidate);
    try {
      if (!existsSync(absolute)) continue;
      const stat = statSync(absolute);
      if (stat.isFile()) out.push(candidate);
      if (stat.isDirectory()) out.push(candidate.replace(/\\/g, '/'));
    } catch {
      // Best-effort hints only; unreadable files should not break context.
    }
  }
  return out;
}

function rankedStartHere(context: AutoProjectContext, limit = 8): string[] {
  return context.workset.startHere.slice(0, limit);
}

function lensLine(context: AutoProjectContext): string {
  return `Task lens: ${context.lens.id} - ${context.lens.description}`;
}

function lensSourceSets(context: Pick<AutoProjectContext, 'task' | 'lens' | 'explain'>): {
  reliableSources: ProjectContextExplain['sources'];
  cautionSources: ProjectContextExplain['sources'];
  hiddenReliableCount: number;
  hiddenCautionCount: number;
} {
  const allReliableSources = rankLensSources(
    dedupeSourcesByObservation(context.explain.sources.filter(source => source.status === 'current')),
    context.lens,
    context.task,
  );
  const reliableSources = context.lens.hideUnrelatedReliableDetails
    ? allReliableSources.filter(source => shouldShowLensSource(source, context.lens, context.task))
    : allReliableSources;
  const allCautionSources = rankLensSources(
    dedupeSourcesByObservation(context.explain.sources.filter(source => source.status !== 'current')),
    context.lens,
    context.task,
  );
  const cautionSources = context.lens.hideUnrelatedCautionDetails
    ? allCautionSources.filter(source => shouldShowLensSource(source, context.lens, context.task))
    : allCautionSources;

  return {
    reliableSources,
    cautionSources,
    hiddenReliableCount: allReliableSources.length - reliableSources.length,
    hiddenCautionCount: allCautionSources.length - cautionSources.length,
  };
}

export function buildAutoProjectBrief(context: AutoProjectContext): AutoProjectBrief {
  const { reliableSources, cautionSources, hiddenReliableCount, hiddenCautionCount } = lensSourceSets(context);
  return {
    lens: context.lens.id,
    lensDescription: context.lens.description,
    startHere: context.workset.startHere,
    reliableMemoryIds: reliableSources
      .slice(0, context.lens.sourceLimit)
      .map(source => source.observationId),
    visibleCautionIds: cautionSources
      .slice(0, context.lens.cautionLimit)
      .map(source => source.observationId),
    hiddenReliableCount,
    hiddenCautionCount,
    suggestedVerification: context.workset.verification,
  };
}

function formatCurrentFactsLines(facts: CurrentProjectFacts): string[] {
  const lines = ['Current project facts'];
  if (facts.packageVersion) lines.push(`- Package version: ${facts.packageVersion}`);
  if (facts.latestChangelog) {
    lines.push(`- Latest changelog: ${facts.latestChangelog.version}${facts.latestChangelog.date ? ` (${facts.latestChangelog.date})` : ''}`);
  }

  lines.push('- ' + formatGitFact(facts.git));
  if (facts.git.latestCommit) lines.push(`- Latest commit: ${facts.git.latestCommit}`);
  lines.push('- Current facts above outrank progress/dev-log files when they conflict.');

  if (facts.staleNotes.length > 0) {
    lines.push('', 'Historical/stale project notes');
    for (const note of facts.staleNotes.slice(0, 3)) {
      const details = [
        note.lastUpdated ? `last updated ${note.lastUpdated}` : undefined,
        note.branchHint ? `branch hint ${note.branchHint}` : undefined,
        note.reason,
      ].filter(Boolean).join('; ');
      lines.push(`- ${note.path}${details ? ` (${details})` : ''}; treat as historical unless the task specifically asks for it.`);
    }
  }

  return lines;
}

function worksetFactLines(facts: CurrentProjectFacts): string[] {
  const lines: string[] = [];
  if (facts.packageVersion) lines.push('Package version: ' + facts.packageVersion);
  if (facts.latestChangelog) {
    lines.push('Latest changelog: ' + facts.latestChangelog.version
      + (facts.latestChangelog.date ? ' (' + facts.latestChangelog.date + ')' : ''));
  }
  lines.push(formatGitFact(facts.git));
  for (const note of facts.staleNotes.slice(0, 1)) {
    lines.push(
      'Historical note: ' + note.path
      + (note.branchHint ? ' (branch hint ' + note.branchHint + '; ' + note.reason + ')' : ' (' + note.reason + ')'),
    );
  }
  return lines;
}

export function formatAutoProjectContextSummary(context: AutoProjectContext): string {
  const reliableSources = rankLensSources(
    dedupeSourcesByObservation(context.explain.sources.filter(source => source.status === 'current')),
    context.lens,
    context.task,
  );
  const startHere = rankedStartHere(context);
  const lines = [
    `Memorix Autopilot Brief for ${context.project.name}`,
    context.task ? `Task: ${context.task}` : '',
    lensLine(context),
    '',
    ...formatCurrentFactsLines(context.currentFacts),
    '',
  ].filter(Boolean);

  if (context.workset.alwaysOn
    && (context.workset.alwaysOn.profile.length > 0 || context.workset.alwaysOn.state || context.workset.alwaysOn.durable.length > 0)) {
    lines.push('You and this workspace');
    for (const profile of context.workset.alwaysOn.profile.slice(0, 2)) lines.push(`- ${profile}`);
    if (context.workset.alwaysOn.state) lines.push(`- Recently: ${context.workset.alwaysOn.state}`);
    for (const durable of context.workset.alwaysOn.durable.slice(0, 2)) lines.push(`- ${durable}`);
    lines.push('');
  }

  lines.push(...[
    `- Code memory: ${context.overview.code.files} files / ${context.overview.code.symbols} symbols / ${context.overview.code.refs} memory links`,
    `- Code provider: ${context.providerQuality.selected} (${context.providerQuality.selectedQuality})`,
    `- Languages: ${formatLanguages(context.overview)}`,
    `- Memories: ${context.overview.memory.active} active / ${context.overview.memory.total} total`,
    `- Freshness: ${context.overview.freshness.current} current, ${context.overview.freshness.suspect} suspect, ${context.overview.freshness.stale} stale`,
    `- Refresh: ${context.refresh.message}`,
    '',
    'Start here',
  ].filter(Boolean));

  if (startHere.length > 0) {
    startHere.forEach((path, index) => lines.push(`${index + 1}. ${path}`));
  } else {
    lines.push('- no code-bound reads yet; inspect the task-relevant files directly');
  }

  lines.push(
    '',
    'Reliable memory',
    reliableSources.length > 0
      ? `- ${reliableSources.length} current code-bound memory link(s)`
      : '- none yet',
  );

  if (context.workset.durableMemory.length > 0) {
    lines.push('', 'Durable memory');
    for (const memory of context.workset.durableMemory.slice(0, 3)) {
      lines.push(
        '- ' + memory.kind + ' (' + memory.scope + ', ' + memory.state + '): '
          + compactContinuationText(memory.summary, 28),
      );
    }
  }

  const continuation = context.workset.continuation;
  if (continuation?.previousSession || continuation?.memories.length || continuation?.compactCheckpoint) {
    lines.push('', 'Resume from prior work');
    if (continuation.previousSession) {
      const session = continuation.previousSession;
      const source = [session.agent, session.endedAt ? session.endedAt.slice(0, 10) : undefined]
        .filter(Boolean)
        .join(', ');
      lines.push(
        '- Previous session' + (source ? ` (${source})` : '') + ': '
          + compactContinuationText(session.summary, 44),
      );
    }
    for (const memory of continuation.memories.slice(0, 3)) {
      const detail = memory.detail ? ': ' + compactContinuationText(memory.detail, 20) : '';
      lines.push(
        '- #' + memory.id + ' ' + memory.type + ': '
          + compactContinuationText(memory.title, 18)
          + detail,
      );
    }
    if (continuation.compactCheckpoint) {
      const checkpoint = continuation.compactCheckpoint;
      lines.push(
        '- Recent host compact checkpoint ('
          + [checkpoint.agent, checkpoint.captureKind, checkpoint.reason].join(', ')
          + '): ' + compactContinuationText(checkpoint.summary, 36),
      );
    }
  }

  return lines.join('\n');
}

export function formatAutoProjectContextPrompt(context: AutoProjectContext): string {
  return context.workset.prompt;
}

export function formatLegacyAutoProjectContextPrompt(context: AutoProjectContext): string {
  const lines = [
    `Memorix Autopilot Brief for ${context.project.name}`,
    context.task ? `Task: ${context.task}` : '',
    lensLine(context),
    '',
    ...formatCurrentFactsLines(context.currentFacts),
    '',
    'Project state',
    codeStateLine(context.overview),
    `- Code memory: ${context.overview.code.files} files, ${context.overview.code.symbols} symbols, ${context.overview.code.refs} memory links`,
    `- Languages: ${formatLanguages(context.overview)}`,
    `- Memories: ${context.overview.memory.active} active / ${context.overview.memory.total} total`,
    `- Refresh: ${context.refresh.message}`,
    '',
    'Start here',
  ].filter(Boolean);

  const startHere = rankedStartHere(context);
  if (startHere.length === 0) {
    lines.push('- no code-bound reads yet; inspect the task-relevant code directly');
  } else {
    startHere.forEach((path, index) => lines.push(`${index + 1}. ${path}`));
  }

  const { reliableSources, cautionSources, hiddenReliableCount, hiddenCautionCount } = lensSourceSets(context);

  lines.push('', 'Reliable memory');
  if (reliableSources.length === 0) {
    lines.push('- none yet');
  } else {
    for (const source of reliableSources.slice(0, context.lens.sourceLimit)) {
      const location = source.path ? `${source.path}${source.symbol ? `#${source.symbol}` : ''}` : 'missing code location';
      lines.push(`- #${source.observationId} ${source.type}: ${source.title} (${location})`);
    }
  }
  if (hiddenReliableCount > 0) {
    lines.push(`- ${hiddenReliableCount} current memory link(s) hidden because they did not match this ${context.lens.id} task.`);
  }

  lines.push('', 'Verify before trusting');
  if (cautionSources.length === 0 && context.overview.freshness.suspect === 0 && context.overview.freshness.stale === 0) {
    lines.push('- no stale or suspect memory links detected');
  } else {
    lines.push(`- ${context.overview.freshness.suspect} suspect and ${context.overview.freshness.stale} stale memory link(s); verify current code before relying on them.`);
    if (hiddenCautionCount > 0) {
      lines.push('- Only task-relevant warning details are shown.');
    }
    for (const source of cautionSources.slice(0, context.lens.cautionLimit)) {
      const location = source.path ? `${source.path}${source.symbol ? `#${source.symbol}` : ''}` : 'missing code location';
      lines.push(`- #${source.observationId} ${source.status}: ${source.title} (${location})`);
    }
  }

  lines.push(
    '',
    'Suggested verification',
    ...lensVerificationHints(context.lens).map(hint => `- ${hint}`),
    '',
    'How to use this',
    '- Treat current code-bound memory as a map, not proof.',
    '- Store durable fixes, decisions, and gotchas after the work changes the project.',
  );
  return lines.join('\n');
}
