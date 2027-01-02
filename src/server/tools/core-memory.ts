import { z } from 'zod/v4';
import { readTopicDetail, validateTopicKey } from '../../memory/topic-detail.js';
import { storeObservation, getAllObservations } from '../../memory/observations.js';
import { withFreshIndex } from '../../memory/freshness.js';
import { getObservationStore } from '../../store/obs-store.js';
import { checkProjectAttribution } from '../../memory/attribution-guard.js';
import { createAutoRelations } from '../../memory/auto-relations.js';
import { extractEntities } from '../../memory/entity-extractor.js';
import { canManageObservation, canReadObservation, filterReadableObservations, resolveObservationVisibility } from '../../memory/visibility.js';
import { compactSearch, compactTimeline, compactDetail } from '../../compact/engine.js';
import { CAPTURES_HEADING, searchHookCaptures, type CaptureSearchResult } from '../../compact/captures.js';
import { formatEntryRef } from '../../compact/index-format.js';
import { resolveAliases } from '../../project/aliases.js';
import { EvidenceCardStore } from '../../store/evidence-store.js';
import { MemoryFeedbackStore } from '../../memory/feedback.js';
import type { ObservationType } from '../../types.js';
import { isLLMEnabled, getLLMConfig } from '../../llm/provider.js';
import { compactOnWrite, type ExistingMemory } from '../../llm/memory-manager.js';
import { needsConfirmation } from '../../memory/formation/evidence.js';
import { runFormation } from '../../memory/formation/index.js';
import type { FormationConfig, SearchHit, FormedMemory, FormationStage, FormationStageEvent } from '../../memory/formation/types.js';
import { withTimeout, withTimeoutSignal } from '../../timeout.js';
import { sanitizeCredentials } from '../../memory/secret-filter.js';
import { getSurfacedIds, recordSurfacedIds } from '../../search/surfaced-registry.js';
import type { ServerContext, ToolRegistrar } from '../server-context.js';
import {
  FORMATION_TIMEOUT_MS,
  COMPACT_ON_WRITE_TIMEOUT_MS,
  COMPRESSION_TIMEOUT_MS,
  OBSERVATION_TYPES,
  formatFormationStageDurations,
  coerceNumber,
  coerceNumberArray,
  coerceObservationRefs,
  coerceStringArray,
} from './coercion.js';

export function registerCoreMemoryTools(registrar: ToolRegistrar, ctx: ServerContext): void {
  const {
    requireResolvedProject,
    getObservationReader,
    getActiveAutopilotRetrievalBoundary,
    requireExplicitAutopilotExpansion,
    blockCoveredAutopilotEvidence,
    blockReadOnlyAutopilotWrite,
  } = ctx;

  // An HTTP server can serve several people and cannot tell whose captures
  // these are, so anything but a known local stdio connection is refused.
  const refuseCapturesOverSharedTransport = () => ctx.bindingTransport === 'stdio' ? null : {
    content: [{ type: 'text' as const, text: 'Automatic captures can only be read over a local stdio connection or the CLI.' }],
    isError: true as const,
  };

  /**
   * memorix_store — Store a new observation
   *
   * Primary write API. Agents call this to persist knowledge.
   * Auto-assigns ID, counts tokens, indexes for search.
   */
  registrar.registerTool(
    'memorix_store',
    {
      title: 'Store Memory',
      description:
        'Store a new observation/memory. Automatically indexed for search. ' +
        'Use type to classify: gotcha ([GOTCHA] critical pitfall), decision ([DECISION] architecture choice), ' +
        'problem-solution ([FIX] bug fix), how-it-works ([INFO] explanation), what-changed ([CHANGE] change), ' +
        'discovery ([DISCOVERY] insight), why-it-exists ([WHY] rationale), trade-off ([TRADEOFF] compromise), ' +
         'session-request ([SESSION] original goal). ' +
         'Project visibility is the default. Personal or team visibility requires an explicitly joined coordination identity. ' +
         'Set longTerm only when the caller explicitly wants an additional source-backed long-term candidate; unconfirmed proposals stay candidates and confirmed requests can qualify automatically. ' +
         'For a read-only task, do not store unless the user explicitly asks to save a record.',
      inputSchema: {
        entityName: z.string().describe('The entity this observation belongs to (e.g., "auth-module", "port-config")'),
        type: z.enum(OBSERVATION_TYPES).describe('Observation type for classification'),
        title: z.string().describe('Short descriptive title (~5-10 words)'),
        narrative: z.string().describe('Full description of the observation'),
        facts: z.array(z.string()).optional().describe('Structured facts (e.g., "Default timeout: 60s")'),
        filesModified: z.array(z.string()).optional().describe('Files involved'),
        concepts: z.array(z.string()).optional().describe('Related concepts/keywords'),
        topicKey: z.string().optional().describe(
          'Use a stable non-secret topic key to save without narrative compression and read back via memorix_detail. ' +
          'If an observation with the same topicKey already exists in this project, it will be UPDATED instead of creating a new one. ' +
          'Use memorix_suggest_topic_key to generate a stable key. Good for evolving decisions, architecture docs, etc.',
        ),
        progress: z.object({
          feature: z.string().describe('Feature or task name'),
          status: z.enum(['in-progress', 'completed', 'blocked']).describe('Current status'),
          completion: z.number().optional().describe('Completion percentage 0-100'),
        }).optional().describe('Progress tracking for task/feature observations'),
        relatedCommits: z.array(z.string()).optional().describe('Git commit hashes this memory relates to (links ground truth ↔ reasoning)'),
        relatedEntities: z.array(z.string()).optional().describe('Other entity names this memory cross-references'),
        visibility: z.enum(['personal', 'project', 'team']).optional().describe(
          'Retrieval scope. Project is the normal shared default; personal/team require memorix_session_start with joinTeam=true.',
        ),
        longTerm: z.object({
          kind: z.enum(['episodic', 'semantic', 'procedural']).describe('Cognitive kind for an additional long-term candidate.'),
          scope: z.enum(['project', 'user', 'team']).optional().default('project').describe('Long-term scope. User capture is private source evidence and needs a bound agent identity.'),
          tags: z.array(z.string()).optional().describe('Small set of retrieval tags for the candidate.'),
          applicability: z.string().optional().describe('When this durable fact or procedure applies.'),
        }).optional().describe('Optional explicit request to create a source-backed long-term candidate alongside this observation. Candidates are not automatically injected.'),
        overrideReadOnly: z.boolean().optional().describe(
          'Use only when the user explicitly asks to save memory during a read-only or no-modification task.',
        ),
        attachments: z.array(z.object({
          modality: z.enum(['image', 'audio', 'video', 'document']),
          url: z.string().describe(
            'Public HTTPS provenance reference without query parameters or fragments. ' +
            'Memorix does not fetch this URL: attachment metadata is persisted and BM25-searchable, while observation vectors remain text-only.',
          ),
          mimeType: z.string().optional(),
          name: z.string().optional(),
        })).optional().describe('Safe public provenance references. They are stored as metadata for lexical retrieval; raw inline media is never stored.'),
      },
    },
    async ({ entityName: rawEntityName, type: rawType, title: rawTitle, narrative, facts, filesModified, concepts, topicKey, progress, relatedCommits, relatedEntities, visibility, longTerm, overrideReadOnly, attachments }) => {
      const unresolved = requireResolvedProject('store memory in the current project');
      if (unresolved) return unresolved;
      const readOnlyBoundary = blockReadOnlyAutopilotWrite(overrideReadOnly);
      if (readOnlyBoundary) return readOnlyBoundary;
      if (topicKey !== undefined) {
        try { validateTopicKey(topicKey); } catch {
          return { content: [{ type: 'text' as const, text: 'Use a nonempty, single-line topic key without surrounding whitespace or credentials.' }], isError: true };
        }
      }
      // Keep visibility undefined for an ordinary upsert. storeObservation then
      // preserves an existing targeted/personal record instead of silently
      // widening it to project scope. A long-term scope is explicit and must
      // still set the source observation's corresponding visibility.
      const requestedVisibility = (
        longTerm?.scope === 'user'
          ? 'personal'
          : longTerm?.scope === 'team'
            ? 'team'
            : visibility
      ) as 'personal' | 'project' | 'team' | undefined;
      const effectiveVisibility = requestedVisibility ?? 'project';
      const reader = getObservationReader();
      if (effectiveVisibility !== 'project' && !ctx.currentAgentId) {
        return {
          content: [{ type: 'text' as const, text: 'Personal or team memory requires memorix_session_start with joinTeam=true so Memorix can bind an owner.' }],
          isError: true as const,
        };
      }
      if (effectiveVisibility === 'team' && !reader.isTeamMember) {
        return {
          content: [{ type: 'text' as const, text: 'Team memory requires an active coordination membership in the current project.' }],
          isError: true as const,
        };
      }
      if (longTerm?.scope === 'team' && !reader.isTeamMember) {
        return {
          content: [{ type: 'text' as const, text: 'Team long-term memory requires an active coordination membership in the current project.' }],
          isError: true as const,
        };
      }
      try {
      return await withFreshIndex(async () => {

      // Mutable copies — Formation Pipeline may improve these
      let entityName = rawEntityName;
      let type = rawType;
      let title = rawTitle;
      const draft = !progress && needsConfirmation(title, narrative);
      // Defensive coercion: Claude Code CLI + GLM may send string-encoded arrays
      let safeFacts = facts ? coerceStringArray(facts) : undefined;
      const safeFiles = filesModified ? coerceStringArray(filesModified) : undefined;
      const safeConcepts = concepts ? coerceStringArray(concepts) : undefined;

      // ── Determine decision maker based on Formation mode ─────────────
      // Priority: env var override > config.json > default (active)
      // - shadow: Formation observes only, old compact decides
      // - active: Formation decides storage behavior (new/merge/evolve/discard) [default]
      // - fallback: old compact decides (safe rollback)
      const envFormation = process.env.MEMORIX_FORMATION_MODE?.trim().toLowerCase();
      const formationMode: 'shadow' | 'active' | 'fallback' =
        (envFormation === 'active' || envFormation === 'shadow' || envFormation === 'fallback')
          ? envFormation
          : (ctx.runtimeContext.config.memory.formation ?? 'active');
      const formationTimeoutMs = ctx.runtimeContext.config.memory.formationTimeoutMs ?? FORMATION_TIMEOUT_MS;
      const useFormation = formationMode === 'active';

      // ── Formation Pipeline (active mode: decides storage) ─────────────
      let formationResult: FormedMemory | null = null;
      let formationNote = '';
      if (useFormation && !draft && !topicKey && !progress && !longTerm) {
        let currentFormationStage: FormationStage | 'setup' = 'setup';
        const completedFormationStages: Partial<Record<FormationStage, number>> = {};
        const formationStartTime = Date.now();
        const onFormationStageEvent = (event: FormationStageEvent): void => {
          if (event.status === 'start') {
            currentFormationStage = event.stage;
            return;
          }
          currentFormationStage = event.stage;
          if (event.stageDurationMs !== undefined) {
            completedFormationStages[event.stage] = event.stageDurationMs;
    }
  };

        try {
          const formationConfig: FormationConfig = {
            mode: 'active',
            useLLM: isLLMEnabled(),
            minValueScore: 0.3,
            searchMemories: async (q: string, limit: number, pid: string, signal?: AbortSignal): Promise<SearchHit[]> => {
              const result = await compactSearch({ query: q, limit, projectId: pid, status: 'active', reader, signal });
              if (result.entries.length === 0) return [];
              const details = await compactDetail(result.entries.map(e => e.id), { reader });
              const scores = new Map(result.entries.map(entry => [entry.id, entry.score ?? 0]));
              return details.documents.filter(d => (!d.admissionState || d.admissionState === 'qualified')
                && d.valueCategory !== 'ephemeral' && d.projectId === pid).map(d => ({
                id: Number(d.id.replace('obs-', '')),
                observationId: d.observationId,
                title: d.title,
                narrative: d.narrative,
                facts: d.facts,
                entityName: d.entityName,
                type: d.type,
                score: scores.get(d.observationId) ?? 0,
              }));
            },
            getObservation: async (id: number) => {
              const o = await getObservationStore().getById(id);
              if (!o || o.projectId !== ctx.project.id || !canReadObservation(o, reader)) return null;
              return {
                id: o.id,
                entityName: o.entityName,
                type: o.type,
                title: o.title,
                narrative: o.narrative,
                facts: o.facts,
                topicKey: o.topicKey,
                projectId: o.projectId,
                status: o.status,
                validFrom: o.validFrom,
                validUntil: o.validUntil,
                supersededBy: o.supersededBy,
                admissionState: o.admissionState,
                visibility: o.visibility,
                sharedWithAgentIds: o.sharedWithAgentIds,
                sourceDetail: o.sourceDetail,
                filesModified: o.filesModified,
                concepts: o.concepts,
                attachments: o.attachments,
                relatedCommits: o.relatedCommits,
                relatedEntities: o.relatedEntities,
              };
            },
            getEntityNames: () => ctx.graphManager.getEntityNames(),
            exactDuplicatePolicy: {
              visibility: effectiveVisibility,
              filesModified: safeFiles,
              concepts: safeConcepts,
              attachments,
              relatedCommits,
              relatedEntities,
            },
            onStageEvent: onFormationStageEvent,
          };

          formationResult = await withTimeoutSignal(async (signal) => {
            formationConfig.signal = signal;
            return runFormation({
              entityName,
              type: type as ObservationType,
              title,
              narrative,
              facts: safeFacts,
              projectId: ctx.project.id,
              source: 'explicit',
            }, formationConfig);
          },
            formationTimeoutMs,
            'Formation pipeline',
          );

          const modeIcon = '[FAST]';
          formationNote = `\n${modeIcon} Formation[active]: ${formationResult.evaluation.category} (${formationResult.evaluation.score.toFixed(2)}) | ${formationResult.resolution.action} | ${formationResult.pipeline.durationMs}ms`;
          if (formationResult.extraction.extractedFacts.length > 0) {
            formationNote += ` | +${formationResult.extraction.extractedFacts.length} facts`;
          }
          if (formationResult.extraction.titleImproved) formationNote += ' | title↑';
          if (formationResult.extraction.entityResolved) formationNote += ` | entity→${formationResult.entityName}`;
          if (formationResult.extraction.typeCorrected) formationNote += ` | type→${formationResult.type}`;
        } catch (formationErr) {
          // Formation timeout or failure → fall through to store without enrichment
          const isTimeout = formationErr instanceof Error && formationErr.message.includes('timed out');
          const elapsedMs = Date.now() - formationStartTime;
          const stageSummary = formatFormationStageDurations(completedFormationStages);
          console.error(
            `[memorix] Formation ${isTimeout ? 'timed out' : 'failed'} in memorix_store after ${elapsedMs}ms/${formationTimeoutMs}ms at stage ${currentFormationStage}${stageSummary ? ` | completed: ${stageSummary}` : ''}`,
          );
          if (!isTimeout && formationErr instanceof Error) {
            console.error(`[memorix] Formation error: ${formationErr.message}`);
          }
          formationNote = `\n[WARN] Formation ${isTimeout ? 'timed out' : 'failed'} — storing base observation without enrichment`;
        }
      }

      // ── Apply Formation decision (active mode only) ───────────────────
      if (useFormation && formationResult && formationResult.resolution.action !== 'new') {
        const { action, targetId, reason } = formationResult.resolution;

        if ((action === 'merge' || action === 'evolve') && targetId) {
          // Only a keyed write can update this target. Unkeyed results get their own ID.
          const targetObs = await getObservationStore().getById(targetId);
          if (targetObs?.topicKey && targetObs.projectId === ctx.project.id && targetObs.status === 'active'
            && (!targetObs.admissionState || targetObs.admissionState === 'qualified')
            && canManageObservation(targetObs, reader)) {
            const written = await storeObservation({
              entityName: targetObs.entityName,
              type: targetObs.type,
              title: formationResult.title,
              narrative: formationResult.narrative,
              facts: formationResult.facts,
              filesModified: safeFiles,
              concepts: safeConcepts,
              projectId: ctx.project.id,
              topicKey: targetObs.topicKey,
              progress: progress as import('../../types.js').ProgressInfo | undefined,
              sourceDetail: 'explicit',
              createdByAgentId: ctx.currentAgentId,
              visibility,
              visibilityReader: reader,
            });
            return {
              content: [{
                type: 'text' as const,
                text: `${written.upserted ? '[UPDATED]' : '[OK]'} Formation ${action.toUpperCase()} #${written.observation.id} (${reason})${formationNote}`,
              }],
            };
          }
          formationNote += `\nRelated memory: #${targetId} (${action}: ${reason}). Stored separately; #${targetId} was not changed.`;
        } else if (action === 'discard') {
          // Skip storing entirely
          return {
            content: [{
              type: 'text' as const,
              text: `[SKIP] Formation DISCARD: ${reason}${formationNote}`,
            }],
          };
        }
      }

      // ── Compact on Write (fallback mode or Formation said 'new') ───────
      // Search for similar existing memories BEFORE storing.
      // If compact says UPDATE → merge into existing; NONE → skip storing.
      // This keeps memory count low and prevents duplication (Mem0-style).
      let compactAction = '';
      let compactMerged = false;
      if (!useFormation && !draft && !topicKey && !progress && !longTerm) {
        try {
          const searchResult = await compactSearch({
            query: `${title} ${narrative.substring(0, 200)}`,
            limit: 5,
            projectId: ctx.project.id,
            status: 'active',
            reader,
          });
          const similarEntries = searchResult.entries.map(e => e);
          if (similarEntries.length > 0) {
            // Fetch full details for comparison
            const similarIds = similarEntries.map(e => e.id);
            const details = await compactDetail(similarIds, { reader });
            const existingMemories: ExistingMemory[] = details.documents.map((d, i) => ({
              id: d.observationId,
              title: d.title,
              narrative: d.narrative,
              facts: d.facts,
              score: similarEntries[i]?.score ?? 0,
            }));

            const decision = await withTimeout(
              compactOnWrite(
                { title, narrative, facts: safeFacts ?? [] },
                existingMemories,
              ),
              COMPACT_ON_WRITE_TIMEOUT_MS,
              'Compact-on-write',
            );

            if (decision.action === 'UPDATE' && decision.targetId) {
              // Merge into existing memory (Mem0-style UPDATE)
              const targetObs = await getObservationStore().getById(decision.targetId);
              if (targetObs && targetObs.projectId === ctx.project.id && canManageObservation(targetObs, reader)) {
                await storeObservation({
                  entityName: targetObs.entityName,
                  type: targetObs.type,
                  title: decision.mergedNarrative ? title : targetObs.title,
                  narrative: decision.mergedNarrative ?? narrative,
                  facts: decision.mergedFacts ?? safeFacts,
                  filesModified: safeFiles,
                  concepts: safeConcepts,
                  projectId: ctx.project.id,
                  topicKey: targetObs.topicKey,
                  progress: progress as import('../../types.js').ProgressInfo | undefined,
                  sourceDetail: 'explicit',
                  createdByAgentId: ctx.currentAgentId,
                  visibility,
                  visibilityReader: reader,
                });
                compactAction = `[UPDATED] Compact UPDATE: merged into #${decision.targetId} (${decision.reason})`;
                compactMerged = true;

                // Return early — we updated existing, no new observation needed
                return {
                  content: [{
                    type: 'text' as const,
                    text: `${compactAction}\nMode: ${decision.usedLLM ? 'LLM' : 'heuristic'}`,
                  }],
                };
              }
            } else if (decision.action === 'NONE') {
              // Memory is redundant — skip storing entirely
              return {
                content: [{
                  type: 'text' as const,
                  text: `[SKIP] Compact SKIP: ${decision.reason}\nExisting memory #${decision.targetId} already covers this.\nMode: ${decision.usedLLM ? 'LLM' : 'heuristic'}`,
                }],
              };
            } else if (decision.action === 'DELETE' && decision.targetId) {
              // Old memory is outdated — resolve it, then ADD the new one
              const { resolveObservations } = await import('../../memory/observations.js');
              await resolveObservations([decision.targetId], 'resolved');
              compactAction = ` | Compact: resolved outdated #${decision.targetId}`;
            }
            // decision.action === 'ADD' or DELETE fallthrough → proceed to store normally
            if (decision.enrichedFacts && decision.enrichedFacts.length > 0) {
              // LLM extracted additional facts — merge them in
              const currentFacts = safeFacts ?? [];
              const newFacts = decision.enrichedFacts.filter((f: string) => !currentFacts.includes(f));
              if (newFacts.length > 0) {
                compactAction += ` | +${newFacts.length} LLM-extracted facts`;
              }
            }
          }
        } catch { /* compact is best-effort */ }
      }

      // ── Apply Formation enrichments for a separate record ───────────
      // Reuse only this input’s extraction when an inferred target cannot be updated.
      if (formationResult) {
        const extractedFacts = formationResult.extraction.extractedFacts;
        if (extractedFacts.length > 0) {
          const currentFacts = safeFacts ?? [];
          const currentLower = new Set(currentFacts.map(f => f.toLowerCase().trim()));
          const newFacts = extractedFacts.filter(f => !currentLower.has(f.toLowerCase().trim()));
          if (newFacts.length > 0) {
            safeFacts = [...currentFacts, ...newFacts];
          }
        }
        if (formationResult.extraction.titleImproved && formationResult.title) {
          title = formationResult.title;
        }
        if (formationResult.extraction.typeCorrected && formationResult.type) {
          type = formationResult.type;
        }
        if (formationResult.extraction.entityResolved && formationResult.entityName) {
          entityName = formationResult.entityName;
        }
      }

      // ── Standard store flow ─────────────────────────────────────────
      // Ensure entity exists in knowledge graph
      await ctx.graphManager.createEntities([
        { name: entityName, entityType: 'auto', observations: [] },
      ]);

      // Auto-associate sessionId from active session
      let sessionId: string | undefined;
      try {
        const { getActiveSession } = await import('../../memory/session.js');
        const active = await getActiveSession(ctx.projectDir, ctx.project.id);
        if (active) sessionId = active.id;
      } catch { /* session module not critical */ }

      // ── LLM Narrative Compression (premium quality) ─────────────────
      // Compress verbose narratives into concise core knowledge before storing.
      // Reduces token consumption ~60% while preserving all technical facts.
      let finalNarrative = narrative;
      let compressionNote = '';
      if (!draft && !topicKey) {
        try {
          const { compressNarrative } = await import('../../llm/quality.js');
          const { compressed, saved, usedLLM } = await withTimeout(
            compressNarrative(narrative, safeFacts, type),
            COMPRESSION_TIMEOUT_MS,
            'Narrative compression',
          );
          if (usedLLM && saved > 0) {
            finalNarrative = compressed;
            compressionNote = ` | compressed -${saved} tokens`;
          }
        } catch { /* compression is best-effort (timeout or LLM failure) */ }
      }

      // ── Attribution guard (passive, non-blocking) ─────────────────
      // Warns when entityName is unknown in this project but well-established
      // in a different project — signals a potential wrong-bucket write.
      let attributionWarning = '';
      try {
        const attrCheck = await checkProjectAttribution(
          entityName,
          ctx.project.id,
          filterReadableObservations(getAllObservations(), reader),
        );
        if (attrCheck.suspicious) {
          attributionWarning = `\n[WARN] Attribution notice: entity "${entityName}" has 0 observations in ` +
            `"${ctx.project.id}" but ${attrCheck.count} in "${attrCheck.knownIn}" ` +
            `(confidence: ${attrCheck.confidence}). Verify the correct project is bound before storing.`;
        }
      } catch { /* guard is best-effort — never blocks the write */ }

      // Store the observation (may upsert if topicKey matches existing)
      const { observation: obs, upserted, restoredFrom } = await storeObservation({
        entityName,
        type: type as ObservationType,
        title,
        narrative: finalNarrative,
        facts: safeFacts,
        filesModified: safeFiles,
        concepts: safeConcepts,
        projectId: ctx.project.id,
        // A suggestion must not overwrite a confirmed decision with the same key.
        topicKey: draft ? undefined : topicKey,
        ...(draft ? { admissionState: 'candidate' as const, admissionReason: 'Unconfirmed explicit proposal' } : {}),
        sessionId,
        progress: progress as import('../../types.js').ProgressInfo | undefined,
        relatedCommits,
        relatedEntities,
        attachments,
        sourceDetail: 'explicit',
        valueCategory: formationResult?.evaluation.category,
        createdByAgentId: ctx.currentAgentId,
        visibility: requestedVisibility,
        visibilityReader: reader,
      });

      let longTermNote = '';
      if (draft) {
        formationNote = '\nSaved as an unconfirmed candidate. No topic was replaced. Save a confirmed decision to enable automatic delivery.';
        if (longTerm) longTermNote = '\nLong-term promotion deferred until confirmation.';
      } else if (longTerm) {
        try {
          const { promoteObservationToLongTermMemory, maybeAutoQualifyLongTermMemory } = await import('../../memory/long-term.js');
          const promoted = await promoteObservationToLongTermMemory({
            projectRoot: ctx.project.rootPath,
            dataDir: ctx.projectDir,
            observation: obs,
            scope: longTerm.scope,
            kind: longTerm.kind,
            tags: longTerm.tags,
            applicability: longTerm.applicability,
            reader: {
              projectId: ctx.project.id,
              ...(reader.agentId ? { agentId: reader.agentId } : {}),
              ...(reader.isTeamMember ? { isTeamMember: true } : {}),
            },
          });
          // An explicit store call carries its own source evidence: qualify
          // on the spot instead of waiting for a manual CLI review.
          const autoQualified = await maybeAutoQualifyLongTermMemory({
            projectRoot: ctx.project.rootPath,
            reader: { ...reader, projectId: ctx.project.id },
            dataDir: ctx.projectDir,
            id: promoted.memory.id,
            sourceDetail: 'explicit',
          });
          if (autoQualified) {
            // A fresh explicit record retires stale same-title records on the
            // durable rule leg instead of waiting for the next session start.
            try {
              const { enqueueLongTermMaintenance } = await import('../../runtime/lifecycle.js');
              enqueueLongTermMaintenance({
                dataDir: ctx.projectDir,
                projectId: ctx.project.id,
                source: 'long-term:' + promoted.memory.id,
              });
            } catch { /* maintenance is optional; the record already qualified */ }
          }
          longTermNote = !promoted.created && !autoQualified
            ? '\nExisting long-term memory: ' + promoted.memory.id + ' (' + promoted.memory.state + ').'
            : autoQualified
            ? `\nLong-term memory: ${promoted.memory.id} (${promoted.memory.kind}/${promoted.memory.scope}, auto-qualified) and now enters briefs as durable context. Audit with \`memorix memory long-term list\`.`
            : `\nLong-term candidate: ${promoted.memory.id} (${promoted.memory.kind}/${promoted.memory.scope}). Review it with the CLI before it is delivered automatically.`;
        } catch (longTermError) {
          longTermNote = `\n[WARN] Observation stored, but long-term candidate was not created: ${longTermError instanceof Error ? longTermError.message : 'unknown error'}`;
        }
      }

      // Add a reference to the entity's observations
      await ctx.graphManager.addObservations([
        { entityName, contents: [`[#${obs.id}] ${title}`] },
      ]);

      // Implicit memory: auto-create relations from entity extraction
      const extracted = extractEntities([obs.title, obs.narrative, ...obs.facts].join(' '));
      const autoRelCount = draft ? 0 : await createAutoRelations(obs, extracted, ctx.graphManager);

      // Build enrichment summary
      const enrichmentParts: string[] = [];
      const autoFiles = obs.filesModified.filter((f: string) => !(safeFiles ?? []).includes(f));
      const autoConcepts = obs.concepts.filter((c: string) => !(safeConcepts ?? []).includes(c));
      if (autoFiles.length > 0) enrichmentParts.push(`+${autoFiles.length} files extracted`);
      if (autoConcepts.length > 0) enrichmentParts.push(`+${autoConcepts.length} concepts enriched`);
      if (autoRelCount > 0) enrichmentParts.push(`+${autoRelCount} relations auto-created`);
      if (obs.hasCausalLanguage) enrichmentParts.push('causal language detected');
      if (restoredFrom) enrichmentParts.push(`restored from ${restoredFrom}`);
      if (upserted) enrichmentParts.push(`topic upserted (rev ${obs.revisionCount ?? 1})`);
      const enrichment = enrichmentParts.length > 0 ? `\nAuto-enriched: ${enrichmentParts.join(', ')}` : '';

      const action = upserted ? '[UPDATED] Updated' : '[OK] Stored';

      // ── Formation Pipeline (shadow/fallback mode: observe only) ─────
      // Fire-and-forget: runs after storage to collect metrics.
      // Never blocks the MCP response — purely for A/B comparison data.
      if (!useFormation && !draft && !topicKey && !progress && !longTerm) {
        const shadowFormation = async () => {
          let oldCompactDecision: { action: string, targetId?: number, reason?: string, durationMs?: number } | null = null;
          try {
            const compactStart = Date.now();
            const searchResult = await compactSearch({
              query: `${title} ${narrative.substring(0, 200)}`,
            limit: 5,
            projectId: ctx.project.id,
            status: 'active',
            reader,
            });
            const similarEntries = searchResult.entries.map(e => e);
            if (similarEntries.length > 0) {
              const similarIds = similarEntries.map(e => e.id);
              const details = await compactDetail(similarIds, { reader });
              const existingMemories: ExistingMemory[] = details.documents.map((d, i) => ({
                id: d.observationId,
                title: d.title,
                narrative: d.narrative,
                facts: d.facts,
                score: similarEntries[i]?.score ?? 0,
              }));
              const decision = await compactOnWrite(
                { title, narrative, facts: safeFacts ?? [] },
                existingMemories,
              );
              oldCompactDecision = {
                action: decision.action,
                targetId: decision.targetId,
                reason: decision.reason,
                durationMs: Date.now() - compactStart,
              };
            }
          } catch { /* best-effort */ }

          const formationConfig: FormationConfig = {
            mode: formationMode,
            useLLM: isLLMEnabled(),
            minValueScore: 0.3,
            searchMemories: async (q: string, limit: number, pid: string, signal?: AbortSignal): Promise<SearchHit[]> => {
              const result = await compactSearch({ query: q, limit, projectId: pid, status: 'active', reader, signal });
              if (result.entries.length === 0) return [];
              const details = await compactDetail(result.entries.map(e => e.id), { reader });
              return details.documents.map((d, i) => ({
                id: Number(d.id.replace('obs-', '')),
                observationId: d.observationId,
                title: d.title,
                narrative: d.narrative,
                facts: d.facts,
                entityName: d.entityName,
                type: d.type,
                score: result.entries[i]?.score ?? 0,
              }));
            },
            getObservation: async (id: number) => {
              const o = await getObservationStore().getById(id);
              if (!o || o.projectId !== ctx.project.id || !canReadObservation(o, reader)) return null;
              return { id: o.id, entityName: o.entityName, type: o.type, title: o.title, narrative: o.narrative, facts: o.facts, topicKey: o.topicKey };
            },
            getEntityNames: () => ctx.graphManager.getEntityNames(),
          };

          const formed = await withTimeoutSignal(async (signal) => {
            formationConfig.signal = signal;
            return runFormation({ entityName, type: type as ObservationType, title, narrative, facts: safeFacts, projectId: ctx.project.id, source: 'explicit', topicKey }, formationConfig);
          },
            FORMATION_TIMEOUT_MS,
            'Shadow formation',
          );

          const { recordBeforeAfterMetrics } = await import('../../memory/formation/index.js');
          if (oldCompactDecision) {
            recordBeforeAfterMetrics({
              formationAction: formed.resolution.action,
              formationTargetId: formed.resolution.targetId,
              oldCompactAction: oldCompactDecision.action as 'ADD' | 'UPDATE' | 'NONE' | 'DELETE',
              oldCompactTargetId: oldCompactDecision.targetId,
              oldCompactReason: oldCompactDecision.reason,
              formationValueScore: formed.evaluation.score,
              formationValueCategory: formed.evaluation.category,
              formationDurationMs: formed.pipeline.durationMs,
              compactDurationMs: oldCompactDecision.durationMs,
            });
          }
        };
        // Fire-and-forget — do not await
        shadowFormation().catch(() => {});
      }

      return {
        content: [
          {
            type: 'text' as const,
            text: `${action} observation #${obs.id} "${obs.title}" (~${obs.tokens} tokens)\nEntity: ${sanitizeCredentials(entityName)} | Type: ${type} | Project: ${ctx.project.id}${obs.topicKey ? ` | Topic: ${obs.topicKey}` : ''}${compactAction}${compressionNote}${enrichment}${formationNote}${attributionWarning}${longTermNote}`,
          },
        ],
      };
      }, { loadCorpus: false }); // withFreshIndex
      } catch (error) {
        return {
          content: [{
            type: 'text' as const,
            text: error instanceof Error ? error.message : 'Failed to store memory.',
          }],
          isError: true as const,
        };
      }
    },
  );

  /**
   * memorix_suggest_topic_key — Suggest a stable topic key for upserts
   *
   * Use before memorix_store when you want evolving topics to upsert
   * into a single observation instead of creating duplicates.
   */
  registrar.registerTool(
    'memorix_suggest_topic_key',
    {
      title: 'Suggest Topic Key',
      description:
        'Suggest a stable topic_key for memory upserts. Use this before memorix_store when you want evolving topics ' +
        '(like architecture decisions, config docs) to update a single observation over time instead of creating duplicates. ' +
        'Returns a key like "architecture/auth-model" or "bug/timeout-in-api-gateway".',
      inputSchema: {
        type: z.string().describe('Observation type (e.g., decision, architecture, bugfix, discovery)'),
        title: z.string().describe('Observation title — used to generate the stable key'),
      },
    },
    async ({ type: obsType, title }) => {
      const { suggestTopicKey } = await import('../../memory/observations.js');
      const key = suggestTopicKey(obsType, title);

      if (!key) {
        return {
          content: [{ type: 'text' as const, text: 'Could not suggest topic_key from the given input. Provide a more descriptive title.' }],
          isError: true,
        };
      }

      return {
        content: [{ type: 'text' as const, text: `Suggested topic_key: \`${key}\`\n\nUse this as the \`topicKey\` parameter in \`memorix_store\` to enable upsert behavior.` }],
      };
    },
  );

  /**
   * memorix_search — Layer 1: Compact index search
   *
   * Returns a lightweight table of matching observations.
   * ~50-100 tokens per result. Agent scans this to decide what to fetch.
   */
  registrar.registerTool(
    'memorix_search',
    {
      title: 'Search Memory',
      description:
        'Search project memory. Returns a compact index (~50-100 tokens/result). ' +
        'Do not use as a follow-up to a complete memorix_project_context brief unless a specific fact is still missing or the user asks for deeper history; provide purpose when intentionally expanding. ' +
        'Use memorix_detail to fetch full content for specific IDs. ' +
        'Use memorix_timeline to see chronological context. ' +
        'Searches across all observations stored from any IDE session — enabling cross-session and cross-agent context retrieval.',
      inputSchema: {
        query: z.string().describe('Search query (natural language or keywords)'),
        transfer: z.boolean().optional().describe('Return shared methods from independently verified project examples for a new target. Include the required conditions in query.'),
        limit: z.number().optional().describe('Max results (default: 20)'),
        type: z.enum(OBSERVATION_TYPES).optional().describe('Filter by observation type'),
        maxTokens: z.number().optional().describe('Token budget — trim results to fit (0 = unlimited)'),
        scope: z.enum(['project', 'global']).optional().default('project').describe(
          'Search scope: "project" (default) only searches current project, "global" searches all projects',
        ),
        since: z.string().optional().describe('Only return observations created after this date (ISO 8601 or natural like "2025-01-15")'),
        until: z.string().optional().describe('Only return observations created before this date (ISO 8601 or natural like "2025-02-01")'),
        status: z.enum(['active', 'resolved', 'archived', 'all']).optional().default('active').describe(
          'Filter by memory status. "active" (default) shows current memories, "all" includes resolved/archived.',
        ),
        source: z.enum(['agent', 'git', 'manual']).optional().describe(
          'Filter by memory source. "git" returns only commit-derived ground truth memories. Omit for all sources.',
        ),
        quality: z.enum(['fast', 'balanced', 'thorough']).optional().default('balanced').describe(
          'Retrieval profile: fast stays local, balanced uses configured embeddings, thorough explicitly permits optional LLM refinement.',
        ),
        includeCaptures: z.boolean().optional().describe(
          'Also list unreviewed automatic hook captures of this project in a separate section. Local stdio only.',
        ),
        purpose: z.string().optional().describe(
          'Why this must expand beyond the latest Autopilot brief. Name the missing fact or the user\'s explicit request.',
        ),
        force: z.boolean().optional().describe(
          'Use only when the user explicitly asks to read a record already represented in the latest Autopilot brief.',
        ),
      },
    },
    async ({ query, transfer, limit, type, maxTokens, scope, since, until, status, source, quality, includeCaptures, purpose, force }) => {
      if (includeCaptures) {
        const refused = refuseCapturesOverSharedTransport();
        if (refused) return refused;
        if (scope === 'global' || transfer) {
          return { content: [{ type: 'text' as const, text: 'includeCaptures requires project scope.' }], isError: true };
        }
      }
      if (scope !== 'global') {
        const unresolved = requireResolvedProject('search the current project');
        if (unresolved) return unresolved;
      }
      if (scope !== 'global') {
        const boundary = requireExplicitAutopilotExpansion('memorix_search', purpose);
        if (boundary) return boundary;
      }

      if (transfer) {
        if (scope !== 'project' || type || since || until || status !== 'active' || source) {
          return { content: [{ type: 'text' as const, text: 'Transfer requires active project scope without search filters.' }], isError: true };
        }
        const { prepareTransfer } = await import('../../memory/experience-transfer.js');
        const read = await prepareTransfer({ dataDir: ctx.projectDir, projectId: ctx.project.id, projectRoot: ctx.project.rootPath });
        return { content: [{ type: 'text' as const, text: read(query, { limit, maxTokens }).formatted }] };
      }

      // Session dedup scope: prefer the active session id, fall back to the
      // bound project. Best-effort bookkeeping — losing it only costs one
      // redundant result row, never data.
      let surfacedKey = `project:${ctx.project.id}`;
      try {
        const { getActiveSession } = await import('../../memory/session.js');
        const active = await getActiveSession(ctx.projectDir, ctx.project.id);
        if (active) surfacedKey = `session:${active.id}`;
      } catch { /* fall back to the project key */ }

      return withFreshIndex(async () => {

      const safeLimit = limit != null ? coerceNumber(limit, 20) : undefined;
      const safeMaxTokens = maxTokens != null ? coerceNumber(maxTokens, 0) : undefined;

      // Tool-level timeout: abort if search takes longer than 30 seconds
      const TIMEOUT_MS = 30000;
      const searchPromise = compactSearch({
        unboundRead: ctx.dashboardMode === 'control-plane' && !ctx.projectResolved && scope === 'global',
        query,
        limit: safeLimit,
        type: type as ObservationType | undefined,
        maxTokens: safeMaxTokens,
        since,
        until,
        // Default to project-scoped search to prevent cross-project pollution.
        // Use scope: 'global' to explicitly search all projects.
        projectId: scope === 'global' ? undefined : ctx.project.id,
        status: (status as 'active' | 'resolved' | 'archived' | 'all') ?? 'active',
        source: source as 'agent' | 'git' | 'manual' | undefined,
        quality: quality as 'fast' | 'balanced' | 'thorough',
        reader: getObservationReader(scope === 'global' ? 'global' : 'project'),
        surfacedIds: getSurfacedIds(surfacedKey),
      });

      let result;
      try {
        result = await withTimeout(searchPromise, TIMEOUT_MS, 'Search');
      } catch (error) {
        if (error instanceof Error && /\btimeout\b|timed out/i.test(error.message)) {
          // Timeout: return empty result with error message
          return {
            content: [
              {
                type: 'text' as const,
                text: `Error: Search timeout after ${TIMEOUT_MS}ms. Try a simpler query or check if the service is responsive.`,
              },
            ],
            isError: true,
          };
        }
        throw error;
      }

      // These rows were just shown to the model — remember them so later
      // searches in the same session demote instead of re-showing.
      recordSurfacedIds(surfacedKey, result.entries.map(entry => entry.id));

      let captures: CaptureSearchResult | undefined;
      if (includeCaptures) {
        const remainingTokens = safeMaxTokens && safeMaxTokens > 0
          ? safeMaxTokens - result.entries.reduce((sum, entry) => sum + entry.tokens, 0)
          : undefined;
        captures = remainingTokens !== undefined && remainingTokens <= 0
          ? { entries: [], formatted: `${CAPTURES_HEADING}: not searched, the token budget is used up.` }
          : await searchHookCaptures({
            query,
            projectId: ctx.project.id,
            limit: safeLimit,
            type: type as ObservationType | undefined,
            source: source as 'agent' | 'git' | 'manual' | undefined,
            status: status as 'active' | 'resolved' | 'archived' | 'all' | undefined,
            since,
            until,
            maxTokens: remainingTokens,
          }, 'mcp');
      }

      const activeBoundary = getActiveAutopilotRetrievalBoundary();
      if (
        scope !== 'global'
        && !captures?.entries.length
        && activeBoundary
        && !force
        && result.entries.length > 0
        && result.entries.every(entry => activeBoundary.coveredObservationIds.has(entry.id))
      ) {
        const duplicate = blockCoveredAutopilotEvidence('memorix_search', result.entries.map(entry => entry.id), force);
        if (duplicate) return duplicate;
      }

      // Append retrieval diagnostics only; do not mix workspace-sync guidance into memory results.
      let text = result.formatted;
      text += `\n\n_Search mode: ${result.receipt.mode}_`;
      if (captures) text += `\n\n${captures.formatted}`;

      return {
        content: [
          {
            type: 'text' as const,
            text,
          },
        ],
        // Clients that surface only structuredContent (e.g. Claude Code) must
        // still see the results, not just the retrieval diagnostics.
        structuredContent: {
          results: result.entries.map(entry => ({
            ref: formatEntryRef(entry),
            title: entry.title,
            type: entry.type,
            time: entry.time,
            tokens: entry.tokens,
          })),
          retrieval: result.receipt,
          ...(captures ? { captures: captures.entries } : {}),
        },
      };
      }, { loadCorpus: false }); // withFreshIndex
    },
  );

  /**
   * memorix_detail — Layer 3: Provenance-aware full observation details
   *
   * Opens explicit memories, hook traces, or git evidence depending on source.
   * Output includes a provenance header identifying the evidence kind, value
   * category (core / ephemeral), and cross-references to related items.
   */
  registrar.registerTool(
    'memorix_detail',
    {
      title: 'Memory Details',
      description:
        'Fetch full observation, mini-skill, or curated durable-memory details — includes source kind (explicit memory / hook trace / git evidence), ' +
        'value category, and cross-references (~500-1000 tokens each). ' +
        'Do not re-fetch content already covered by a complete memorix_project_context brief unless a specific fact is still missing or the user asks for deeper history; provide purpose when intentionally expanding. ' +
        'Use topicKey alone for an exact active project memory, or search first to find relevant IDs. ' +
        'Accepts typed refs from search results (e.g. "obs:42", "skill:3") and durable refs from a project brief (e.g. "durable:<uuid>") via the typedRefs field, ' +
        'or legacy numeric ids / object refs for backward compatibility.',
      inputSchema: {
        topicKey: z.string().optional().describe('Exact current-project topic saved by memorix_store. Do not combine with IDs or refs.'),
        ids: z.array(z.number()).optional().describe('Observation IDs to fetch (legacy, from memorix_search results)'),
        refs: z.array(
          z.object({
            id: z.number().describe('Observation ID'),
            projectId: z.string().optional().describe('Project ID for global-search disambiguation'),
          }),
        ).optional().describe('Explicit observation refs. Prefer this for global search results.'),
        typedRefs: z.array(z.string()).optional().describe('Typed memory refs from search results or a project brief, e.g. "obs:42", "skill:3", "durable:<uuid>", "obs:42@org/proj"'),
        includeCaptures: z.boolean().optional().describe(
          'Allow opening unreviewed automatic hook captures of this project. Local stdio only.',
        ),
        purpose: z.string().optional().describe(
          'Why this must expand beyond the latest Autopilot brief. Name the missing fact or the user\'s explicit request.',
        ),
        force: z.boolean().optional().describe(
          'Use only when the user explicitly asks to read a record already represented in the latest Autopilot brief.',
        ),
      },
    },
    async ({ ids, refs, typedRefs, topicKey, includeCaptures, purpose, force }) => {
      if (includeCaptures) {
        const refused = refuseCapturesOverSharedTransport();
        if (refused) return refused;
      }
      if (topicKey !== undefined) {
        const unresolved = requireResolvedProject('read a project topic');
        if (unresolved) return unresolved;
        const boundary = requireExplicitAutopilotExpansion('memorix_detail', purpose);
        if (boundary) return boundary;
        try {
          if (ids || refs || typedRefs) throw new Error('Use either topicKey or observation refs.');
          const topic = await readTopicDetail(ctx.project.id, topicKey, getObservationReader());
          if (!topic) return { content: [{ type: 'text' as const, text: 'No readable active memory found for this topic.' }] };
          const duplicate = blockCoveredAutopilotEvidence('memorix_detail', [topic.document.observationId], force);
          if (duplicate) return duplicate;
          return { content: [{ type: 'text' as const, text: topic.formatted }] };
        } catch (err) {
          return { content: [{ type: 'text' as const, text: err instanceof Error ? err.message : 'Topic lookup failed.' }], isError: true };
        }
      }
      // Defensive coercion: Claude Code CLI + GLM may send "[16]" instead of [16]
      const safeIds = coerceNumberArray(ids);
      const safeRefs = coerceObservationRefs(refs);
      const safeTypedRefs = coerceStringArray(typedRefs);
      const durableIds = safeTypedRefs.flatMap((ref) => {
        const match = /^durable:([0-9a-f-]{36})$/i.exec(ref.trim());
        return match ? [match[1]] : [];
      });
      const observationTypedRefs = safeTypedRefs.filter(ref => !/^durable:/i.test(ref.trim()));
      const hasCrossProjectRef = safeRefs.some((ref) => ref.projectId && ref.projectId !== ctx.project.id)
        || observationTypedRefs.some((ref) => ref.includes('@') && !ref.endsWith(`@${ctx.project.id}`));
      if (!hasCrossProjectRef) {
        const boundary = requireExplicitAutopilotExpansion('memorix_detail', purpose);
        if (boundary) return boundary;
        const requestedObservationIds = [
          ...safeIds,
          ...safeRefs.map(ref => ref.id),
          ...observationTypedRefs.flatMap((ref) => {
            const match = /^obs:(\d+)(?:@.+)?$/i.exec(ref.trim());
            return match ? [Number(match[1])] : [];
          }),
        ];
        const duplicate = blockCoveredAutopilotEvidence('memorix_detail', requestedObservationIds, force);
        if (duplicate) return duplicate;
      }

      const formatted: string[] = [];
      try {
        if (durableIds.length > 0) {
          const [{ getLongTermMemoryDetail }, { resolveLocalMemoryOwner }] = await Promise.all([
            import('../../memory/long-term.js'),
            import('../../memory/owner.js'),
          ]);
          const owner = await resolveLocalMemoryOwner(ctx.projectDir, { create: false });
          const observationReader = getObservationReader();
          const durableReader = {
            projectId: ctx.project.id,
            ...(owner ? { ownerId: owner.id } : {}),
            ...(observationReader.agentId ? { agentId: observationReader.agentId } : {}),
            ...(observationReader.isTeamMember ? { isTeamMember: true } : {}),
          };
          const details = await Promise.all(durableIds.slice(0, 5).map(async (id) => {
            try {
              return await getLongTermMemoryDetail({
                dataDir: ctx.projectDir, projectRoot: ctx.project.rootPath, id, reader: durableReader, activeOnly: true,
              });
            } catch (error) {
              return { error: error instanceof Error ? error.message : String(error), id };
            }
          }));
          formatted.push(JSON.stringify({ durableMemory: details }, null, 2));
        }

        if (observationTypedRefs.length > 0 || safeRefs.length > 0 || safeIds.length > 0) {
          const detailOptions = {
            reader: getObservationReader(hasCrossProjectRef ? 'global' : 'project'),
            ...(includeCaptures
              ? { captureProjectIds: await resolveAliases(ctx.project.id).catch(() => [ctx.project.id]) }
              : {}),
          };
          const result = observationTypedRefs.length > 0
            ? await compactDetail(observationTypedRefs, detailOptions)
            : safeRefs.length > 0
              ? await compactDetail(safeRefs, detailOptions)
              : await compactDetail(safeIds.map(id => ({ id, projectId: ctx.project.id })), detailOptions);
          formatted.push(
            result.documents.length > 0
              ? result.formatted
              : observationTypedRefs.length > 0
                ? `No memories found for refs: ${observationTypedRefs.join(', ')}`
                : safeRefs.length > 0
                  ? `No memories found for refs: ${safeRefs.map((ref) => `${ref.projectId ?? 'current'}#${ref.id}`).join(', ')}`
                  : `No memories found for IDs: ${safeIds.join(', ')}`,
          );
        }
      } catch (err) {
        return { content: [{ type: 'text' as const, text: err instanceof Error ? err.message : String(err) }], isError: true };
      }

      return {
        content: [
          {
            type: 'text' as const,
            text: formatted.length > 0
              ? formatted.join('\n\n')
              : safeTypedRefs.length > 0
                ? `No memories found for refs: ${safeTypedRefs.join(', ')}`
                : safeRefs.length > 0
                  ? `No memories found for refs: ${safeRefs.map((ref) => `${ref.projectId ?? 'current'}#${ref.id}`).join(', ')}`
                  : `No memories found for IDs: ${safeIds.join(', ')}`,
          },
        ],
      };
    },
  );

  /**
   * memorix_timeline — Deep retrieval: provenance-aware chronological expansion
   *
   * Natural follow-up after session L1 routing hints (hook traces) or L3
   * evidence pointers (git memory). Distinguishes explicit memory evolution,
   * hook activity traces, and git-backed facts via Src column when available.
   */
  registrar.registerTool(
    'memorix_timeline',
    {
      title: 'Memory Timeline',
      description:
        'Deep retrieval: expand chronological context around a specific observation — ' +
        'distinguishes explicit memory evolution, hook activity traces, and git-backed facts. ' +
        'Natural follow-up after session L1 routing hints (hook traces) or L3 evidence pointers (git memory).',
      inputSchema: {
        anchorId: z.number().describe('Observation ID to center the timeline on'),
        depthBefore: z.number().optional().describe('Number of observations before (default: 3)'),
        depthAfter: z.number().optional().describe('Number of observations after (default: 3)'),
      },
    },
    async ({ anchorId, depthBefore, depthAfter }) => {
      const safeAnchor = coerceNumber(anchorId, 0);
      const safeBefore = depthBefore != null ? coerceNumber(depthBefore, 3) : undefined;
      const safeAfter = depthAfter != null ? coerceNumber(depthAfter, 3) : undefined;
      const result = await compactTimeline(
        safeAnchor,
        ctx.project.id,
        safeBefore,
        safeAfter,
        getObservationReader(),
      );

      return {
        content: [
          {
            type: 'text' as const,
            text: result.formatted,
          },
        ],
      };
    },
  );

  /**
   * memorix_resolve — Mark memories as resolved/completed
   *
   * Prevents resolved memories from polluting future searches.
   * Default search only returns 'active' memories.
   */
  registrar.registerTool(
    'memorix_resolve',
    {
      title: 'Resolve Memories',
      description:
        'Mark observations as resolved (completed/no longer active). ' +
        'Resolved memories are hidden from default search but can still be found with status="all". ' +
        'Use this to mark completed tasks, fixed bugs, or outdated information so they don\'t pollute future context.',
      inputSchema: {
        ids: z.array(z.number()).describe('Observation IDs to mark as resolved'),
        status: z.enum(['resolved', 'archived']).optional().default('resolved').describe(
          'Target status: "resolved" (default, completed/done) or "archived" (permanently hidden)',
        ),
      },
    },
    async ({ ids, status }) => {
      const { resolveObservations } = await import('../../memory/observations.js');
      const safeIds = (Array.isArray(ids) ? ids : [ids]).map(id => coerceNumber(id, 0)).filter(id => id > 0);
      const reader = getObservationReader();
      const authorizedIds: number[] = [];
      const store = getObservationStore();
      for (const id of safeIds) {
        const observation = await store.getById(id);
        if (observation?.projectId === ctx.project.id && canManageObservation(observation, reader)) {
          authorizedIds.push(id);
        }
      }
      const result = await resolveObservations(authorizedIds, (status as 'resolved' | 'archived') ?? 'resolved');
      const deniedCount = safeIds.length - authorizedIds.length;

      const parts: string[] = [];
      if (result.resolved.length > 0) {
        parts.push(`[OK] Resolved ${result.resolved.length} observation(s): #${result.resolved.join(', #')}`);
      }
      if (result.notFound.length > 0) {
        parts.push(`[WARN] Not found: #${result.notFound.join(', #')}`);
      }
      if (deniedCount > 0) {
        parts.push(`[WARN] Skipped ${deniedCount} observation(s) outside this session's write scope.`);
      }
      parts.push('\nResolved memories are hidden from default search. Use status="all" to include them.');
      parts.push('[STATS] Run `memorix_retention` with `action: "report"` to check remaining cleanup status.');

      return {
        content: [{ type: 'text' as const, text: parts.join('\n') }],
      };
    },
  );

  registrar.registerTool(
    'memorix_evidence',
    {
      title: 'Evidence Cards',
      description:
        'Inspect the bounded, project-scoped provenance cards behind Memorix context. ' +
        'Use list for a compact index, get/events for one source, sync to repair the projection, ' +
        'and stale when known source files changed. Cards expose sourceRef, locator, capturedHash, and freshness.',
      inputSchema: {
        action: z.enum(['list', 'get', 'sync', 'stale', 'events']).describe('Evidence operation'),
        candidateKind: z.enum(['observation', 'code', 'git', 'test', 'document', 'workflow', 'graph']).optional().default('observation'),
        candidateId: z.string().optional().describe('Candidate id, usually an observation id'),
        query: z.string().optional().describe('Optional title/source query for list'),
        paths: z.array(z.string()).max(200).optional().describe('Changed source paths for stale'),
        reason: z.string().max(500).optional().describe('Why evidence became stale'),
        limit: z.number().int().positive().max(100).optional().default(20),
      },
    },
    async ({ action, candidateKind, candidateId, query, paths, reason, limit }) => {
      const unresolved = requireResolvedProject('inspect evidence cards for the current project');
      if (unresolved) return unresolved;
      const cards = new EvidenceCardStore();
      await cards.init(ctx.projectDir);
      if (action === 'sync') {
        const result = await cards.syncProject(getObservationStore(), ctx.project.id, limit ?? 20);
        return { content: [{ type: 'text' as const, text: JSON.stringify({ projectId: ctx.project.id, ...result }, null, 2) }] };
      }
      if (action === 'stale') {
        const changed = cards.markStaleForPaths(ctx.project.id, paths ?? [], reason ?? 'source file changed');
        return { content: [{ type: 'text' as const, text: JSON.stringify({ projectId: ctx.project.id, staleMarked: changed, paths: paths ?? [] }, null, 2) }] };
      }
      if (action === 'get') {
        if (!candidateId?.trim()) return { content: [{ type: 'text' as const, text: 'candidateId is required for evidence get.' }], isError: true };
        const card = cards.get(ctx.project.id, candidateKind ?? 'observation', candidateId.trim());
        if (!card) return { content: [{ type: 'text' as const, text: 'Evidence card not found.' }], isError: true };
        return { content: [{ type: 'text' as const, text: JSON.stringify({ card, events: cards.listEvents(card.id), projectId: ctx.project.id }, null, 2) }] };
      }
      if (action === 'events') {
        if (!candidateId?.trim()) return { content: [{ type: 'text' as const, text: 'candidateId is required for evidence events.' }], isError: true };
        const card = cards.get(ctx.project.id, candidateKind ?? 'observation', candidateId.trim());
        if (!card) return { content: [{ type: 'text' as const, text: 'Evidence card not found.' }], isError: true };
        return { content: [{ type: 'text' as const, text: JSON.stringify(cards.listEvents(card.id, limit), null, 2) }] };
      }
      const needle = query?.trim().toLowerCase();
      const listed = cards.list(ctx.project.id, { limit: Math.max(limit ?? 20, 100) })
        .filter((card) => !needle || [card.title, card.summary, card.sourceRef, card.locator ?? ''].join(' ').toLowerCase().includes(needle))
        .slice(0, limit ?? 20);
      return { content: [{ type: 'text' as const, text: JSON.stringify({ projectId: ctx.project.id, cards: listed }, null, 2) }] };
    },
  );

  registrar.registerTool(
    'memorix_feedback',
    {
      title: 'Memory Feedback',
      description:
        'Record or inspect auditable memory outcomes. Positive verification/use strengthens recall; correction, conflict, source change, or weaken lowers it. ' +
        'Use revoke with targetEventId to undo one prior signal without deleting audit history.',
      inputSchema: {
        action: z.enum(['record', 'show', 'audit']).describe('Feedback operation'),
        candidateKind: z.enum(['observation', 'claim', 'durable-memory', 'workflow']).optional().default('observation'),
        candidateId: z.string().describe('Candidate id or obs:<id>@<project> receipt for an observation'),
        signal: z.enum(['user-correction', 'verification-success', 'verification-failure', 'code-change', 'used', 'not-used', 'code-conflict', 'strengthen', 'weaken', 'revoke']).optional(),
        sourceRef: z.string().max(500).optional().describe('Source such as user:chat or test:run-42. Use a new run ID only for a fresh check of this candidate.'),
        actor: z.string().max(200).optional(),
        note: z.string().max(2_000).optional(),
        targetEventId: z.string().optional().describe('Existing event id when action=record and signal=revoke'),
        limit: z.number().int().positive().max(200).optional().default(100),
      },
    },
    async ({ action, candidateKind, candidateId, signal, sourceRef, actor, note, targetEventId, limit }) => {
      const unresolved = requireResolvedProject('record memory feedback for the current project');
      if (unresolved) return unresolved;
      const feedback = new MemoryFeedbackStore();
      await feedback.init(ctx.projectDir);
      const kind = candidateKind ?? 'observation';
      if (action === 'show' || action === 'audit') {
        try {
          const result = action === 'show' ? feedback.describe(ctx.project.id, kind, candidateId, ctx.project.rootPath)
            : feedback.audit(ctx.project.id, kind, candidateId, limit);
          return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
        } catch (error) {
          return { content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
        }
      }
      if (!signal || !sourceRef?.trim()) {
        return { content: [{ type: 'text' as const, text: 'record requires signal and sourceRef.' }], isError: true };
      }
      try {
        const result = feedback.record({
          projectId: ctx.project.id,
          candidateKind: kind,
          candidateId,
          signal,
          sourceRef,
          ...(actor || ctx.currentAgentId ? { actor: actor ?? ctx.currentAgentId } : {}),
          ...(note ? { note } : {}),
          ...(targetEventId ? { targetEventId } : {}),
        });
        return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        return { content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    },
  );
}
