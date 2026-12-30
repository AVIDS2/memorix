/**
 * Memorix Server Runtime — Project lifecycle, storage hydration, and shared state.
 *
 * Extracted from the monolithic src/server.ts so both legacy MCP v1 servers and
 * native MCP v2 handlers share one canonical runtime without an in-process v1↔v2
 * client/server loopback bridge.
 */

import { KnowledgeGraphManager } from '../memory/graph.js';
import { initObservations, prepareSearchIndex, migrateProjectIds } from '../memory/observations.js';
import { initObservationStore, getObservationStore } from '../store/obs-store.js';
import { initMiniSkillStore } from '../store/mini-skill-store.js';
import { initSessionStore } from '../store/session-store.js';
import { detectProject } from '../project/detector.js';
import { isHomeDirectory, writeLastProjectRoot } from '../project/launch-root.js';
import { registerAlias, initAliasRegistry, autoMergeByBaseName, canMigrateAliases } from '../project/aliases.js';
import { getProjectDataDir } from '../store/persistence.js';
import { WorkspaceSyncEngine } from '../workspace/engine.js';
import { initLLM } from '../llm/provider.js';
import { createRuntimeContext, type RuntimeContext } from '../core/runtime-context.js';
import { DerivedViewLifecycle } from '../core/derived-view.js';
import { createFtsDerivedView } from '../search/fts-view.js';
import { createOramaDerivedView } from '../search/orama-view.js';
import { createCodeGraphDerivedView } from '../codegraph/derived-view.js';
import { createSemanticDerivedView } from '../search/semantic-view.js';
import { getActiveSemanticIndexProfile } from '../store/orama-store.js';
import { getResolvedConfig } from '../config/resolved-config.js';
import type { ObservationReader, ProjectInfo } from '../types.js';
import {
  resolveToolProfile,
  isToolInProfile,
  describeProfile,
} from './tool-profile.js';
import {
  createProjectBindingController,
  type MemorixRequestContext,
  type ProjectBindingSource,
} from './request-context.js';
import type {
  AutopilotRetrievalBoundary,
  CreateMemorixServerOptions,
  ServerContext,
  SharedTeamStore,
} from './server-context.js';

const AUTOPILOT_RETRIEVAL_BOUNDARY_TTL_MS = 2 * 60 * 1000;

type MaintenanceWorker = { readonly busy?: boolean; stop(options?: { pauseGraph?: boolean }): void };
// Shared stdio acquires/releases only inside the business queue. Workers use
// immutable project arguments and can outlive their first transport.
const sharedWorkers = new Map<string, { worker: MaintenanceWorker; refs: number }>();
export function hasActiveMaintenance(): boolean {
  return [...sharedWorkers.values()].some(({ worker }) => worker.busy);
}

export interface MemorixRuntime {
  readonly context: ServerContext;
  readonly projectId: string;
  readonly graphManager: KnowledgeGraphManager;
  deferredInit(): Promise<void>;
  activateProjectRuntime(): Promise<void>;
  switchProject(newCwd: string, source?: ProjectBindingSource): Promise<boolean>;
  getProjectDataDir(): string;
  isExplicitlyBound(): boolean;
  getRequestContext(): MemorixRequestContext;
  handleTransportClose(): void;
}

/**
 * Run legacy alias auto-merge and canonical projectId observation migration once
 * per runtime hydration. Deduplicates the two previously copy-pasted blocks.
 */
async function runAliasMigrations(projectDir: string, ensureObservationsInit: boolean): Promise<void> {
  try {
    const { getAllObservations } = await import('../memory/observations.js');
    if (ensureObservationsInit) {
      await initObservations(projectDir);
    }
    const store = getObservationStore();
    const observedIds = store.listProjectIds
      ? await store.listProjectIds()
      : [...new Set(getAllObservations().map(o => o.projectId))];
    const merged = await autoMergeByBaseName(observedIds);
    if (merged > 0) {
      console.error(`[memorix] Auto-merged ${merged} alias group(s) by base name`);
    }
  } catch { /* auto-merge is optional */ }

  try {
    const { getAllAliasGroups } = await import('../project/aliases.js');
    const groups = await getAllAliasGroups();
    let totalMigrated = 0;
    for (const group of groups) {
      if (group.aliases.length > 1 && canMigrateAliases(group)) {
        const migrated = await migrateProjectIds(group.aliases, group.canonical);
        if (migrated > 0) {
          console.error(`[memorix] Migrated ${migrated} observations → ${group.canonical}`);
          totalMigrated += migrated;
        }
      }
    }
    if (totalMigrated > 0) {
      console.error(
        `[memorix] Total migrated: ${totalMigrated} observations across ${groups.filter(g => g.aliases.length > 1 && canMigrateAliases(g)).length} project(s)`,
      );
    }
  } catch { /* migration is optional */ }
}

export async function createMemorixRuntime(
  cwd?: string,
  sharedTeam?: SharedTeamStore,
  options: CreateMemorixServerOptions = {},
): Promise<MemorixRuntime> {
  const allowUntrackedFallback = options.allowUntrackedFallback ?? true;
  const deferProjectInitUntilBound = options.deferProjectInitUntilBound ?? false;
  const deferProjectRuntimeInit = options.deferProjectRuntimeInit ?? false;
  const dashboardMode = options.dashboardMode ?? (sharedTeam ? 'control-plane' : 'standalone');
  const interactiveHttp = dashboardMode === 'control-plane' &&
    (options.bindingTransport === 'legacy-http' || options.bindingTransport === 'stateless-http');
  const configuredDashboardPort = options.dashboardPort ?? (dashboardMode === 'control-plane' ? 3211 : 3210);
  const toolProfile = resolveToolProfile({
    explicit: options.toolProfile,
    envValue: process.env.MEMORIX_MODE,
    fallback: sharedTeam ? 'team' : 'lite',
  });
  const teamFeaturesEnabled = isToolInProfile('team_manage', toolProfile);
  const projectBinding = options.projectBinding ?? createProjectBindingController(cwd ?? process.cwd());

  const detectedProjectRaw = detectProject(cwd);
  const detectedProject = detectedProjectRaw && !isHomeDirectory(detectedProjectRaw.rootPath)
    ? detectedProjectRaw
    : null;

  let rawProject: ProjectInfo;
  let projectResolved = true;
  let projectResolutionError: string | null = null;
  let currentAgentId: string | undefined;
  let teamStore!: import('../team/team-store.js').TeamStore;
  let initTeamStoreForProject: ((dataDir: string) => Promise<import('../team/team-store.js').TeamStore>) | undefined;

  if (detectedProject) {
    rawProject = detectedProject;
  } else {
    const basePath = cwd ?? process.cwd();
    const name = (await import('node:path')).basename(basePath) || 'unknown';
    projectResolved = false;
    projectResolutionError =
      `No git project could be resolved from "${basePath}". ` +
      'This client did not provide a usable workspace root, so project-scoped tools are disabled until a git-backed project is detected.';
    rawProject = allowUntrackedFallback
      ? { id: `untracked/${name}`, name, rootPath: basePath }
      : { id: '__unresolved__', name, rootPath: basePath };
    if (!allowUntrackedFallback && !deferProjectInitUntilBound) {
      console.error(`[memorix] WARNING: ${projectResolutionError}`);
    } else if (allowUntrackedFallback) {
      console.error(`[memorix] WARNING: No .git found in "${basePath}" - project isolation degraded`);
      console.error(`[memorix] Run "git init" in your project for proper isolation.`);
    }
  }

  // Migrate legacy per-project subdirectories into flat base directory (one-time, silent)
  try {
    const { migrateSubdirsToFlat } = await import('../store/persistence.js');
    const migrated = await migrateSubdirsToFlat();
    if (migrated) {
      console.error(`[memorix] Migrated per-project subdirectories into flat storage`);
    }
  } catch { /* migration is optional */ }

  let projectDir = await getProjectDataDir(rawProject.id);

  // Register aliases only for git-backed projects. Unresolved sessions should not
  // silently create canonical IDs or pollute alias mappings.
  let project = rawProject;
  if (projectResolved) {
    initAliasRegistry(projectDir);
    const canonicalId = await registerAlias(rawProject);
    project = { ...rawProject, id: canonicalId };
    if (canonicalId !== rawProject.id) {
      console.error(`[memorix] Alias resolved: ${rawProject.id} -> ${canonicalId}`);
    }
    projectBinding.recordResolvedProject(project.id, project.rootPath);
    writeLastProjectRoot(project.rootPath);
  }

  let runtimeContext: RuntimeContext;
  const refreshRuntimeContext = (): void => {
    runtimeContext = createRuntimeContext({
      projectId: project.id,
      projectRoot: project.rootPath,
      dataDir: projectDir,
      config: getResolvedConfig({ projectRoot: project.rootPath }),
    });
  };

  const buildDerivedViews = (targetDir: string): DerivedViewLifecycle => {
    const lifecycle = new DerivedViewLifecycle()
      .register('fts', createFtsDerivedView(targetDir))
      .register('orama', createOramaDerivedView())
      .register('codegraph', createCodeGraphDerivedView(targetDir));
    const semanticProfile = getActiveSemanticIndexProfile();
    if (semanticProfile) {
      lifecycle.register('semantic', createSemanticDerivedView(targetDir, semanticProfile));
    }
    return lifecycle;
  };
  let derivedViews = buildDerivedViews(projectDir);

  const registerMaintenanceTarget = async (): Promise<void> => {
    if (!projectResolved) return;
    try {
      const { MaintenanceTargetStore } = await import('../runtime/maintenance-targets.js');
      new MaintenanceTargetStore(projectDir).register({
        projectId: project.id,
        projectRoot: project.rootPath,
        dataDir: projectDir,
      });
    } catch {
      // Maintenance target registration is optional until an isolated worker needs it.
    }
  };
  await registerMaintenanceTarget();

  // Initialize project root for YAML config resolution and load project .env
  try {
    const { initProjectRoot } = await import('../config/yaml-loader.js');
    initProjectRoot(project.rootPath);
    const { loadDotenv } = await import('../config/dotenv-loader.js');
    loadDotenv(project.rootPath);
  } catch { /* config init is best-effort */ }
  refreshRuntimeContext();

  // Initialize lightweight SQLite stores
  await initObservationStore(projectDir);
  await initMiniSkillStore(projectDir);
  await initSessionStore(projectDir);
  {
    const store = getObservationStore();
    console.error(`[memorix] ObservationStore backend: ${store.getBackendName()}, generation: ${store.getGeneration()}`);
  }
  let graphManager = new KnowledgeGraphManager(projectDir, project.id);
  if (!deferProjectRuntimeInit) {
    await graphManager.init();
    await initObservations(projectDir);
  }

  // Initialize TeamStore eagerly before any tool module is registered so
  // team-enabled visibility checks and coordination tools never observe an
  // uninitialized reference regardless of registration order.
  if (teamFeaturesEnabled) {
    const { initTeamStore } = await import('../team/team-store.js');
    initTeamStoreForProject = initTeamStore;
    teamStore = sharedTeam?.teamStore ?? await initTeamStore(projectDir);

    if (!teamStore.getEventBus()) {
      const { TeamEventBus } = await import('../team/event-bus.js');
      teamStore.setEventBus(new TeamEventBus());
    }
  }

  const lightweightUnresolvedSession = !projectResolved && deferProjectInitUntilBound;
  let projectRuntimeInitPromise: Promise<void> | null = null;
  let runtimeHydratedForDir: string | null = null;

  const initializeProjectRuntime = async (logPrefix: 'startup' | 'switch'): Promise<void> => {
    await initObservationStore(projectDir);
    await initMiniSkillStore(projectDir);
    await initSessionStore(projectDir);
    graphManager = new KnowledgeGraphManager(projectDir, project.id);
    await graphManager.init();
    await initObservations(projectDir);

    // Keep coverage for jobs already in the durable queue. Merely binding
    // an HTTP project must not schedule recovery across the shared store.
    const indexed = await prepareSearchIndex(interactiveHttp ? { enqueueMissingVectors: false } : undefined);
    if (indexed > 0) {
      console.error(`[memorix] Prepared search index for ${indexed} observations in project: ${project.id}`);
    }

    const llmConfig = initLLM();
    if (llmConfig) {
      console.error(`[memorix] LLM enhanced mode: ${llmConfig.provider}/${llmConfig.model}`);
    } else {
      console.error(`[memorix] LLM mode: off (optional [memory.llm] in ~/.memorix/config.toml)`);
    }

    if (logPrefix === 'startup') {
      console.error(`[memorix] Tool profile: ${describeProfile(toolProfile)}`);
      console.error(`[memorix] Project: ${project.id} (${project.name})`);
      console.error(`[memorix] Data dir: ${projectDir}`);
    } else {
      console.error(`[memorix] Project switched to: ${project.id} (${project.name})`);
      console.error(`[memorix] Data dir: ${projectDir}`);
    }
  };

  if (!lightweightUnresolvedSession && !deferProjectRuntimeInit) {
    await runAliasMigrations(projectDir, false);
    await initializeProjectRuntime('startup');
    runtimeHydratedForDir = projectDir;
  }

  const ensureProjectRuntimeInitialized = async (): Promise<void> => {
    if (!projectResolved) return;
    if (runtimeHydratedForDir === projectDir) {
      if (projectRuntimeInitPromise) await projectRuntimeInitPromise;
      return;
    }
    if (!projectRuntimeInitPromise) {
      const targetDir = projectDir;
      projectRuntimeInitPromise = (async () => {
        await runAliasMigrations(projectDir, true);
        await initializeProjectRuntime(runtimeHydratedForDir ? 'switch' : 'startup');
        runtimeHydratedForDir = targetDir;
      })().catch((err) => {
        projectRuntimeInitPromise = null;
        throw err;
      });
    }
    await projectRuntimeInitPromise;
  };

  /**
   * Restore process-wide stores/config before a pooled modern runtime handles
   * a tool call. The durable database is shared, but project-root config and
   * the in-memory observation facade are process-global legacy state.
   */
  const activateProjectRuntime = async (): Promise<void> => {
    if (!projectResolved) return;

    await initObservationStore(projectDir);
    await initMiniSkillStore(projectDir);
    await initSessionStore(projectDir);
    await initObservations(projectDir, { skipCorpusLoad: true });

    try {
      const { initProjectRoot } = await import('../config/yaml-loader.js');
      const { resetDotenv, loadDotenv } = await import('../config/dotenv-loader.js');
      initProjectRoot(project.rootPath);
      resetDotenv();
      loadDotenv(project.rootPath);
    } catch {
      // Config activation is best-effort; durable project scoping remains explicit.
    }
    refreshRuntimeContext();
    initLLM({ projectRoot: project.rootPath });
  };

  // Flat storage can contain several distinct project IDs and roots.
  const workerKey = () => JSON.stringify([projectDir, project.id, project.rootPath]);
  let maintenanceWorker: MaintenanceWorker | null = null;
  let maintenanceGeneration = 0;
  let transportClosed = false;
  const stopMaintenance = () => {
    maintenanceGeneration++;
    if (!maintenanceWorker) return;
    const shared = options.sharedStdio && sharedWorkers.get(workerKey());
    if (!shared || --shared.refs === 0) {
      if (shared) sharedWorkers.delete(workerKey());
      maintenanceWorker.stop({ pauseGraph: true });
    }
    maintenanceWorker = null;
  };
  const startProjectMaintenanceWorker = async (autoCleanup = false): Promise<void> => {
    if (transportClosed) return;
    if (options.sharedStdio) {
      if (maintenanceWorker) return;
      const existing = sharedWorkers.get(workerKey());
      if (existing) {
        existing.refs++;
        maintenanceWorker = existing.worker;
        return;
      }
    }
    stopMaintenance();
    const generation = maintenanceGeneration;
    const [{ MaintenanceJobStore, MaintenanceJobWorker }, maintenance, observations, lifecycle] = await Promise.all([
      import('../runtime/maintenance-jobs.js'),
      import('../runtime/project-maintenance.js'),
      import('../memory/observations.js'),
      import('../runtime/lifecycle.js'),
    ]);
    if (generation !== maintenanceGeneration) return;
    const queue = new MaintenanceJobStore(projectDir);
    const vectorStatus = observations.getVectorStatus(project.id);
    if (!interactiveHttp && vectorStatus.missing > 0) {
      queue.enqueue({
        projectId: project.id,
        kind: 'vector-backfill',
        dedupeKey: 'vector-backfill',
        payload: { limit: 12 },
      });
    }
    if (autoCleanup) {
      queue.enqueue({
        projectId: project.id,
        kind: 'retention-archive',
        dedupeKey: 'startup-retention',
      });
      queue.enqueue({
        projectId: project.id,
        kind: 'consolidation',
        dedupeKey: 'startup-consolidation',
      });
      lifecycle.enqueueLongTermMaintenance({
        dataDir: projectDir,
        projectId: project.id,
        source: 'startup',
        queue,
      });
      lifecycle.enqueueSleepReflection({
        dataDir: projectDir,
        projectId: project.id,
        source: 'startup',
        periodic: true,
        runAfter: Date.now() + 60_000,
        queue,
      });
    }

    try {
      const { CodeGraphStore } = await import('../codegraph/store.js');
      const codeStore = new CodeGraphStore();
      await codeStore.init(projectDir);
      if (generation !== maintenanceGeneration) return;
      const status = codeStore.status(project.id);
      const indexedAt = status.indexedAt ? Date.parse(status.indexedAt) : Number.NaN;
      const needsRefresh = status.files === 0
        || !Number.isFinite(indexedAt)
        || Date.now() - indexedAt > 10 * 60_000;
      if (needsRefresh && runtimeContext.config.codegraph.autoRefresh !== 'never') {
        lifecycle.enqueueCodegraphRefresh({
          dataDir: projectDir,
          projectId: project.id,
          source: 'startup',
          maxFiles: 5_000,
          queue,
        });
      }
    } catch {
      // Code Memory is optional; a failed metadata probe must not affect MCP.
    }

    if (generation !== maintenanceGeneration) return;
    const worker = options.dashboardMode === 'control-plane'
      ? new MaintenanceJobWorker(
        queue,
        maintenance.createProjectMaintenanceHandler(project.id, projectDir, project.rootPath),
        { projectId: project.id, kinds: ['vector-backfill'], pollIntervalMs: 2_000 },
      )
      : new MaintenanceJobWorker(
        queue,
        maintenance.createProjectMaintenanceDispatcher(project.id, projectDir, project.rootPath),
        { projectId: project.id, pollIntervalMs: 2_000 },
      );
    worker.start();
    if (options.sharedStdio) sharedWorkers.set(workerKey(), { worker, refs: 1 });
    maintenanceWorker = worker;
  };

  const requireResolvedProject = (action: string) => {
    if (projectResolved) return null;
    return {
      content: [{
        type: 'text' as const,
        text:
          `Cannot ${action} yet.\n` +
          `${projectResolutionError ?? 'No git-backed project is currently bound to this session.'}\n\n` +
          'To bind this session to a project, call memorix_session_start with the projectRoot parameter:\n' +
          '  memorix_session_start({ projectRoot: "/path/to/your/project" })\n\n' +
          'The path should point to a directory containing a .git folder.',
      }],
      isError: true as const,
    };
  };

  const getRequestContext = () => projectBinding.requestContext(currentAgentId);
  const getObservationReader = (scope: 'project' | 'global' = 'project'): ObservationReader => {
    const requestContext = getRequestContext();
    let isTeamMember = false;
    if (teamFeaturesEnabled && requestContext.actorId) {
      try {
        const agent = teamStore.getAgent(requestContext.actorId);
        isTeamMember = agent?.project_id === project.id && agent.status === 'active';
      } catch {
        // A missing coordination store must never grant team visibility.
      }
    }
    return {
      ...(scope === 'project' ? { projectId: requestContext.projectId ?? project.id } : {}),
      ...(requestContext.actorId ? { agentId: requestContext.actorId } : {}),
      isTeamMember,
    };
  };

  let autopilotRetrievalBoundary: AutopilotRetrievalBoundary | null = null;
  const getActiveAutopilotRetrievalBoundary = (): AutopilotRetrievalBoundary | null => {
    const boundary = autopilotRetrievalBoundary;
    if (!boundary) return null;
    if (boundary.projectId === project.id && Date.now() - boundary.issuedAt <= AUTOPILOT_RETRIEVAL_BOUNDARY_TTL_MS) {
      return boundary;
    }
    autopilotRetrievalBoundary = null;
    return null;
  };

  const requireExplicitAutopilotExpansion = (toolName: string, purpose?: string) => {
    if (!getActiveAutopilotRetrievalBoundary() || purpose?.trim()) return null;

    return {
      content: [{
        type: 'text' as const,
        text:
          'Memorix Autopilot retrieval boundary: the latest `memorix_project_context` already supplied the default bounded brief for this coding turn, so no additional memory was retrieved. ' +
          'Verify the current project first. To intentionally expand beyond that brief, call `' + toolName + '` again with `purpose` naming the specific missing fact or the user\'s explicit request.',
      }],
    };
  };

  const blockCoveredAutopilotEvidence = (_toolName: string, observationIds: number[], force?: boolean) => {
    const boundary = getActiveAutopilotRetrievalBoundary();
    if (!boundary || force || observationIds.length === 0 || !observationIds.every(id => boundary.coveredObservationIds.has(id))) {
      return null;
    }
    return {
      content: [{
        type: 'text' as const,
        text:
          'Memorix Autopilot retrieval boundary: every requested memory is already represented in the latest project brief, so no duplicate detail was retrieved. ' +
          'Inspect the current project or seek a new source. Retry with `force: true` only when the user explicitly asks to read the underlying record in full.',
      }],
    };
  };

  const blockReadOnlyAutopilotWrite = (overrideReadOnly?: boolean) => {
    const boundary = getActiveAutopilotRetrievalBoundary();
    if (!boundary?.readOnly || overrideReadOnly) return null;
    return {
      content: [{
        type: 'text' as const,
        text:
          'Memorix write boundary: the latest task is read-only or asks not to modify files, so no memory was stored. ' +
          'Persist a record only when the user explicitly asks to save it, then retry with `overrideReadOnly: true`.',
      }],
    };
  };

  const deferredInit = async () => {
    await ensureProjectRuntimeInitialized();

    // An MCP server cannot infer host approval or plugin hooks from checkout
    // files. Leave hook inspection to the host-specific agent doctor.

    // Git auto-hook: read from project-scoped RuntimeContext (not process cwd).
    try {
      const autoHook = runtimeContext.config.git.autoHook ?? false;
      if (autoHook && project.rootPath) {
        const { ensureHooksDir } = await import('../git/hooks-path.js');
        const resolved = ensureHooksDir(project.rootPath);
        if (resolved) {
          const { existsSync, readFileSync, writeFileSync, chmodSync } = await import('node:fs');
          const { hookPath } = resolved;
          const HOOK_MARKER = '# [memorix-git-hook]';
          const needsInstall = !existsSync(hookPath) || !readFileSync(hookPath, 'utf-8').includes(HOOK_MARKER);
          if (needsInstall) {
            const hookScript = `#!/bin/sh\n${HOOK_MARKER}\n# Memorix: Auto-ingest git commits as memories\nif command -v memorix >/dev/null 2>&1; then\n  memorix ingest commit --auto >/dev/null 2>&1 &\nfi\n`;
            if (existsSync(hookPath)) {
              const existing = readFileSync(hookPath, 'utf-8');
              writeFileSync(hookPath, existing.trimEnd() + '\n\n' + `${HOOK_MARKER}\nif command -v memorix >/dev/null 2>&1; then\n  memorix ingest commit --auto >/dev/null 2>&1 &\nfi\n`, 'utf-8');
            } else {
              writeFileSync(hookPath, hookScript, 'utf-8');
            }
            try { chmodSync(hookPath, 0o755); } catch { /* Windows */ }
            console.error('[memorix] Auto-installed git post-commit hook (git.autoHook: true)');
          }
        }
      }
    } catch { /* git auto-hook is best-effort */ }

    const behaviorConfig = {
      syncAdvisory: runtimeContext.config.memory.syncAdvisory ?? true,
      autoCleanup: runtimeContext.config.memory.autoCleanup ?? true,
    };

    if (!behaviorConfig.syncAdvisory) {
      console.error('[memorix] Sync advisory disabled via config.');
    } else try {
      const engine = new WorkspaceSyncEngine(project.rootPath);
      const scan = await engine.scan();

      const totalMCP = Object.values(scan.mcpConfigs).reduce((sum, arr) => sum + arr.length, 0);
      const totalSkills = scan.skills.length;
      const totalRules = scan.rulesCount;
      const totalWorkflows = scan.workflows.length;
      const hasSyncTargets = totalMCP > 0 || totalSkills > 0 || totalRules > 0 || totalWorkflows > 0;
      console.error(`[memorix] Sync advisory: ${hasSyncTargets ? 'available' : 'nothing to sync'}`);
    } catch { /* sync scan is optional */ }

    if (!behaviorConfig.autoCleanup) {
      console.error('[memorix] Auto-cleanup disabled via config.');
    }

    try {
      await startProjectMaintenanceWorker(behaviorConfig.autoCleanup);
    } catch {
      // Lexical memory remains available when optional maintenance cannot start.
    }
  };

  const switchProject = async (
    newCwd: string,
    source: ProjectBindingSource = 'mcp-roots',
  ): Promise<boolean> => {
    if (source === 'mcp-roots' && projectBinding.isExplicit()) return false;
    const { detectProjectWithDiagnostics } = await import('../project/detector.js');
    if (isHomeDirectory(newCwd)) {
      console.error(`[memorix] Refusing to bind $HOME as a project root: ${newCwd}`);
      return false;
    }
    const result = detectProjectWithDiagnostics(newCwd);
    if (!result.project || isHomeDirectory(result.project.rootPath)) {
      if (result.failure) {
        console.error(`[memorix] Project detection failed for "${newCwd}": [${result.failure.reason}] ${result.failure.detail}`);
      }
      return false;
    }
    const newDetected = result.project;

    const newProjectDir = await getProjectDataDir(newDetected.id);
    initAliasRegistry(newProjectDir);
    const newCanonicalId = await registerAlias(newDetected);

    if (newCanonicalId === project.id && projectResolved) {
      if (source === 'explicit-project-root') projectBinding.bindExplicit(newDetected.rootPath);
      else if (source === 'mcp-roots') projectBinding.bindFromRoots(newDetected.rootPath);
      else projectBinding.bindStartup(newDetected.rootPath);
      projectBinding.recordResolvedProject(project.id, project.rootPath);
      writeLastProjectRoot(project.rootPath);
      return false;
    }

    stopMaintenance();
    void derivedViews.closeAll({
      // Never reset the process-global Orama facade while other HTTP sessions may share it.
      skipNames: dashboardMode === 'control-plane' || options.sharedStdio ? new Set(['orama']) : undefined,
    });

    console.error(`[memorix] Switching project: ${project.id} → ${newCanonicalId}`);

    currentAgentId = undefined;
    autopilotRetrievalBoundary = null;

    const canonicalProjectDir = newCanonicalId !== newDetected.id
      ? await getProjectDataDir(newCanonicalId)
      : newProjectDir;

    projectResolved = true;
    projectResolutionError = null;
    project = { ...newDetected, id: newCanonicalId };
    projectDir = canonicalProjectDir;
    if (source === 'explicit-project-root') projectBinding.bindExplicit(project.rootPath);
    else if (source === 'mcp-roots') projectBinding.bindFromRoots(project.rootPath);
    else projectBinding.bindStartup(project.rootPath);
    projectBinding.recordResolvedProject(project.id, project.rootPath);
    await registerMaintenanceTarget();

    try {
      const { initProjectRoot } = await import('../config/yaml-loader.js');
      initProjectRoot(project.rootPath);
      const { resetDotenv, loadDotenv } = await import('../config/dotenv-loader.js');
      resetDotenv();
      loadDotenv(project.rootPath);
    } catch { /* best-effort */ }
    refreshRuntimeContext();
    derivedViews = buildDerivedViews(canonicalProjectDir);

    try {
      if (!initTeamStoreForProject) throw new Error('Team store init unavailable');
      if (sharedTeam?.teamStore) {
        teamStore = await initTeamStoreForProject(canonicalProjectDir);
        if (!teamStore.getEventBus()) {
          const { TeamEventBus } = await import('../team/event-bus.js');
          teamStore.setEventBus(new TeamEventBus());
        }
      } else {
        teamStore = await initTeamStoreForProject(canonicalProjectDir);
      }
    } catch { /* best-effort - coordination features degrade gracefully */ }

    writeLastProjectRoot(project.rootPath);
    runtimeHydratedForDir = null;
    projectRuntimeInitPromise = null;
    const hydration = ensureProjectRuntimeInitialized().catch((err) => {
      console.error(`[memorix] Background project runtime init failed: ${err instanceof Error ? err.message : err}`);
    });
    if (options.sharedStdio) await hydration;
    try {
      await startProjectMaintenanceWorker();
    } catch {
      // Switching projects must not fail because optional maintenance is unavailable.
    }
    return true;
  };

  const handleTransportClose = (): void => {
    transportClosed = true;
    stopMaintenance();
    void derivedViews.closeAll({
      skipNames: dashboardMode === 'control-plane' || options.sharedStdio ? new Set(['orama']) : undefined,
    });
    const agentId = currentAgentId;
    currentAgentId = undefined;
    if (!teamFeaturesEnabled || !agentId) return;

    try {
      teamStore.leaveAgent(agentId);
      teamStore.releaseAllLocks(agentId);
      teamStore.releaseTasksByAgent(agentId);
    } catch { /* best-effort cleanup on transport close */ }
  };

  const context: ServerContext = {
    get project() { return project; },
    get projectDir() { return projectDir; },
    get projectResolved() { return projectResolved; },
    get projectResolutionError() { return projectResolutionError; },
    get graphManager() { return graphManager; },
    get runtimeContext() { return runtimeContext; },
    get teamStore() { return teamStore; },
    teamFeaturesEnabled,
    toolProfile,
    dashboardMode,
    configuredDashboardPort,
    projectBinding,
    bindingTransport: options.bindingTransport,
    bindingHandle: options.bindingHandle,
    get currentAgentId() { return currentAgentId; },
    setCurrentAgentId(agentId: string | undefined) { currentAgentId = agentId; },
    getActiveAutopilotRetrievalBoundary,
    setAutopilotRetrievalBoundary(boundary: AutopilotRetrievalBoundary | null) {
      autopilotRetrievalBoundary = boundary;
    },
    requireResolvedProject,
    getRequestContext,
    getObservationReader,
    requireExplicitAutopilotExpansion,
    blockCoveredAutopilotEvidence,
    blockReadOnlyAutopilotWrite,
    ensureProjectRuntimeInitialized,
    switchProject,
    getDerivedViewsStatus: () => derivedViews.statusAll(),
  };

  return {
    context,
    get projectId() { return project.id; },
    get graphManager() { return graphManager; },
    deferredInit,
    activateProjectRuntime,
    switchProject,
    getProjectDataDir: () => projectDir,
    isExplicitlyBound: () => projectBinding.isExplicit(),
    getRequestContext,
    handleTransportClose,
  };
}
