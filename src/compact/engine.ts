/**
 * Compact Engine
 *
 * Orchestrates the 3-layer Progressive Disclosure workflow.
 * Source: claude-mem's proven architecture (27K stars, ~10x token savings).
 *
 * Layer 1 (search)   → Compact index with IDs (~50-100 tokens/result)
 * Layer 2 (timeline) → Chronological context around an observation
 * Layer 3 (detail)   → Full observation content (~500-1000 tokens/result)
 */

import type { SearchOptions, IndexEntry, TimelineContext, MemorixDocument, Observation, ObservationRef, MemoryRef, MiniSkill, SourceSnapshot, ObservationReader } from '../types.js';
import {
  getTimeline,
  getObservationsByIds,
  makeOramaObservationId,
} from '../store/orama-store.js';
import { retrievalFacade } from '../search/retrieval-facade.js';
import { getObservation, getAllObservations } from '../memory/observations.js';
import { ensureFreshIndex } from '../memory/freshness.js';
import { formatIndexTable, formatTimeline, formatObservationDetail, type RetrievalSurface } from './index-format.js';
import { countTextTokens } from './token-budget.js';
import { resolveAliases } from '../project/aliases.js';
import { parseMemoryRef } from '../memory/refs.js';
import { getObservationStore } from '../store/obs-store.js';
import { getMiniSkillStore } from '../store/mini-skill-store.js';
import { miniSkillToDocument, resolveProvenanceStatus, type ProvenanceStatus } from '../skills/mini-skills.js';
import { redactCredentials } from '../memory/secret-filter.js';
import { canReadObservation, filterReadableObservations } from '../memory/visibility.js';
import { isHookCapture } from '../memory/hook-captures.js';

export function normalizeMemoryBrowseQuery(query: string): string {
  const trimmed = query.trim();
  if (!trimmed) return '';

  const compact = trimmed.toLowerCase().replace(/\s+/g, '');
  const broadMemoryRequests = new Set([
    '检索记忆',
    '搜索记忆',
    '查看记忆',
    '看看记忆',
    '列出记忆',
    '有哪些记忆',
    '有那些记忆',
    '我们有哪些记忆',
    '我们有那些记忆',
    '我们有什么记忆',
    '有什么记忆',
    '所有记忆',
    '全部记忆',
    '记忆概览',
    '记忆总览',
    '记忆列表',
    '记忆',
    '项目记忆',
    'memory',
    'memories',
    'showmemory',
    'showmemories',
    'listmemory',
    'listmemories',
    'recentmemory',
    'recentmemories',
  ]);

  return broadMemoryRequests.has(compact) ? '' : query;
}

export interface CompactSearchReceipt {
  version: '1';
  mode: string;
  resultCount: number;
  candidateCount: number;
  selectedCount: number;
  omittedCount: number;
  omittedByTokenBudget: number;
  omittedByRelevance?: number;
  omittedByLimit?: number;
  omittedByFeedback: number;
  fallbackUsed: boolean;
  fallbackReason?: string;
  degradedReasons?: string[];
  derivedViews: import('../search/derived-view-receipt.js').RetrievalDerivedViews;
  tokenCount: number;
  elapsedMs: number;
}

/**
 * Layer 1: Search and return a compact index.
 * Agent scans this to decide which observations to fetch in detail.
 */
export async function compactSearch(options: SearchOptions, surface: RetrievalSurface = 'mcp'): Promise<{
  entries: IndexEntry[];
  formatted: string;
  totalTokens: number;
  receipt: CompactSearchReceipt;
}> {
  const startedAt = Date.now();
  await ensureFreshIndex({ loadCorpus: false });
  const searchOptions = { ...options, query: normalizeMemoryBrowseQuery(options.query) };
  const execution = await retrievalFacade.search(searchOptions);
  const entries = execution.entries.map((entry) =>
    entry.projectId || !options.projectId ? entry : { ...entry, projectId: options.projectId },
  );
  let formatted = formatIndexTable(entries, searchOptions.query, !options.projectId, surface);

  if (entries.length === 0 && options.projectId) {
    const projectAliases = new Set(await resolveAliases(options.projectId).catch(() => [options.projectId]));
    let projectHasStoredMemory = false;
    try {
      const store = getObservationStore();
      projectHasStoredMemory = (await Promise.all(
        [...projectAliases].filter((projectId): projectId is string => Boolean(projectId)).map((projectId) => store.countByProject(projectId, { status: 'active' })),
      )).some((count) => count > 0);
    } catch {
      const allObservations = filterReadableObservations(getAllObservations(), options.reader);
      projectHasStoredMemory = allObservations.some((observation) =>
        observation.projectId !== undefined && projectAliases.has(observation.projectId),
      );
    }
    if (!projectHasStoredMemory) {
      formatted =
        options.reader
          ? `No Memorix memories are available to this session yet.\n\n` +
            `The tool call worked, but this session has no project-visible memory to retrieve.`
          : `This project does not have any Memorix memories yet.\n\n` +
            `It looks like a fresh project: the tool call worked, but there is nothing stored to retrieve yet.\n\n` +
            `Memories will start appearing after observations, session summaries, hook captures, or git-memory are written.`;
    } else {
      formatted =
        `No memories found for this search. This project does have stored Memorix memories. ` +
        `Try one distinctive term or relax the filters.`;
    }
  }

  const totalTokens = countTextTokens(formatted);
  const diagnostics = execution.receipt;
  const derivedViews = execution.views;
  if (diagnostics?.fallbackUsed && diagnostics.fallbackReason) {
    derivedViews.embedding = {
      freshness: 'stale',
      rebuildStatus: 'failed',
      failureReason: diagnostics.fallbackReason,
    };
  }

  return {
    entries,
    formatted,
    totalTokens,
    receipt: {
      version: '1',
      mode: diagnostics.mode,
      resultCount: entries.length,
      candidateCount: diagnostics?.candidateCount ?? entries.length,
      selectedCount: diagnostics?.selectedCount ?? entries.length,
      omittedCount: diagnostics?.omittedCount ?? 0,
      omittedByTokenBudget: diagnostics?.omittedByTokenBudget ?? 0,
      omittedByFeedback: diagnostics.omittedByFeedback ?? 0,
      ...(options.automaticRecall ? {
        omittedByRelevance: diagnostics.omittedByRelevance ?? 0,
        omittedByLimit: diagnostics.omittedByLimit ?? 0,
      } : {}),
      fallbackUsed: diagnostics?.fallbackUsed ?? false,
      ...(diagnostics?.fallbackReason ? { fallbackReason: diagnostics.fallbackReason } : {}),
      ...(diagnostics?.degradedReasons ? { degradedReasons: diagnostics.degradedReasons } : {}),
      derivedViews,
      tokenCount: totalTokens,
      elapsedMs: Math.max(0, Date.now() - startedAt),
    },
  };
}

/**
 * Layer 2: Get timeline context around an anchor observation.
 * Shows what happened before and after for temporal understanding.
 */
export async function compactTimeline(
  anchorId: number,
  projectId?: string,
  depthBefore = 3,
  depthAfter = 3,
  reader?: ObservationReader,
  surface: RetrievalSurface = 'mcp',
): Promise<{
  timeline: TimelineContext;
  formatted: string;
  totalTokens: number;
}> {
  const result = await getTimeline(anchorId, projectId, depthBefore, depthAfter, reader);

  const timeline: TimelineContext = {
    anchorId,
    anchorEntry: result.anchor,
    before: result.before,
    after: result.after,
  };

  const formatted = formatTimeline(timeline, surface);
  const totalTokens = countTextTokens(formatted);

  return { timeline, formatted, totalTokens };
}

/**
 * Layer 3: Get full observation or mini-skill details by IDs or typed refs.
 * Only called after the agent has filtered via L1/L2.
 *
 * Phase 3a: Accepts typed MemoryRef inputs (obs:42, skill:3) alongside
 * legacy bare numbers and ObservationRef objects.
 *
 * captureProjectIds additionally opens automatic hook captures of those
 * projects, redacted and marked as unreviewed.
 */
export async function compactDetail(
  idsOrRefs: Array<number | ObservationRef | string>,
  options: { reader?: ObservationReader; captureProjectIds?: readonly string[] } = {},
): Promise<{
  documents: MemorixDocument[];
  formatted: string;
  totalTokens: number;
}> {
  // Parse all inputs into typed MemoryRefs — fail-fast on invalid refs
  const invalidRefs: string[] = [];
  const parsedRefs: MemoryRef[] = [];
  for (let i = 0; i < (idsOrRefs as any[]).length; i++) {
    const item = (idsOrRefs as any[])[i];
    if (typeof item === 'number') {
      parsedRefs.push({ kind: 'obs' as const, id: item });
    } else if (typeof item === 'string') {
      try { parsedRefs.push(parseMemoryRef(item)); } catch { invalidRefs.push(item); }
    } else if (item && typeof item === 'object' && 'id' in item && typeof item.id === 'number') {
      parsedRefs.push({ kind: 'obs' as const, id: item.id, projectId: item.projectId });
    } else {
      invalidRefs.push(String(item));
    }
  }
  if (invalidRefs.length > 0) {
    throw new Error(
      `Invalid memory ref(s): ${invalidRefs.map(r => `"${r}"`).join(', ')}. ` +
      `Expected: obs:<id>, skill:<id>, obs:<id>@<projectId>, or a bare number.`,
    );
  }

  // Tag each ref with its original position so we can reassemble in order
  const obsRefsIndexed = parsedRefs
    .map((r, i) => ({ ref: r, idx: i }))
    .filter((x) => x.ref.kind === 'obs');
  const skillRefsIndexed = parsedRefs
    .map((r, i) => ({ ref: r, idx: i }))
    .filter((x) => x.ref.kind === 'skill');

  // Per-slot results — keyed by original parsedRefs index
  const slotDoc = new Map<number, MemorixDocument>();
  const slotFormatted = new Map<number, string>();

  // --- Resolve mini-skill refs ---
  if (skillRefsIndexed.length > 0) {
    try {
      const store = getMiniSkillStore();
      const allSkills = await store.loadAll();
      const skillMap = new Map(allSkills.map((s) => [s.id, s]));
      for (const { ref, idx } of skillRefsIndexed) {
        const skill = skillMap.get(ref.id);
        if (skill) {
          slotDoc.set(idx, miniSkillToDocument(skill));
          const obsLookup = (id: number) => getObservation(id);
          const status = resolveProvenanceStatus(skill, obsLookup);
          slotFormatted.set(idx, formatMiniSkillDetail(skill, status));
        } else {
          slotFormatted.set(idx, `Mini-skill S${ref.id} not found.`);
        }
      }
    } catch {
      for (const { ref, idx } of skillRefsIndexed) {
        slotFormatted.set(idx, `Mini-skill S${ref.id}: store unavailable.`);
      }
    }
  }

  // --- Resolve observation refs (existing path) ---
  const refs: ObservationRef[] = obsRefsIndexed.map((x) => ({ id: x.ref.id, projectId: x.ref.projectId }));

  // Prefer in-memory observations for current-project reliability, but fall back
  // to the global Orama index so cross-project search results can still open.
  // Security: refs WITHOUT projectId are treated as ambiguous — the in-memory
  // lookup may return a wrong-project observation. Callers (memorix_detail tool)
  // should always inject projectId for bare numeric IDs.
  await ensureFreshIndex({ loadCorpus: false }); // avoid hydrating full 10k+ corpus for ID lookups
  const toRefKey = (ref: ObservationRef) => `${ref.projectId ?? ''}::${ref.id}`;
  const documentMap = new Map<string, MemorixDocument>();
  const captureKeys = new Set<string>();
  const canOpenCapture = (obs: Observation) =>
    Boolean(options.captureProjectIds?.includes(obs.projectId)) && isHookCapture(obs);
  const missingRefs: ObservationRef[] = [];
  for (const ref of refs) {
    const obs = getObservation(ref.id, ref.projectId);
    if (obs && (ref.projectId ? obs.projectId === ref.projectId : true) && canReadObservation(obs, options.reader)) {
      documentMap.set(toRefKey(ref), {
        id: makeOramaObservationId(obs.projectId, obs.id),
        observationId: obs.id,
        entityName: obs.entityName,
        type: obs.type,
        title: obs.title,
        narrative: obs.narrative,
        facts: obs.facts.join('\n'),
        filesModified: obs.filesModified.join('\n'),
        concepts: obs.concepts.join(', '),
        tokens: obs.tokens,
        createdAt: obs.createdAt,
        projectId: obs.projectId,
        accessCount: 0,
        lastAccessedAt: '',
        status: obs.status ?? 'active',
        source: obs.source ?? 'agent',
        sourceDetail: obs.sourceDetail ?? '',
        valueCategory: obs.valueCategory ?? '',
        admissionState: obs.admissionState ?? '',
        admissionReason: obs.admissionReason ?? '',
        visibility: obs.visibility ?? 'project',
        createdByAgentId: obs.createdByAgentId ?? '',
        sharedWithAgentIds: JSON.stringify(obs.sharedWithAgentIds ?? []),
      });
    } else if (obs && canOpenCapture(obs)) {
      documentMap.set(toRefKey(ref), redactDocument(observationToDocument(obs)));
      captureKeys.add(toRefKey(ref));
    } else {
      missingRefs.push(ref);
    }
  }

  if (missingRefs.length > 0) {
    for (const ref of missingRefs) {
      const fallbackDocs = await getObservationsByIds([ref.id], ref.projectId);
      const doc = fallbackDocs[0];
      if (doc && canReadObservation(doc, options.reader)) {
        documentMap.set(toRefKey(ref), doc);
        continue;
      }
      const stored = await getPersistedObservation(ref);
      if (stored && canReadObservation(stored, options.reader)) {
        documentMap.set(toRefKey(ref), observationToDocument(stored));
      } else if (stored && canOpenCapture(stored)) {
        documentMap.set(toRefKey(ref), redactDocument(observationToDocument(stored)));
        captureKeys.add(toRefKey(ref));
      }
    }
  }

  // Build cross-reference map for all requested observations
  const allObs = filterReadableObservations(getAllObservations(), options.reader);
  const crossRefMap = new Map<string, string[]>();
  for (const ref of refs) {
    const obs = getObservation(ref.id, ref.projectId);
    const doc = documentMap.get(toRefKey(ref));
    if (!obs && !doc) continue;
    const refs: string[] = [];
    const projectIds = obs
      ? new Set(await resolveAliases(obs.projectId).catch(() => [obs.projectId]))
      : new Set<string>(doc?.projectId ? [doc.projectId] : []);

    // Repository / source line
    if (obs?.source === 'git' && obs.commitHash) {
      refs.push(`Repository: commit ${obs.commitHash.substring(0, 7)}`);
    } else if (obs?.source && obs.source !== 'agent') {
      refs.push(`Source: ${obs.source}`);
    } else if (doc?.source && doc.source !== 'agent') {
      refs.push(`Source: ${doc.source}`);
    }

    if (!obs) {
      if (refs.length > 0 && doc) crossRefMap.set(doc.id, refs);
      continue;
    }

    // Cited commits (explicit relatedCommits cross-references)
    if (obs.relatedCommits && obs.relatedCommits.length > 0) {
      refs.push(`Cited commits: ${obs.relatedCommits.map(h => h.substring(0, 7)).join(', ')}`);
      // Auto-find git memories for those commits
      const gitMems = allObs.filter(o =>
        o.source === 'git' &&
        projectIds.has(o.projectId) &&
        o.commitHash &&
        obs.relatedCommits!.includes(o.commitHash),
      );
      for (const gm of gitMems) {
        refs.push(`  → #${gm.id} [CHANGE] ${gm.title}`);
      }
    }

    // Explicit relatedEntities
    if (obs.relatedEntities && obs.relatedEntities.length > 0) {
      refs.push(`Related entities: ${obs.relatedEntities.join(', ')}`);
    }

    // Auto: if this is a git memory, find analysis (reasoning/decision) for same entity
    if (obs.source === 'git') {
      const analysis = allObs.filter(o =>
        (o.type === 'reasoning' || o.type === 'decision') &&
        projectIds.has(o.projectId) &&
        o.entityName === obs.entityName && o.id !== obs.id && o.status !== 'archived',
      ).slice(0, 3);
      if (analysis.length > 0) {
        refs.push('Analysis:');
        for (const r of analysis) {
          refs.push(`  → #${r.id} ${r.type === 'reasoning' ? '[REASONING]' : '[DECISION]'} ${r.title}`);
        }
      }
    }

    // Auto: if this is a reasoning/decision memory, find git evidence for same entity
    if (obs.type === 'reasoning' || obs.type === 'decision') {
      const gitMems = allObs.filter(o =>
        o.source === 'git' &&
        projectIds.has(o.projectId) &&
        o.entityName === obs.entityName &&
        o.id !== obs.id &&
        o.status !== 'archived',
      ).slice(0, 3);
      if (gitMems.length > 0) {
        refs.push('Repository evidence:');
        for (const g of gitMems) {
          refs.push(`  → #${g.id} [CHANGE] ${g.title}`);
        }
      }
    }

    if (refs.length > 0) crossRefMap.set(makeOramaObservationId(obs.projectId, obs.id), refs);
  }

  // Store observation results into slots by original index
  for (let i = 0; i < obsRefsIndexed.length; i++) {
    const { idx } = obsRefsIndexed[i];
    const ref = refs[i];
    const doc = documentMap.get(toRefKey(ref));
    if (doc) {
      slotDoc.set(idx, doc);
      const obs = getObservation(doc.observationId, doc.projectId);
      let detail = formatObservationDetail({
        ...doc,
        commitHash: obs?.commitHash,
        relatedCommits: obs?.relatedCommits,
      });
      const xrefs = crossRefMap.get(doc.id);
      if (xrefs && xrefs.length > 0) {
        detail += '\n\nEvidence support:\n' + xrefs.join('\n');
      }
      if (captureKeys.has(toRefKey(ref))) {
        detail = `[UNREVIEWED] Automatic capture. Not reviewed, not project knowledge.\n${redactCredentials(detail)}`;
      }
      slotFormatted.set(idx, detail);
    }
  }

  // Reassemble in original parsedRefs order
  const allDocuments: MemorixDocument[] = [];
  const allFormattedParts: string[] = [];
  for (let i = 0; i < parsedRefs.length; i++) {
    const doc = slotDoc.get(i);
    const fmt = slotFormatted.get(i);
    if (doc) allDocuments.push(doc);
    if (fmt) allFormattedParts.push(fmt);
  }

  const formatted = allFormattedParts.join('\n\n' + '═'.repeat(50) + '\n\n');
  const totalTokens = countTextTokens(formatted);

  return { documents: allDocuments, formatted, totalTokens };
}

async function getPersistedObservation(ref: ObservationRef) {
  try {
    const store = getObservationStore();
    const row = await store.getById(ref.id);
    return row && (!ref.projectId || row.projectId === ref.projectId) ? row : undefined;
  } catch {
    return undefined;
  }
}

/** The CLI prints documents as JSON, so masking only the formatted text is not enough. */
function redactDocument(doc: MemorixDocument): MemorixDocument {
  return {
    ...doc,
    entityName: redactCredentials(doc.entityName),
    title: redactCredentials(doc.title),
    narrative: redactCredentials(doc.narrative),
    facts: redactCredentials(doc.facts),
    filesModified: redactCredentials(doc.filesModified),
    concepts: redactCredentials(doc.concepts),
    attachments: redactCredentials(doc.attachments ?? ''),
    admissionReason: redactCredentials(doc.admissionReason ?? ''),
  };
}

function observationToDocument(obs: ReturnType<typeof getAllObservations>[number]): MemorixDocument {
  return {
    id: makeOramaObservationId(obs.projectId, obs.id),
    observationId: obs.id,
    entityName: obs.entityName,
    type: obs.type,
    title: obs.title,
    narrative: obs.narrative,
    facts: obs.facts.join('\n'),
    filesModified: obs.filesModified.join('\n'),
    concepts: obs.concepts.join(', '),
    attachments: (obs.attachments ?? []).map((attachment) => [
      attachment.name,
      attachment.modality,
      attachment.mimeType,
      attachment.url,
    ].filter(Boolean).join(' ')).join('\n'),
    tokens: obs.tokens,
    createdAt: obs.createdAt,
    projectId: obs.projectId,
    accessCount: 0,
    lastAccessedAt: '',
    status: obs.status ?? 'active',
    source: obs.source ?? 'agent',
    sourceDetail: obs.sourceDetail ?? '',
    valueCategory: obs.valueCategory ?? '',
    admissionState: obs.admissionState ?? '',
    admissionReason: obs.admissionReason ?? '',
    visibility: obs.visibility ?? 'project',
    createdByAgentId: obs.createdByAgentId ?? '',
    sharedWithAgentIds: JSON.stringify(obs.sharedWithAgentIds ?? []),
  };
}

/**
 * Format a mini-skill detail view with provenance status.
 */
function formatMiniSkillDetail(skill: MiniSkill, provenanceStatus: ProvenanceStatus): string {
  const lines: string[] = [];

  lines.push(`S${skill.id} core ${skill.title}`);
  lines.push('='.repeat(50));
  lines.push(`Type: promoted knowledge (mini-skill)`);
  lines.push(`Entity: ${skill.sourceEntity}`);
  lines.push(`Project: ${skill.projectId}`);
  lines.push(`Created: ${new Date(skill.createdAt).toLocaleString()}`);
  lines.push(`Used: ${skill.usedCount} time(s)`);
  lines.push(`Provenance: ${provenanceStatus}`);
  lines.push('');
  lines.push(`Instruction: ${redactCredentials(skill.instruction)}`);
  lines.push(`Trigger: ${skill.trigger}`);

  if (skill.facts.length > 0) {
    lines.push('');
    lines.push('Facts:');
    for (const fact of skill.facts) {
      lines.push(`- ${redactCredentials(fact)}`);
    }
  }

  if (skill.tags.length > 0) {
    lines.push('');
    lines.push(`Tags: ${skill.tags.join(', ')}`);
  }

  // Show source observation IDs with status
  if (skill.sourceObservationIds.length > 0) {
    lines.push('');
    lines.push(`Source observations: ${skill.sourceObservationIds.map(id => `#${id}`).join(', ')}`);
  }

  // Show snapshot summary if available
  if (skill.sourceSnapshot) {
    try {
      const snapshot: SourceSnapshot = JSON.parse(skill.sourceSnapshot);
      if (snapshot.observations && snapshot.observations.length > 0) {
        lines.push(`Snapshot: ${snapshot.observations.length} observation(s), frozen at ${new Date(snapshot.promotedAt).toLocaleString()}`);
      }
    } catch { /* malformed snapshot — skip */ }
  }

  return lines.join('\n');
}
