import path from 'node:path';
import { remoteReadConfigured } from '../invocation.js';
import { readTopicDetail, validateTopicKey } from '../../memory/topic-detail.js';
import { sanitizeCredentials } from '../../memory/secret-filter.js';
import type { IndexEntry, Observation, ObservationReader } from '../../types.js';
import { defineCommand } from 'citty';
import { remoteClientSelected } from '../invocation.js';
import { compactDetail, compactSearch, compactTimeline } from '../../compact/engine.js';
import { searchHookCaptures } from '../../compact/captures.js';
import { resolveAliases } from '../../project/aliases.js';
import { resolveObservations, storeObservation, suggestTopicKey } from '../../memory/observations.js';
import { listObservationRevisions } from '../../memory/observation-history.js';
import { formatGraphContextPrompt } from '../../memory/graph-context.js';
import { remoteProfileSelected } from '../invocation.js';
import { readProjectGraphContext } from '../../memory/project-graph-context.js';
import { applyDeduplicationPlan, planMemoryDeduplication } from '../../memory/deduplication.js';
import { canManageObservation, filterReadableObservations, resolveObservationVisibility } from '../../memory/visibility.js';
import { getObservationStore } from '../../store/obs-store.js';
import {
  asStringArg,
  coerceObservationStatus,
  coerceObservationType,
  coerceRetrievalQuality,
  emitError,
  emitResult,
  getCliReadContext,
  getCliProjectContext,
  lastStringArg,
  parseCsvList,
  parsePositiveInt,
  resolveCliWriteScope,
} from './operator-shared.js';

export default defineCommand({
  meta: {
    name: 'memory',
    description: 'Inspect and manage observations from the operator CLI',
  },
  args: {
    query: { type: 'string', description: 'Search query' },
    'include-details': { type: 'boolean', description: 'Include readable observation documents in search JSON' },
    maxTokens: { type: 'string', description: 'Maximum transfer text tokens (1-600)' },
    includePortable: { type: 'boolean', description: 'Include approved owner procedures in transfer results' },
    text: { type: 'string', description: 'Narrative text for memory store' },
    title: { type: 'string', description: 'Observation title' },
    entity: { type: 'string', description: 'Entity name for the observation' },
    type: { type: 'string', description: 'Observation type' },
    facts: { type: 'string', description: 'Comma-separated facts' },
    files: { type: 'string', description: 'Comma-separated file list' },
    concepts: { type: 'string', description: 'Comma-separated concept list' },
    visibility: { type: 'string', description: 'Memory visibility: project (default), personal, or team' },
    ids: { type: 'string', description: 'Comma-separated observation IDs' },
    id: { type: 'string', description: 'Single observation ID' },
    revision: { type: 'string', description: 'Observation revision to restore' },
    'expected-revision': { type: 'string', description: 'Remote write precondition (0 for a new topic)' },
    status: { type: 'string', description: 'Resolved or archived' },
    topicKey: { type: 'string', description: 'Stable project key for store or exact detail lookup' },
    action: { type: 'string', description: 'Secondary action for advanced memory commands' },
    limit: { type: 'string', description: 'Limit for search/recent output' },
    quality: { type: 'string', description: 'Retrieval profile: fast, balanced (default), or thorough' },
    retrieval: { type: 'string', description: 'Remote search only: keyword, vector, or hybrid' },
    graphLimit: { type: 'string', description: 'Limit for graph-context output' },
    graphQuery: { type: 'string', description: 'Query for graph-context packet' },
    format: { type: 'string', description: 'Output format for graph-context: summary or prompt' },
    before: { type: 'string', description: 'Timeline depth before anchor' },
    after: { type: 'string', description: 'Timeline depth after anchor' },
    threshold: { type: 'string', description: 'Similarity threshold for consolidate' },
    dryRun: { type: 'boolean', description: 'Preview changes without mutating data' },
    'dry-run': { type: 'boolean', description: 'Kebab-case alias for --dryRun' },
    trigger: { type: 'string', description: 'Custom trigger text for promoted mini-skills' },
    instruction: { type: 'string', description: 'Custom instruction for promoted mini-skills' },
    tags: { type: 'string', description: 'Comma-separated extra tags for promoted mini-skills' },
    skillId: { type: 'string', description: 'Mini-skill ID for list/delete actions' },
    kind: { type: 'string', description: 'Long-term memory kind: episodic, semantic, or procedural' },
    scope: { type: 'string', description: 'Long-term memory scope: project, user, or team' },
    portability: { type: 'string', description: 'Long-term memory portability: project-bound or portable' },
    applicability: { type: 'string', description: 'When a long-term memory applies' },
    fromObservation: { type: 'string', description: 'Observation ID to promote into long-term memory' },
    supersededBy: { type: 'string', description: 'Qualified or approved long-term memory that replaces the current record' },
    'superseded-by': { type: 'string', description: 'Kebab-case alias for --supersededBy' },
    reason: { type: 'string', description: 'Evidence review reason for qualify, approve, or archive' },
    all: { type: 'boolean', description: 'Include archived and superseded long-term memories in list output' },
    out: { type: 'string', description: 'Output directory for Markdown projection (default: <projectRoot>/.memorix/projection)' },
    includeInactive: { type: 'boolean', description: 'Include resolved, archived, and superseded records in Markdown projection' },
    'include-inactive': { type: 'boolean', description: 'Kebab-case alias for --includeInactive' },
    includeCaptures: { type: 'boolean', description: 'Include unreviewed automatic hook captures in search and detail' },
    'include-captures': { type: 'boolean', description: 'Kebab-case alias for --includeCaptures' },
    json: { type: 'boolean', description: 'Emit machine-readable JSON output' },
  },
  run: async ({ args, rawArgs }) => {
    if (remoteProfileSelected() && rawArgs?.[0] === 'long-term') {
      const json = rawArgs.some(arg => ['--briefJson', '--brief-json', '--json'].includes(arg));
      try {
        const { runPersonalCli } = await import('../remote-personal.js');
        await runPersonalCli(rawArgs.slice(1), json);
      } catch (error) {
        emitError(error instanceof Error ? error.message : 'Personal memory unavailable.', json);
      }
      return;
    }
    const action = (args._ as string[])?.[0] || '';
    const positional = ((args._ as string[]) ?? []).slice(1);
    if (remoteClientSelected() && ['store', 'resolve', 'archive'].includes(action)) {
      try {
        const { remoteWrite } = await import('../remote-write.js');
        await remoteWrite(action, args, positional);
      } catch (error) {
        emitError(error instanceof Error ? error.message : 'Remote write failed.', !!args.json);
      }
      return;
    }
    const longTermAction = action === 'long-term'
      ? (positional[0] || asStringArg(args.action) || 'list').trim().toLowerCase()
      : undefined;
    // Partial configuration must fail closed before local identity, storage or embedding setup.
    if (remoteReadConfigured()) {
      try {
        const { runRemoteRead } = await import('../remote-read.js');
        const input = action === 'search' ? getStringArg(args.query, positional) : getIdArg(args, positional);
        await runRemoteRead(action, args, input ?? '', !!args.json);
      } catch (error) {
        emitError(error instanceof Error ? error.message : 'Remote memory read failed.', !!args.json);
      }
      return;
    }
    const asJson = !!args.json;
    const includeCaptures = Boolean(args.includeCaptures || args['include-captures']);

    try {
      if (args.retrieval != null) throw new Error('--retrieval requires a configured remote search endpoint.');
      const readOnlyActions = new Set(['', 'privacy', 'local', 'search', 'transfer', 'graph-context', 'recent', 'suggest-topic-key', 'detail', 'timeline', 'history', 'project-md', 'export-md']);
      if (remoteProfileSelected()) throw new Error('Unsupported remote operation. Local access is disabled.');
      const needsSearchIndex = action === 'search' || (action === 'detail' && args.topicKey == null) || action === 'timeline';
      const longTermReadOnly = longTermAction === 'list' || longTermAction === 'show';
      if (remoteClientSelected()) throw new Error('Unsupported remote operation. Local access is disabled.');
      if (args['expected-revision'] != null) throw new Error('--expected-revision requires a remote writer.');
      const context = readOnlyActions.has(action) || longTermReadOnly
        ? await getCliReadContext({ searchIndex: needsSearchIndex })
        : await getCliProjectContext({ searchIndex: true });
      const { project, dataDir, reader, identity } = context;

      switch (action) {
        case 'privacy': {
          const { privacyPanel } = await import('./memory-privacy.js');
          await privacyPanel(dataDir, project.rootPath, asJson);
          return;
        }
        case 'local': {
          const { manageLocalContext } = await import('../../memory/local-context.js');
          const op = positional[0] || 'list';
          const note = op === 'set' || op === 'edit' ? await readPipedText() : '';
          const result = await manageLocalContext(dataDir, project.rootPath, op, positional[1], note);
          emitResult({ result }, JSON.stringify(result, null, 2), asJson);
          return;
        }
        case 'learn': {
          if (args.visibility != null) throw new Error('Repair receipts are project-scoped.');
          const input = await readPipedText();
          const { formRepairExperience } = await import('../../memory/repair-experience.js');
          const { MemoryFeedbackStore } = await import('../../memory/feedback.js');
          let receipt: unknown;
          try { receipt = JSON.parse(input.trim()); } catch { throw new Error('Expected JSON on stdin.'); }
          const { sourceRef, ...experience } = formRepairExperience(receipt);
          const prior = await getObservationStore().findByTopicKey(project.id, experience.topicKey);
          if (prior && (prior.projectId !== project.id || prior.status !== 'active' || prior.supersededBy != null ||
              resolveObservationVisibility(prior) !== 'project' || !canManageObservation(prior, reader) ||
              prior.type !== 'problem-solution' || prior.title !== experience.title || prior.entityName !== experience.entityName ||
              prior.narrative !== experience.narrative || JSON.stringify(prior.facts) !== JSON.stringify(experience.facts))) {
            throw new Error('This run pair already has a different or retired record. Use fresh test runs.');
          }
          const observation = prior ?? (await storeObservation({
            ...experience, projectId: project.id, source: 'manual', type: 'problem-solution',
            ...resolveCliWriteScope({ reader, identity }, 'project'),
          })).observation;
          const feedback = new MemoryFeedbackStore();
          await feedback.init(dataDir);
          const id = String(observation.id);
          const current = feedback.getState(project.id, 'observation', id);
          const state = current.audit.some(event => event.sourceRef === sourceRef) ? current :
            feedback.record({ projectId: project.id, candidateKind: 'observation',
              candidateId: id, signal: 'verification-success', sourceRef }).state;
          emitResult({ project, id, experience: state.experience }, 'Repair #' + id + ' · ' + state.experience.stage, asJson);
          return;
        }
        case 'transfer': {
          const query = getStringArg(args.query as string | undefined, positional);
          if (!query) {
            emitError('query is required for "memorix memory transfer"', asJson);
            return;
          }
          const maxTokens = args.maxTokens === undefined ? undefined : Number(args.maxTokens);
          if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 600)) {
            emitError('Use --max-tokens with a whole number between 1 and 600.', asJson);
            return;
          }
          const { prepareTransfer } = await import('../../memory/experience-transfer.js');
          const read = await prepareTransfer({ dataDir, projectId: project.id, projectRoot: project.rootPath,
            includePortable: args.includePortable === true });
          const result = read(query, { maxTokens, limit: parsePositiveInt(args.limit as string | undefined, 3) });
          emitResult({ project, ...result }, result.formatted, asJson);
          return;
        }
        case 'search': {
          const includeDetails = args['include-details'] === true;
          if (includeDetails && !asJson) {
            emitError('--include-details requires --json');
            return;
          }
          const query = getStringArg(args.query as string | undefined, positional);
          if (!query) {
            emitError('query is required for "memorix memory search"', asJson);
            return;
          }
          const limit = parsePositiveInt(args.limit as string | undefined, 10);
          const quality = coerceRetrievalQuality(args.quality as string | undefined);
          const status = args.status ? coerceObservationStatus(args.status) : undefined;
          const result = await compactSearch({
            query,
            limit,
            quality,
            projectId: project.id,
            reader,
            ...(status ? { status } : {}),
          }, 'cli');
          const output = { project, entries: result.entries, retrieval: result.receipt };
          const details = includeDetails ? { documents: await searchDocuments(result.entries, project.id, reader) } : {};
          if (includeCaptures) {
            const captures = await searchHookCaptures({ query, limit, projectId: project.id, status }, 'cli');
            emitResult(
              { ...output, ...details, captures: captures.entries },
              `${result.formatted}\n\n${captures.formatted}`,
              asJson,
            );
            return;
          }
          emitResult({ ...output, ...details }, result.formatted, asJson);
          return;
        }

        case 'graph-context': {
          const query =
            getStringArg(args.graphQuery as string | undefined, []) ||
            getStringArg(args.query as string | undefined, positional);
          if (!query) {
            emitError('query is required for "memorix memory graph-context"', asJson);
            return;
          }
          const packet = await readProjectGraphContext({
            projectId: project.id, rootPath: project.rootPath,
            dataDir, reader,
            query,
            limit: parsePositiveInt(args.graphLimit as string | undefined, 5),
          });
          const format = asStringArg(args.format)?.toLowerCase();
          const formatted = format === 'prompt'
            ? formatGraphContextPrompt(packet)
            : [
                `Graph context packet for ${project.name}`,
                `- ${packet.summary}`,
                '',
                ...packet.entities.map((entity) => `* ${entity.name} (#${entity.observationIds.join(', #')})`),
              ].join('\n');
          emitResult(
            { project, packet },
            formatted,
            asJson,
          );
          return;
        }

        case 'recent': {
          const limit = parsePositiveInt(args.limit as string | undefined, 10);
          const store = getObservationStore();
          const observations: Observation[] = [];
          const pageSize = Math.min(256, Math.max(32, limit));
          for (let offset = 0; observations.length < limit; offset += pageSize) {
            const page = await store.loadByProject(project.id, {
              status: 'active', newestFirst: true, limit: pageSize, offset,
            });
            observations.push(...filterReadableObservations(page, reader).slice(0, limit - observations.length));
            if (page.length < pageSize) break;
          }
          emitResult(
            { project, observations },
            observations.length === 0
              ? 'No active observations.'
              : observations.map((obs) => `- #${obs.id} ${obs.title}`).join('\n'),
            asJson,
          );
          return;
        }

        case 'store': {
          const narrative = getStringArg(args.text as string | undefined, positional);
          if (!narrative) {
            emitError('text is required for "memorix memory store"', asJson);
            return;
          }
          const title = sanitizeCredentials(asStringArg(args.title) || sanitizeCredentials(narrative).slice(0, 80));
          const type = coerceObservationType(args.type as string | undefined);
          const topicKey = args.topicKey != null
            ? validateTopicKey(asStringArg(args.topicKey) ?? '')
            : suggestTopicKey(type, title) || undefined;
          const writeScope = resolveCliWriteScope(
            { reader, identity },
            args.visibility as string | undefined,
          );
          const result = await storeObservation({
            entityName: asStringArg(args.entity) || 'general',
            type,
            title,
            narrative,
            facts: parseCsvList(args.facts as string | undefined),
            filesModified: parseCsvList(args.files as string | undefined),
            concepts: parseCsvList(args.concepts as string | undefined),
            projectId: project.id,
            topicKey,
            source: 'manual',
            ...writeScope,
            // Absence means preserve the current ACL on update. Inserts default to project.
            visibility: args.visibility == null ? undefined : writeScope.visibility,
          });
          emitResult(
            { project, observation: result.observation, upserted: result.upserted, restoredFrom: result.restoredFrom },
            `${result.upserted ? 'Updated' : 'Stored'} observation #${result.observation.id}${result.restoredFrom ? ` (restored from ${result.restoredFrom})` : ''}: ${result.observation.title}`,
            asJson,
          );
          return;
        }

        case 'suggest-topic-key': {
          const type = coerceObservationType(args.type as string | undefined);
          const title = asStringArg(args.title);
          if (!title) {
            emitError('title is required for "memorix memory suggest-topic-key"', asJson);
            return;
          }
          const key = suggestTopicKey(type, title);
          if (!key) {
            emitError('Could not suggest a stable topic key for the provided title', asJson);
            return;
          }
          emitResult({ project, type, title, topicKey: key }, `Suggested topic key: ${key}`, asJson);
          return;
        }

        case 'detail': {
          if (args.topicKey != null) {
            if (getIdArg(args, positional)) throw new Error('Use either --topic-key or observation IDs.');
            const topic = await readTopicDetail(project.id, asStringArg(args.topicKey) ?? '', reader);
            if (!topic) {
              emitError('No readable active memory found for this topic.', asJson);
              return;
            }
            emitResult({ project, documents: [topic.document] }, topic.formatted, asJson);
            return;
          }
          const refs = parseCsvList(getIdArg(args, positional));
          if (refs.length === 0) {
            emitError('Provide --id <n>, --ids 1,2,3, or typed refs like obs:42@org/project for "memorix memory detail"', asJson);
            return;
          }
          const scopedRefs = refs.map((ref) => {
            const numericId = Number.parseInt(ref, 10);
            return Number.isFinite(numericId) && String(numericId) === ref.trim()
              ? `obs:${numericId}@${project.id}`
              : ref;
          });
          const result = await compactDetail(scopedRefs, {
            reader,
            ...(includeCaptures
              ? { captureProjectIds: await resolveAliases(project.id).catch(() => [project.id]) }
              : {}),
          });
          if (scopedRefs.length === 1 && result.documents.length === 0) {
            emitError(`No readable memory found for ${scopedRefs[0]}.`, asJson);
            return;
          }
          emitResult({ project, documents: result.documents }, result.formatted, asJson);
          return;
        }

        case 'timeline': {
          const rawId = (args.id as string | undefined) || positional[0] || '';
          let id: number;
          try {
            id = parseObservationId(rawId);
          } catch {
            emitError('Provide --id <n> for "memorix memory timeline"', asJson);
            return;
          }
          const result = await compactTimeline(
            id,
            project.id,
            parsePositiveInt(args.before as string | undefined, 3),
            parsePositiveInt(args.after as string | undefined, 3),
            reader,
            'cli',
          );
          if (!result.timeline.anchorEntry) {
            emitError(`Observation #${id} was not found.`, asJson);
            return;
          }
          emitResult({ project, timeline: result.timeline }, result.formatted, asJson);
          return;
        }

        case 'history': {
          let id: number;
          try {
            id = parseObservationId(args.id ?? positional[0]);
          } catch {
            emitError('Provide --id <n> for "memorix memory history"', asJson);
            return;
          }
          const revisions = listObservationRevisions({ dataDir, projectId: project.id, observationId: id, reader });
          if (revisions.length === 0) {
            emitError(`No readable topic-key history found for observation #${id}.`, asJson);
            return;
          }
          emitResult(
            { project, revisions },
            revisions.map((revision, index) =>
              `- r${revision.revision}${index === revisions.length - 1 ? ' (current)' : ''} ${revision.revisionAt} ${revision.title}`,
            ).join('\n'),
            asJson,
          );
          return;
        }

        case 'restore': {
          let id: number;
          let revisionNumber: number;
          try {
            id = parseObservationId(args.id ?? positional[0]);
            revisionNumber = parseObservationId(args.revision);
          } catch {
            emitError('Provide --id <n> and --revision <n> for "memorix memory restore"', asJson);
            return;
          }
          const current = await getObservationStore().getById(id);
          if (!current || current.projectId !== project.id || !current.topicKey || !canManageObservation(current, reader)) {
            emitError('Observation revision was not found or is outside the active write scope.', asJson);
            return;
          }
          const revisions = listObservationRevisions({ dataDir, projectId: project.id, observationId: id, reader });
          const revision = revisions.find((item) => item.revision === revisionNumber);
          if (!revision || revision.topicKey !== current.topicKey
            || revisionNumber === (current.revisionCount ?? 1)) {
            emitError('Choose a readable earlier revision for the current topic.', asJson);
            return;
          }
          const result = await storeObservation({
            entityName: current.entityName,
            type: current.type,
            title: revision.title,
            narrative: revision.narrative,
            facts: revision.facts,
            filesModified: revision.filesModified,
            concepts: revision.concepts,
            projectId: project.id,
            topicKey: current.topicKey,
            source: 'manual',
            visibilityReader: reader,
            expectedTopic: current,
            sessionId: current.sessionId,
            progress: current.progress,
            attachments: current.attachments,
            validFrom: current.validFrom,
            validUntil: current.validUntil,
          });
          emitResult(
            { project, observation: result.observation, restoredRevision: revisionNumber, upserted: result.upserted },
            `Restored revision ${revisionNumber} as revision ${result.observation.revisionCount ?? 1} for observation #${id}.`,
            asJson,
          );
          return;
        }

        case 'resolve': {
          const ids = parseObservationIds(getIdArg(args, positional));
          if (ids.length === 0) {
            emitError('Provide --id <n> or --ids 1,2,3 for "memorix memory resolve"', asJson);
            return;
          }
          const status = coerceObservationStatus(args.status as string | undefined);
          const store = getObservationStore();
          const authorizedIds: number[] = [];
          for (const id of ids) {
            const observation = await store.getById(id);
            if (observation?.projectId === project.id && canManageObservation(observation, reader)) {
              authorizedIds.push(id);
            }
          }
          if (authorizedIds.length === 0) {
            emitError('No requested observations are manageable with the active CLI scope.', asJson);
            return;
          }
          const dryRun = !!args.dryRun || !!args['dry-run'];
          if (dryRun) {
            const unavailableIds = ids.filter((id) => !authorizedIds.includes(id));
            emitResult(
              { project, dryRun: true, status, wouldResolve: authorizedIds, unavailableIds },
              `Would resolve ${authorizedIds.length} observation(s) to ${status}${unavailableIds.length > 0 ? `; unavailable: ${unavailableIds.join(', ')}` : ''}`,
              asJson,
            );
            return;
          }
          const result = await resolveObservations(authorizedIds, status);
          emitResult(
            { project, result, status },
            `Resolved ${result.resolved.length} observation(s) to ${status}${result.notFound.length > 0 ? `; not found: ${result.notFound.join(', ')}` : ''}`,
            asJson,
          );
          return;
        }

        case 'deduplicate': {
          const query = asStringArg(args.query);
          const dryRun = !!args.dryRun || !!args['dry-run'];
          const { initLLM, isLLMEnabled } = await import('../../llm/provider.js');
          initLLM({ scope: 'memory', projectRoot: project.rootPath });
          if (!isLLMEnabled()) {
            emitResult(
              { project, available: false, usedLLM: false },
              'LLM not configured. Configure [memory.llm] in ~/.memorix/config.toml or set MEMORIX_LLM_API_KEY to enable intelligent dedup.\n\nTip: use `memorix memory consolidate --action preview` for similarity-based consolidation without LLM.',
              asJson,
            );
            return;
          }

          const allObs = filterReadableObservations(
            await getObservationStore().loadByProject(project.id, { status: 'active' }),
            reader,
          ).filter((observation) => canManageObservation(observation, reader));

          if (allObs.length < 2) {
            emitResult({ project, actions: [], resolved: [] }, 'Not enough active memories to deduplicate.', asJson);
            return;
          }

          let candidates = allObs;
          if (query) {
            const searchResult = await compactSearch({ query, limit: 20, projectId: project.id, status: 'active', reader });
            const ids = new Set(searchResult.entries.map((entry) => entry.id));
            candidates = allObs.filter((obs) => ids.has(obs.id));
          } else {
            candidates = allObs.slice(-20);
          }

          const plan = await planMemoryDeduplication(candidates);
          const actionLines = plan.actions.map((item) =>
            `Resolve #${item.resolveId} "${item.resolveTitle}"; keep #${item.keepId} "${item.keepTitle}" (${item.reason})`,
          );

          if (dryRun || plan.resolveIds.length === 0) {
            emitResult(
              { project, plan, resolved: [], dryRun: true },
              actionLines.length === 0 ? 'No duplicate candidates found.' : actionLines.join('\n'),
              asJson,
            );
            return;
          }

          const result = await applyDeduplicationPlan(getObservationStore(), project.id, plan.resolveIds, reader);
          emitResult(
            { project, plan, resolved: result.resolved, skipped: result.skipped, dryRun: false },
            `Resolved ${result.resolved.length} duplicate observation(s).`,
            asJson,
          );
          return;
        }

        case 'consolidate': {
          const consolidationAction = (args.action as string | undefined) || 'preview';
          const threshold = args.threshold == null ? undefined : Number(args.threshold);
          const { findConsolidationCandidates, executeConsolidation } = await import('../../memory/consolidation.js');

          if (consolidationAction === 'preview') {
            const clusters = await findConsolidationCandidates(project.rootPath, project.id, { threshold });
            emitResult(
              { project, clusters, action: consolidationAction },
              clusters.length === 0
                ? 'No consolidation candidates found.'
                : clusters
                    .map((cluster, index) => `- Cluster ${index + 1}: ${cluster.ids.length} observation(s) for ${cluster.entityName}`)
                    .join('\n'),
              asJson,
            );
            return;
          }

          if (consolidationAction === 'execute') {
            const result = await executeConsolidation(project.rootPath, project.id, { threshold });
            emitResult(
              { project, action: consolidationAction, ...result },
              result.clustersFound === 0
                ? 'No consolidation candidates found.'
                : `Merged ${result.observationsMerged} observation(s) across ${result.clustersFound} cluster(s).`,
              asJson,
            );
            return;
          }

          emitError('action must be preview or execute for "memorix memory consolidate"', asJson);
          return;
        }

        case 'promote': {
          const promoteAction = (args.action as string | undefined) || 'promote';
          const { promoteToMiniSkill, loadAllMiniSkills, deleteMiniSkill } = await import('../../skills/mini-skills.js');
          const { initMiniSkillStore } = await import('../../store/mini-skill-store.js');
          await initMiniSkillStore(dataDir);

          if (promoteAction === 'list') {
            const skills = await loadAllMiniSkills(project.rootPath);
            emitResult(
              { project, skills, action: promoteAction },
              skills.length === 0 ? 'No mini-skills found.' : skills.map((skill) => `- #${skill.id} ${skill.title}`).join('\n'),
              asJson,
            );
            return;
          }

          if (promoteAction === 'delete') {
            const skillId = Number.parseInt((args.skillId as string | undefined) || '', 10);
            if (!Number.isFinite(skillId)) {
              emitError('skillId is required for "memorix memory promote --action delete"', asJson);
              return;
            }
            const deleted = await deleteMiniSkill(project.rootPath, skillId);
            if (!deleted) {
              emitError(`Mini-skill #${skillId} not found`, asJson);
              return;
            }
            emitResult({ project, skillId, deleted: true }, `Deleted mini-skill #${skillId}.`, asJson);
            return;
          }

          const ids = parseObservationIds(getIdArg(args, positional));
          if (ids.length === 0) {
            emitError('Provide --id <n> or --ids 1,2,3 for "memorix memory promote"', asJson);
            return;
          }
          const store = getObservationStore();
          const observations = (await Promise.all([...new Set(ids)].map((id) => store.getById(id))))
            .filter((row): row is NonNullable<typeof row> => Boolean(row));
          const matched = filterReadableObservations(
            observations.filter((obs) => obs.projectId === project.id),
            reader,
          ).filter((observation) => resolveObservationVisibility(observation) === 'project');
          if (matched.length === 0) {
            emitError(`No project-visible observations found for IDs: ${ids.join(', ')}. Private and team records cannot be promoted into shared skills.`, asJson);
            return;
          }
          const skill = await promoteToMiniSkill(project.rootPath, project.id, matched, {
            trigger: args.trigger as string | undefined,
            instruction: args.instruction as string | undefined,
            tags: parseCsvList(args.tags as string | undefined),
          });
          emitResult(
            { project, action: promoteAction, skill, sourceObservationIds: matched.map((obs) => obs.id) },
            `Created mini-skill #${skill.id}: ${skill.title}`,
            asJson,
          );
          return;
        }

        case 'long-term': {
          const resolvedLongTermAction = longTermAction ?? 'list';
          const longTermPositional = positional.slice(1);
          const {
            archiveLongTermMemory,
            approveLongTermMemory,
            createManualLongTermMemory,
            getLongTermMemoryDetail,
            listLongTermMemories,
            maybeAutoQualifyLongTermMemory,
            promoteObservationToLongTermMemory,
            qualifyLongTermMemory,
            supersedeLongTermMemory,
          } = await import('../../memory/long-term.js');
          const { resolveLocalMemoryOwner } = await import('../../memory/owner.js');
          const owner = await resolveLocalMemoryOwner(dataDir, { create: false });
          const longTermReader = {
            projectId: project.id,
            ...(owner ? { ownerId: owner.id } : {}),
            ...(reader.agentId ? { agentId: reader.agentId } : {}),
            ...(reader.isTeamMember ? { isTeamMember: true } : {}),
          };

          const sourceContext = { projectRoot: project.rootPath, reader: longTermReader };

          const memoryId = (): string => {
            const id = asStringArg(args.id)
              || asStringArg(args.fromObservation)
              || longTermPositional[0]?.trim();
            if (!id) throw new Error('long-term memory id is required.');
            return id;
          };
          const scope = () => longTermScope(args.scope as string | undefined);
          const kind = () => longTermKind(args.kind as string | undefined);
          const portability = () => longTermPortability(args.portability as string | undefined);
          const reason = () => requiredLongTermReason(args.reason as string | undefined);

          switch (resolvedLongTermAction) {
            case 'list': {
              const memories = await listLongTermMemories({
                dataDir,
                ...sourceContext,
                includeInactive: !!args.all,
                limit: parsePositiveInt(args.limit as string | undefined, 50),
              });
              emitResult(
                { project, memories },
                memories.length === 0
                  ? 'No long-term memories are visible in the active scope.'
                  : memories.map(item => `- ${item.memory.id} [${item.memory.state}/${item.memory.kind}/${item.memory.scope}] ${item.memory.title}`).join('\n'),
                asJson,
              );
              return;
            }

            case 'show': {
              const ref = memoryId();
              const id = ref.replace(/^durable:/i, '');
              const detail = await getLongTermMemoryDetail({ dataDir, id, activeOnly: ref !== id, ...sourceContext });
              emitResult(
                { project, ...detail },
                [
                  `${detail.memory.id} [${detail.memory.state}/${detail.memory.kind}/${detail.memory.scope}]`,
                  detail.memory.title,
                  ...(detail.memory.applicability ? ['Applies to: ' + detail.memory.applicability] : []),
                  detail.memory.content,
                  `Evidence: ${detail.evidence.length}`,
                  `Audit events: ${detail.events.length}`,
                ].join('\n'),
                asJson,
              );
              return;
            }

            case 'add': {
              const content = getStringArg(args.text as string | undefined, longTermPositional);
              if (!content) {
                emitError('text is required for "memorix memory long-term add"', asJson);
                return;
              }
              const result = await createManualLongTermMemory({
                dataDir,
                projectId: project.id,
                scope: scope(),
                kind: kind(),
                title: asStringArg(args.title) || content.slice(0, 100),
                content,
                facts: parseCsvList(args.facts as string | undefined),
                tags: parseCsvList(args.tags as string | undefined),
                applicability: asStringArg(args.applicability),
                portability: portability(),
                reader: longTermReader,
              });
              // Operator-written records carry their own source evidence.
              const qualified = await maybeAutoQualifyLongTermMemory({
                ...sourceContext,
                dataDir,
                id: result.memory.id,
                source: 'manual',
              });
              emitResult(
                { project, ...result, memory: qualified ?? result.memory },
                `Created long-term memory ${result.memory.id}.`,
                asJson,
              );
              return;
            }

            case 'promote': {
              const rawId = asStringArg(args.fromObservation)
                || asStringArg(args.id)
                || longTermPositional[0]?.trim();
              const observationId = Number.parseInt(rawId || '', 10);
              if (!Number.isFinite(observationId)) {
                emitError('fromObservation or id must be an observation ID for "memorix memory long-term promote"', asJson);
                return;
              }
              const candidate = await getObservationStore().getById(observationId);
              const observation = candidate?.projectId === project.id ? candidate : undefined;
              if (!observation || !canManageObservation(observation, reader)) {
                emitError('Observation was not found or is outside the active write scope.', asJson);
                return;
              }
              const result = await promoteObservationToLongTermMemory({
                projectRoot: project.rootPath,
                dataDir,
                observation,
                scope: scope(),
                kind: kind(),
                tags: parseCsvList(args.tags as string | undefined),
                applicability: asStringArg(args.applicability),
                reader: longTermReader,
              });
              // An explicit promote request carries its own source evidence.
              const qualified = await maybeAutoQualifyLongTermMemory({
                ...sourceContext,
                dataDir,
                id: result.memory.id,
                sourceDetail: 'explicit',
              });
              emitResult(
                { project, sourceObservationId: observation.id, ...result, memory: qualified ?? result.memory },
                result.created
                  ? `Promoted observation #${observation.id} to long-term memory ${result.memory.id}.`
                  : `Reused long-term memory ${result.memory.id} (${(qualified ?? result.memory).state}).`,
                asJson,
              );
              return;
            }

            case 'qualify': {
              await getLongTermMemoryDetail({ dataDir, id: memoryId(), ...sourceContext });
              const memory = await qualifyLongTermMemory({ dataDir, ...sourceContext, id: memoryId(), reason: reason() });
              emitResult({ project, memory }, `Qualified long-term memory ${memory.id}.`, asJson);
              return;
            }

            case 'approve': {
              await getLongTermMemoryDetail({ dataDir, id: memoryId(), ...sourceContext });
              const memory = await approveLongTermMemory({ dataDir, ...sourceContext, id: memoryId(), reason: reason() });
              emitResult({ project, memory }, `Approved long-term memory ${memory.id}.`, asJson);
              return;
            }

            case 'archive': {
              await getLongTermMemoryDetail({ dataDir, id: memoryId(), ...sourceContext });
              const memory = await archiveLongTermMemory({ dataDir, id: memoryId(), reason: reason() });
              emitResult({ project, memory }, `Archived long-term memory ${memory.id}.`, asJson);
              return;
            }

            case 'supersede': {
              const supersededBy = asStringArg(args.supersededBy)
                || asStringArg(args['superseded-by']);
              if (!supersededBy) {
                emitError('supersededBy is required for "memorix memory long-term supersede"', asJson);
                return;
              }
              await getLongTermMemoryDetail({ dataDir, id: memoryId(), ...sourceContext });
              await getLongTermMemoryDetail({ dataDir, id: supersededBy, ...sourceContext });
              const memory = await supersedeLongTermMemory({
                ...sourceContext,
                dataDir,
                id: memoryId(),
                supersededBy,
                reason: reason(),
              });
              emitResult({ project, memory }, `Superseded long-term memory ${memory.id} with ${supersededBy}.`, asJson);
              return;
            }

            default:
              emitError('long-term action must be list, show, add, promote, qualify, approve, archive, or supersede.', asJson);
          }
          return;
        }

        case 'project-md':
        case 'export-md': {
          const { projectMemoryToMarkdown } = await import('../../memory/markdown-projection.js');
          const outArg = asStringArg(args.out) || positional[0]?.trim();
          const outDir = outArg
            ? path.resolve(outArg)
            : path.join(project.rootPath, '.memorix', 'projection');
          const includeInactive = Boolean(args.includeInactive || args['include-inactive'] || args.all);
          const dryRun = Boolean(args.dryRun || args['dry-run']);
          const observations = await getObservationStore().loadByProject(project.id);
          const result = await projectMemoryToMarkdown({
            projectRoot: project.rootPath,
            projectId: project.id,
            dataDir,
            outDir,
            observations,
            reader,
            includeInactive,
            dryRun,
          });
          const summary = [
            `${dryRun ? '[dry-run] ' : ''}Markdown projection for ${project.id} -> ${result.outDir}`,
            `Files: ${result.stats.totalFiles} (created: ${result.created.length}, updated: ${result.updated.length}, unchanged: ${result.unchanged.length}, removed: ${result.removed.length})`,
            `Records: ${result.stats.observations} observations, ${result.stats.longTermMemories} long-term memories, ${result.stats.entities} entities`,
          ].join('\n');
          emitResult({ project, ...result }, summary, asJson);
          return;
        }

        default:
          if (!action) {
            printMemoryUsage();
            return;
          }
          if (!asJson) printMemoryUsage();
          emitError(`Unknown memory action "${action}".`, asJson);
      }
    } catch (error) {
      emitError(error instanceof Error ? error.message : String(error), asJson);
    } finally {
      if (action === 'search') {
        const { flushPendingApiEmbeddingCache } = await import('../../embedding/api-provider.js');
        await flushPendingApiEmbeddingCache();
      }
    }
  },
});

async function searchDocuments(entries: IndexEntry[], projectId: string, reader: ObservationReader) {
  // A mini-skill can share its numeric ID with an unrelated observation.
  const refs = entries
    .filter(entry => entry.documentType !== 'mini-skill')
    .map(entry => ({ id: entry.id, projectId: entry.projectId ?? projectId }));
  const details = refs.length ? (await compactDetail(refs, { reader })).documents : [];
  // An index fallback may resolve a numeric ID in a different project.
  const byRef = new Map(details.map(doc => [`${doc.projectId}:${doc.observationId}`, doc]));
  return refs.flatMap(ref => byRef.get(`${ref.projectId}:${ref.id}`) ?? []);
}

/**
 * Read a free-text citty named argument with positional fallback.
 *
 * Named values may be arrays: citty accumulates repeated flags and Windows
 * shells can split one long quoted argument into argv fragments that
 * re-introduce the flag mid-value (issue #194). Joining array fragments
 * preserves the original text instead of throwing on `.trim()`.
 */
function getStringArg(named: unknown, positional: string[]): string | undefined {
  const value = asStringArg(named) || positional.join(' ').trim();
  return value || undefined;
}

function getIdArg(args: Record<string, unknown>, positional: string[]): string {
  return (
    lastStringArg(args.ids) ||
    lastStringArg(args.id) ||
    positional.join(',')
  );
}

function parseObservationId(value: unknown): number {
  const normalized = (asStringArg(value) ?? '').trim();
  if (!/^[1-9]\d*$/.test(normalized)) {
    throw new Error(`Invalid observation ID: ${String(value ?? '')}`);
  }
  const id = Number(normalized);
  if (!Number.isSafeInteger(id)) throw new Error(`Invalid observation ID: ${String(value ?? '')}`);
  return id;
}

function parseObservationIds(value: unknown): number[] {
  const values = parseCsvList(typeof value === 'string' || Array.isArray(value) ? value : undefined);
  if (values.length === 0) return [];
  return values.map(parseObservationId);
}

async function readPipedText() {
  if (process.stdin.isTTY) throw new Error('Pipe input on stdin.');
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 8192) throw new Error('Input exceeds 8192 characters.');
  }
  return input.trim();
}

function printMemoryUsage(): void {
  console.log('Memorix Memory Commands');
  console.log('  memorix memory local <list|set|allow|show|revoke|forget> [alias] (set reads a note on stdin)');
  console.log('  memorix memory learn (reads paired test receipts as JSON on stdin)');
  console.log('');
  console.log('Usage:');
  console.log('  memorix memory search --query "timeout bug" [--limit 10] [--quality fast|balanced|thorough] [--include-captures]');
  console.log('  memorix memory recent [--limit 10]');
  console.log('  memorix memory search --query "timeout bug" --json --include-details');
  console.log('  memorix memory detail --topic-key <key> [--json]');
  console.log('  memorix memory store --text "..." [--title "..."] [--type discovery] [--entity <name>] [--topic-key <key>] [--facts a,b] [--files a,b] [--concepts a,b] [--visibility project|personal|team]');
  console.log('  The same project and the same --topic-key update the existing observation and return upserted: true.');
  console.log('  memorix remember does not forward --entity or --topic-key.');
  console.log('  memorix memory suggest-topic-key --type decision --title "..."');
  console.log('  memorix memory detail --id 42');
  console.log('  memorix memory detail obs:42@org/project [--include-captures]');
  console.log('  memorix memory timeline --id 42 [--before 3 --after 3]');
  console.log('  memorix memory history --id 42');
  console.log('  memorix memory restore --id 42 --revision 1');
  console.log('  memorix memory resolve --ids 42,43 [--status resolved|archived] [--dry-run]');
  console.log('  memorix memory deduplicate [--query "..."] [--dryRun]');
  console.log('  memorix memory consolidate [--action preview|execute] [--threshold 0.45]');
  console.log('  memorix memory promote --ids 42,43 [--trigger "..."] [--instruction "..."]');
  console.log('  memorix memory long-term list [--all]');
  console.log('  memorix memory transfer --query "Redis timeout" [--max-tokens 300] [--includePortable]');
  console.log('  memorix memory long-term add --kind semantic --scope user --portability portable --title "..." --text "..." [--tags "..."] [--applicability "..."]');
  console.log('  memorix memory long-term promote --fromObservation 42 --kind procedural --scope project');
  console.log('  memorix memory long-term qualify --id <id> --reason "verified against evidence"');
  console.log('  memorix memory long-term approve --id <id> --reason "reviewed by operator"');
  console.log('  memorix memory long-term archive --id <id> --reason "no longer current"');
  console.log('  memorix memory long-term supersede --id <old-id> --superseded-by <qualified-id> --reason "replaced"');
  console.log('  memorix memory project-md [--out <dir>] [--include-inactive] [--dry-run] [--json]');
}

function longTermKind(value: unknown): 'episodic' | 'semantic' | 'procedural' {
  const normalized = (asStringArg(value) ?? 'semantic').toLowerCase();
  if (normalized === 'episodic' || normalized === 'semantic' || normalized === 'procedural') return normalized;
  throw new Error('long-term kind must be episodic, semantic, or procedural.');
}

function longTermScope(value: unknown): 'project' | 'user' | 'team' {
  const normalized = (asStringArg(value) ?? 'project').toLowerCase();
  if (normalized === 'project' || normalized === 'user' || normalized === 'team') return normalized;
  throw new Error('long-term scope must be project, user, or team.');
}

function longTermPortability(value: unknown): 'project-bound' | 'portable' {
  const normalized = (asStringArg(value) ?? 'project-bound').toLowerCase();
  if (normalized === 'project-bound' || normalized === 'portable') return normalized;
  throw new Error('long-term portability must be project-bound or portable.');
}

function requiredLongTermReason(value: unknown): string {
  const reason = asStringArg(value);
  if (!reason) throw new Error('reason is required for this long-term memory transition.');
  return reason;
}
