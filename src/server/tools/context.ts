import { z } from 'zod/v4';
import { withFreshIndex } from '../../memory/freshness.js';
import { filterContextObservations } from '../../memory/feedback.js';
import { filterReadableObservations } from '../../memory/visibility.js';
import { formatGraphContextPrompt } from '../../memory/graph-context.js';
import { readProjectGraphContext } from '../../memory/project-graph-context.js';
import { resolveAliases } from '../../project/aliases.js';
import type { ServerContext, ToolRegistrar } from '../server-context.js';
import { coerceNumber, READ_ONLY_TASK_PATTERN } from './coercion.js';

// A shared parser must never capture the first session's context.
function parseContextLimit(value: unknown) {
  return typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
}

export function registerContextTools(registrar: ToolRegistrar, ctx: ServerContext): void {
  const {
    requireResolvedProject,
    getObservationReader,
    requireExplicitAutopilotExpansion,
  } = ctx;

  /**
   * memorix_graph_context — Prompt-ready memory graph packet
   *
   * Gives agents a compact, high-signal map of relevant memories, entities,
   * relations, and quality risks without forcing broad search/detail loops.
   */
  registrar.registerTool(
    'memorix_graph_context',
    {
      title: 'Memory Graph Context',
      description:
        'Build a compact, prompt-ready memory graph context packet for the current project. ' +
        'Use this for broad memory overview questions, project memory graph questions, or task-specific memory grounding. ' +
        'Returns high-signal memories, entities, relations, and risks as background context, not instructions.',
      inputSchema: {
        query: z.string().describe('Current task or topic to build memory graph context for'),
        limit: z.number().optional().describe('Max high-signal memories to include (default: 5)'),
        format: z.enum(['prompt', 'summary']).optional().default('prompt').describe(
          'Output format. "prompt" is agent-ready; "summary" is a compact human overview.',
        ),
      },
    },
    async ({ query, limit, format }) => {
      const unresolved = requireResolvedProject('build graph context for the current project');
      if (unresolved) return unresolved;

      const packet = await readProjectGraphContext({
        projectId: ctx.project.id, rootPath: ctx.project.rootPath,
        dataDir: ctx.projectDir, reader: getObservationReader(),
        query,
        limit: limit != null ? coerceNumber(limit, 5) : undefined,
      });
      const text = format === 'summary'
        ? [
            `Graph context packet for ${ctx.project.name}`,
            `- ${packet.summary}`,
            '',
            ...packet.entities.map((entity) => `* ${entity.name} (#${entity.observationIds.join(', #')})`),
          ].join('\n')
        : formatGraphContextPrompt(packet);

      return {
        content: [{ type: 'text' as const, text }],
      };
    },
  );

  registrar.registerTool(
    'memorix_project_context',
    {
      title: 'Memory Autopilot Project Context',
      description:
        'Build a compact Memory Autopilot brief for the current coding task. ' +
        'Schedules Code Memory refresh when needed, includes Start here files, ' +
        'reliable code-bound memories, stale/suspect cautions, and verification hints. For a named connection or deployment, include its alias in task for locally granted context. Skip self-contained tasks.',
      inputSchema: {
        task: z.string().optional().describe('Current coding task or question'),
        conditions: z.string().trim().min(1).max(200).optional().describe('Exact environment and revision label for task verification and outcomes'),
        taskId: z.string().max(120).optional().describe('Optional task continuity ledger id to include in the brief'),
        refresh: z.enum(['auto', 'always', 'never']).optional().describe(
          'Code Memory refresh policy. auto refreshes only when missing or stale.',
        ),
        format: z.enum(['prompt', 'summary', 'json', 'receipt']).optional().default('prompt').describe(
          'Use "prompt" with a short task for agent recall. Only "prompt" over local stdio can include permitted private notes or device settings. "summary" is a project overview, "receipt" is bounded JSON and "json" gives diagnostics.',
        ),
        agent: z.enum([
          'windsurf', 'cursor', 'claude-code', 'codex', 'copilot', 'antigravity', 'gemini-cli',
          'openclaw', 'hermes', 'omp', 'kiro', 'opencode', 'trae',
        ]).optional().describe('Optional target agent for compatible workflow selection.'),
        limit: z.number().optional().describe('Reserved for future source limits; current prompt stays compact by default.'),
      },
    },
    async ({ task, taskId, conditions, refresh, format, agent }, signal) => {
      signal?.throwIfAborted();
      const unresolved = requireResolvedProject('build project context for the current project');
      if (unresolved) return unresolved;

      const [
        {
          buildAutoProjectBrief,
          buildAutoProjectContext,
          formatAutoProjectContextPrompt,
          formatAutoProjectContextSummary,
        },
        { getObservationStore },
        { MaintenanceJobStore },
        { enqueueCodegraphRefresh },
        { buildBoundedContextReceipt },
      ] = await Promise.all([
        import('../../codegraph/auto-context.js'),
        import('../../store/obs-store.js'),
        import('../../runtime/maintenance-jobs.js'),
        import('../../runtime/lifecycle.js'),
        import('../../knowledge/context-receipt.js'),
      ]);
      const observations = filterReadableObservations(
        await getObservationStore().loadByProject(ctx.project.id, { status: 'active' }),
        getObservationReader(),
      );
      const context = await buildAutoProjectContext({
        signal,
        project: ctx.project,
        dataDir: ctx.projectDir,
        observations,
        task,
        taskId,
        conditions,
        agent,
        ...(refresh ? { refresh } : {}),
        reader: getObservationReader(),
        runtimeContext: ctx.runtimeContext,
        enqueueRefresh: () => {
          enqueueCodegraphRefresh({
            dataDir: ctx.projectDir,
            projectId: ctx.project.id,
            source: 'project-context',
            maxFiles: 5_000,
            queue: new MaintenanceJobStore(ctx.projectDir),
          });
        },
      });
      let text = format === 'json'
        ? JSON.stringify({ ...context, brief: buildAutoProjectBrief(context) }, null, 2)
        : format === 'receipt'
          ? JSON.stringify(buildBoundedContextReceipt({
            workset: context.workset,
            providerQuality: context.providerQuality,
          }), null, 2)
        : format === 'summary'
          ? formatAutoProjectContextSummary(context)
          : formatAutoProjectContextPrompt(context);

      if (ctx.bindingTransport === 'stdio' && task && format === 'prompt') {
        try {
          const { localPromptContext } = await import('../../memory/local-context.js');
          const local = await localPromptContext(ctx.projectDir, ctx.project.rootPath, task);
          if (local) {
            // A personal answer does not need the empty-project checklist.
            // Keep actual project evidence, continuity and diagnostics intact.
            const w = context.workset;
            const projectEvidence = taskId || conditions || w.continuity || w.continuation ||
              w.alwaysOn || w.codeEvolution || w.semanticCode || w.agentLoadout ||
              w.evidenceIds.length || w.startHere.length || w.workflows.length ||
              w.reliableMemory.length || w.cautionMemory.length || w.hiddenCautionMemoryCount ||
              w.claims.length || w.pages.length || w.durableMemory.length || w.cautions.length ||
              w.currentFacts.some(f => !/^Git: unavailable$/i.test(f));
            text = projectEvidence ? local + '\n\n' + text : local;
          }
        } catch { /* Private context is optional. Keep the normal brief usable. */ }
      }

      ctx.setAutopilotRetrievalBoundary({
        projectId: ctx.project.id,
        issuedAt: Date.now(),
        coveredObservationIds: new Set([
          ...(context.workset.continuation?.memories.map(memory => memory.id) ?? []),
          ...context.workset.reliableMemory.map(memory => memory.id),
          ...context.workset.cautionMemory.map(memory => memory.id),
        ]),
        readOnly: READ_ONLY_TASK_PATTERN.test(task ?? ''),
      });

      return {
        content: [{ type: 'text' as const, text }],
      };
    },
  );

  registrar.registerTool(
    'memorix_codegraph_status',
    {
      title: 'CodeGraph Memory Status',
      description: 'Show CodeGraph Memory provider and index status for the current project.',
      inputSchema: {},
    },
    async () => {
      const unresolved = requireResolvedProject('show CodeGraph Memory status for the current project');
      if (unresolved) return unresolved;

      const [{ CodeGraphStore }, { inspectExternalCodeGraph }] = await Promise.all([
        import('../../codegraph/store.js'),
        import('../../codegraph/external-provider.js'),
      ]);
      const store = new CodeGraphStore();
      await store.init(ctx.projectDir);
      const status = store.status(ctx.project.id);
      const codegraphConfig = ctx.runtimeContext.config.codegraph;
      const providerQuality = await inspectExternalCodeGraph({
        projectRoot: ctx.project.rootPath,
        mode: codegraphConfig.externalContext,
        command: codegraphConfig.externalCommand,
        timeoutMs: codegraphConfig.externalTimeoutMs,
      });

      return {
        content: [{ type: 'text' as const, text: JSON.stringify({ ...status, providerQuality: providerQuality.quality }, null, 2) }],
      };
    },
  );

  registrar.registerTool(
    'memorix_context_pack',
    {
      title: 'Context Pack',
      description:
        'Build a prompt-ready working context pack for a coding task. ' +
        'Combines relevant memories, CodeGraph Memory facts, freshness warnings, suggested reads, and verification hints. ' +
        'After a complete memorix_project_context brief, provide purpose only when deliberately expanding beyond it.',
      inputSchema: {
        task: z.string().describe('Current coding task or question'),
        limit: z.preprocess(
          parseContextLimit,
          z.number().int().positive().max(100),
        ).optional().describe('Max active memories to inspect before code-ref filtering (default: 20)'),
        purpose: z.string().optional().describe(
          'Why this must expand beyond the latest Autopilot brief. Name the missing fact or the user\'s explicit request.',
        ),
      },
    },
    async ({ task, limit, purpose }, signal) => {
      signal?.throwIfAborted();
      const unresolved = requireResolvedProject('build a context pack for the current project');
      if (unresolved) return unresolved;
      const boundary = requireExplicitAutopilotExpansion('memorix_context_pack', purpose);
      if (boundary) return boundary;

      const [
        { CodeGraphStore },
        { assembleContextPackForTask, attachTaskWorkset, buildContextPackPrompt },
        { getExternalCodeGraphContext },
        { getObservationStore },
        { collectCurrentProjectFacts, formatGitFact },
        { resolveTaskLens },
      ] = await Promise.all([
        import('../../codegraph/store.js'),
        import('../../codegraph/context-pack.js'),
        import('../../codegraph/external-provider.js'),
        import('../../store/obs-store.js'),
        import('../../codegraph/current-facts.js'),
        import('../../codegraph/task-lens.js'),
      ]);
      const store = new CodeGraphStore();
      await store.init(ctx.projectDir);
      const codegraphConfig = ctx.runtimeContext.config.codegraph;
      const exclude = codegraphConfig.excludePatterns ? [...codegraphConfig.excludePatterns] : undefined;
      const readable = filterReadableObservations(
        await getObservationStore().loadByProject(ctx.project.id, { status: 'active' }),
        getObservationReader(),
      );
      const observations = (await filterContextObservations(readable, ctx.project, ctx.projectDir)).reverse();
      const basePack = assembleContextPackForTask({
        store,
        projectId: ctx.project.id,
        task,
        observations,
        limit: typeof limit === 'number' ? limit : 20,
        exclude,
      });
      const status = store.status(ctx.project.id);
      const currentFacts = collectCurrentProjectFacts({ project: ctx.project, now: new Date() });
      const snapshot = status.latestSnapshot;
      const external = await getExternalCodeGraphContext({
        projectRoot: ctx.project.rootPath,
        task,
        exclude,
        mode: codegraphConfig.externalContext,
        command: codegraphConfig.externalCommand,
        timeoutMs: codegraphConfig.externalTimeoutMs,
      });
      const worksetFacts: string[] = [];
      if (currentFacts.packageVersion) worksetFacts.push('Package version: ' + currentFacts.packageVersion);
      if (currentFacts.latestChangelog) {
        worksetFacts.push('Latest changelog: ' + currentFacts.latestChangelog.version
          + (currentFacts.latestChangelog.date ? ' (' + currentFacts.latestChangelog.date + ')' : ''));
      }
      worksetFacts.push(formatGitFact(currentFacts.git));
      const codeState = snapshot
        ? '- Code state: ' + (snapshot.baseRevision ? snapshot.baseRevision.slice(0, 12) : 'Git unavailable')
          + ', ' + snapshot.worktreeState + ' worktree'
          + ', epoch ' + snapshot.sourceEpoch
        : '- Code state: no completed snapshot yet';
      const pack = await attachTaskWorkset({
        signal,
        projectRoot: ctx.project.rootPath,
        pack: basePack,
        projectId: ctx.project.id,
        dataDir: ctx.projectDir,
        lens: resolveTaskLens(task).id,
        worktreeDirty: currentFacts.git.dirty,
        currentFacts: worksetFacts,
        codeState,
        ...(snapshot
          ? {
            snapshot: {
              id: snapshot.id,
              sourceEpoch: snapshot.sourceEpoch,
              worktreeState: snapshot.worktreeState,
              incomplete: snapshot.completeness.skippedOversizedFiles > 0
                || (snapshot.completeness.unreadableFiles ?? 0) > 0
                || snapshot.completeness.removalScanDeferred,
            },
          }
          : {}),
        ...(external.outline ? { semanticCode: external.outline } : {}),
        providerQuality: external.quality,
        ...(external.caution
          ? { runtimeCautions: [{ kind: 'external-codegraph-fallback' as const, message: external.caution }] }
          : {}),
        reader: getObservationReader(),
      });
      const text = buildContextPackPrompt(pack);

      return {
        content: [{ type: 'text' as const, text }],
      };
    },
  );
}
