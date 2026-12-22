/**
 * Sleep-Time Memory Reflection & Non-Destructive Consolidation Engine.
 *
 * Inspired by 2025-2026 sleep-time compute paradigms (Letta Sleep-Time Compute,
 * A-MEM): runs asynchronously inside the durable MaintenanceJobWorker outside
 * any user request path to:
 *
 *   1. Cluster recurring project-scoped observations (repeated gotchas,
 *      problem-solutions, architectural decisions, or topic clusters) and
 *      synthesize provenance-backed `LongTermMemory` candidates (`procedural`
 *      or `semantic`) with full `obs:<projectId>:<id>` evidence links.
 *   2. Detect stale or superseded active observations (newer near-duplicate
 *      replacement, broken CodeGraph file references, or expired retention
 *      windows) and mark their `EvidenceCard` freshness as `stale` idempotently.
 *
 * Strict invariants:
 *   - Canonical `observations` rows are NEVER silently mutated or deleted.
 *   - Private (`personal`) / `team` / unqualified hook-candidate observations
 *     are excluded from project-level reflection.
 *   - 100% deterministic offline heuristic baseline; optional bounded LLM
 *     enrichment with strict timeout and lossless fallback.
 *   - 100% idempotent via deterministic `reflection:cluster:<hash>` tags and
 *     idempotent `EvidenceCardStore.markObservationStale()`.
 */

import { createHash } from 'node:crypto';
import type { Observation } from '../types.js';
import { getObservationStore, type ObservationStore } from '../store/obs-store.js';
import { EvidenceCardStore } from '../store/evidence-store.js';
import type { ObservationCodeRef } from '../codegraph/types.js';
import { observationHash } from '../store/source-policy.js';
import { CodeGraphStore } from '../codegraph/store.js';
import { isEligibleForKnowledgePromotion } from './admission.js';
import { durableObservationHash, DurableSourceUnavailable, existingReflection } from './long-term-sources.js';
import { isValidAtTimestamp } from '../core/retrieval-policy.js';
import { sanitizeCredentials } from './secret-filter.js';
import { resolveLocalMemoryOwner } from './owner.js';
import { createLongTermMemoryCandidate } from './long-term.js';
import { LongTermMemoryStore } from './long-term-store.js';
import type { LongTermMemoryEvidenceInput, LongTermMemoryKind } from './long-term-types.js';
import { projectObservationRetention } from './retention.js';
import { isLLMEnabled, callLLM } from '../llm/provider.js';
import { withTimeout } from '../timeout.js';

const DEFAULT_PAGE_LIMIT = 200;
const MAX_PAGE_LIMIT = 500;
const DEFAULT_MAX_SYNTHESES = 5;
const MAX_SYNTHESES = 20;
const DEFAULT_MAX_STALE_MARKS = 50;
const MAX_STALE_MARKS = 200;
const DEFAULT_MAX_LLM_CALLS = 3;
const DEFAULT_LLM_TIMEOUT_MS = 8_000;
const MAX_MEMBERS_PER_CLUSTER = 12;

const PROCEDURAL_TYPES = new Set(['gotcha', 'problem-solution']);
const SEMANTIC_TYPES = new Set(['decision', 'trade-off', 'reasoning', 'why-it-exists', 'how-it-works']);
const EXCLUDED_CLUSTER_TYPES = new Set(['probe', 'session-request']);

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'when', 'then',
  'have', 'has', 'were', 'been', 'will', 'should', 'could', 'would', 'about',
  'after', 'before', 'while', 'where', 'which', 'their', 'there', 'these',
  'those', 'only', 'also', 'just', 'more', 'most', 'some', 'such', 'than',
  'used', 'using', 'use', 'make', 'made', 'keep', 'keeps', 'need', 'needs',
]);

export interface ReflectionCluster {
  clusterKey: string;
  clusterTag: string;
  groupKey: string;
  entityName: string;
  longTermKind: Extract<LongTermMemoryKind, 'procedural' | 'semantic'>;
  members: Observation[];
  sharedFiles: string[];
  sharedConcepts: string[];
  averageSimilarity: number;
}

export interface SynthesizedReflection {
  title: string;
  content: string;
  facts: string[];
  applicability?: string;
}

export interface StaleFinding {
  observationId: number;
  kind: 'superseded' | 'stale-code-ref' | 'stale-decay';
  reason: string;
  supersededBy?: number;
}

export interface SleepReflectionOptions {
  projectRoot?: string;
  dataDir: string;
  projectId: string;
  codeStore?: CodeGraphStore | null;
  now?: Date;
  afterId?: number;
  limit?: number;
  maxSyntheses?: number;
  maxStaleMarks?: number;
  useLLM?: boolean;
  maxLlmCalls?: number;
  llmTimeoutMs?: number;
  synthesizeWithLLM?: (cluster: ReflectionCluster) => Promise<SynthesizedReflection | null>;
  store?: ObservationStore;
}

export interface SleepReflectionResult {
  scanned: number;
  clustersDetected: number;
  candidatesCreated: number;
  candidatesSkippedExisting: number;
  staleDetected: number;
  supersededDetected: number;
  evidenceCardsMarked: number;
  llmCallsUsed: number;
  llmFallbacks: number;
  nextCursor?: number;
  synthesizedIds: string[];
  staleFindings: StaleFinding[];
}

function tokenizeText(text: string): Set<string> {
  const tokens = new Set<string>();
  const matches = text.toLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu);
  if (!matches) return tokens;
  for (const raw of matches) {
    if (raw.length < 2 || STOPWORDS.has(raw)) continue;
    tokens.add(raw);
  }
  return tokens;
}

function setJaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const item of smaller) {
    if (larger.has(item)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function normalizeList(items?: readonly string[]): Set<string> {
  const out = new Set<string>();
  if (!items) return out;
  for (const item of items) {
    const trimmed = item.trim().toLowerCase().replace(/\\/g, '/');
    if (trimmed) out.add(trimmed);
  }
  return out;
}

function observationFingerprint(obs: Observation): Set<string> {
  return tokenizeText([
    obs.title,
    ...(obs.facts ?? []),
    ...(obs.concepts ?? []),
  ].join(' '));
}

function pairSimilarity(a: Observation, b: Observation): number {
  const textSim = setJaccard(observationFingerprint(a), observationFingerprint(b));
  const filesSim = setJaccard(normalizeList(a.filesModified), normalizeList(b.filesModified));
  const conceptSim = setJaccard(normalizeList(a.concepts), normalizeList(b.concepts));
  return 0.5 * textSim + 0.3 * filesSim + 0.2 * conceptSim;
}

function topicFamilyKey(topicKey?: string): string | null {
  const trimmed = topicKey?.trim().toLowerCase();
  if (!trimmed) return null;
  const segments = trimmed.split('/').filter(Boolean);
  if (segments.length >= 2) return `topic:${segments[0]}/${segments[1]}`;
  return `topic:${segments[0]}`;
}

function classifyFamily(obs: Observation): Extract<LongTermMemoryKind, 'procedural' | 'semantic'> | null {
  if (EXCLUDED_CLUSTER_TYPES.has(obs.type)) return null;
  // Embodied / RL outcome-driven promotion: repeated failure or human-corrected
  // trajectories become reusable procedural skills regardless of observation type.
  if (
    obs.executionOutcome?.status === 'failure' ||
    obs.executionOutcome?.status === 'human_corrected'
  ) {
    return 'procedural';
  }
  if (PROCEDURAL_TYPES.has(obs.type)) return 'procedural';
  if (SEMANTIC_TYPES.has(obs.type)) return 'semantic';
  return null;
}

function sha16(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 16);
}

/**
 * Deterministically cluster recurring project observations into candidate
 * reflection groups. Exported for direct unit testing.
 */
export function detectReflectionClusters(
  projectId: string,
  observations: readonly Observation[],
  maxClusters = DEFAULT_MAX_SYNTHESES,
): ReflectionCluster[] {
  const buckets = new Map<string, {
    groupKey: string;
    entityName: string;
    longTermKind: Extract<LongTermMemoryKind, 'procedural' | 'semantic'>;
    isTopicBucket: boolean;
    items: Observation[];
  }>();

  for (const obs of observations) {
    const family = classifyFamily(obs);
    if (!family) continue;
    const topicBucket = topicFamilyKey(obs.topicKey);
    const entityNorm = (obs.entityName || 'general').trim().toLowerCase() || 'general';
    const groupKey = topicBucket ? `${topicBucket}::${family}` : `entity:${entityNorm}::${family}`;
    let bucket = buckets.get(groupKey);
    if (!bucket) {
      bucket = {
        groupKey,
        entityName: obs.entityName?.trim() || 'general',
        longTermKind: family,
        isTopicBucket: Boolean(topicBucket),
        items: [],
      };
      buckets.set(groupKey, bucket);
    }
    bucket.items.push(obs);
  }

  const clusters: ReflectionCluster[] = [];

  for (const bucket of buckets.values()) {
    const sorted = [...bucket.items].sort((a, b) => a.id - b.id);
    const minSize = bucket.longTermKind === 'procedural' || bucket.isTopicBucket ? 2 : 3;
    if (sorted.length < minSize) continue;

    // Connected components by pairwise similarity OR shared file/concept inside same entity+family
    const n = sorted.length;
    const visited = new Array<boolean>(n).fill(false);
    const minEdgeSim = bucket.longTermKind === 'procedural' ? 0.25 : 0.22;

    for (let i = 0; i < n; i++) {
      if (visited[i]) continue;
      const compIndices: number[] = [];
      const queue: number[] = [i];
      visited[i] = true;

      while (queue.length > 0) {
        const cur = queue.shift()!;
        compIndices.push(cur);
        for (let j = 0; j < n; j++) {
          if (visited[j]) continue;
          const a = sorted[cur];
          const b = sorted[j];
          const sim = pairSimilarity(a, b);
          const sharedFile = setJaccard(normalizeList(a.filesModified), normalizeList(b.filesModified)) > 0;
          const sharedTopic = Boolean(a.topicKey && b.topicKey && a.topicKey.toLowerCase() === b.topicKey.toLowerCase());
          if (sim >= minEdgeSim || sharedFile || sharedTopic) {
            visited[j] = true;
            queue.push(j);
          }
        }
      }

      if (compIndices.length < minSize) continue;
      const members = compIndices
        .map((idx) => sorted[idx])
        .sort((a, b) => a.id - b.id)
        .slice(-MAX_MEMBERS_PER_CLUSTER);

      // Compute average pairwise similarity across cluster members
      let simSum = 0;
      let pairCount = 0;
      for (let a = 0; a < members.length; a++) {
        for (let b = a + 1; b < members.length; b++) {
          simSum += pairSimilarity(members[a], members[b]);
          pairCount++;
        }
      }
      const averageSimilarity = pairCount > 0 ? simSum / pairCount : 0;

      // Aggregate shared files & concepts ranked by frequency
      const fileFreq = new Map<string, number>();
      const conceptFreq = new Map<string, number>();
      for (const m of members) {
        for (const f of new Set((m.filesModified ?? []).map((v) => v.trim()).filter(Boolean))) {
          fileFreq.set(f, (fileFreq.get(f) ?? 0) + 1);
        }
        for (const c of new Set((m.concepts ?? []).map((v) => v.trim().toLowerCase()).filter(Boolean))) {
          conceptFreq.set(c, (conceptFreq.get(c) ?? 0) + 1);
        }
      }

      const sharedFiles = [...fileFreq.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 6)
        .map(([f]) => f);
      const sharedConcepts = [...conceptFreq.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 6)
        .map(([c]) => c);

      // Gate weak clusters that neither share files/concepts/topic nor meet similarity threshold
      const minAvgSim = bucket.longTermKind === 'procedural' ? 0.25 : 0.22;
      const hasStructuralAnchor = sharedFiles.length > 0 || bucket.isTopicBucket;
      if (averageSimilarity < minAvgSim && !hasStructuralAnchor) continue;

      const memberIdKey = members.map((m) => m.id).join(',');
      const clusterKey = sha16(`${projectId}\0${bucket.longTermKind}\0${bucket.groupKey}\0${memberIdKey}`);
      clusters.push({
        clusterKey,
        clusterTag: `reflection:cluster:${clusterKey}`,
        groupKey: bucket.groupKey,
        entityName: bucket.entityName,
        longTermKind: bucket.longTermKind,
        members,
        sharedFiles,
        sharedConcepts,
        averageSimilarity,
      });
    }
  }

  return clusters
    .sort((a, b) => b.members.length - a.members.length || a.clusterKey.localeCompare(b.clusterKey))
    .slice(0, Math.max(1, Math.min(MAX_SYNTHESES, maxClusters)));
}

/** Deterministic offline synthesis of a reflection cluster. */
export function synthesizeReflectionHeuristic(cluster: ReflectionCluster): SynthesizedReflection {
  const label = cluster.longTermKind === 'procedural' ? 'Recurring guidance' : 'Consolidated design pattern';
  const focus = cluster.sharedConcepts[0]
    ?? cluster.members[cluster.members.length - 1]?.title.slice(0, 60)
    ?? cluster.entityName;
  const rawTitle = `${label} (${cluster.entityName}): ${focus}`;
  const title = sanitizeCredentials(rawTitle).slice(0, 140);

  // Deduplicate facts across cluster members, preferring newer & repeated facts
  const factCounts = new Map<string, { text: string; count: number; latestId: number }>();
  for (const m of cluster.members) {
    for (const rawFact of m.facts ?? []) {
      const cleaned = sanitizeCredentials(rawFact.trim());
      if (!cleaned) continue;
      const norm = cleaned.toLowerCase();
      const existing = factCounts.get(norm);
      if (existing) {
        existing.count++;
        existing.latestId = Math.max(existing.latestId, m.id);
      } else {
        factCounts.set(norm, { text: cleaned, count: 1, latestId: m.id });
      }
    }
  }
  const facts = [...factCounts.values()]
    .sort((a, b) => b.count - a.count || b.latestId - a.latestId)
    .slice(0, 8)
    .map((entry) => entry.text);

  const memberIds = cluster.members.map((m) => `#${m.id}`).join(', ');
  const bullets = cluster.members.map((m) => {
    const snippet = sanitizeCredentials(m.title.trim()).slice(0, 120);
    return `- [#${m.id} ${m.type}] ${snippet}`;
  });
  const lines = [
    `Synthesized from ${cluster.members.length} related project observations (${memberIds}) for entity \`${cluster.entityName}\`.`,
    ...(cluster.sharedFiles.length > 0 ? [`Relevant files: ${cluster.sharedFiles.join(', ')}`] : []),
    '',
    'Source observations:',
    ...bullets,
  ];

  const applicability = cluster.sharedFiles.length > 0
    ? `When working on ${cluster.entityName} (${cluster.sharedFiles.slice(0, 3).join(', ')})`
    : `When working on ${cluster.entityName}`;

  return {
    title,
    content: sanitizeCredentials(lines.join('\n')),
    facts,
    applicability: sanitizeCredentials(applicability),
  };
}

async function defaultLlmSynthesizer(cluster: ReflectionCluster): Promise<SynthesizedReflection | null> {
  const summaries = cluster.members.map((m) => ({
    id: m.id,
    type: m.type,
    title: sanitizeCredentials(m.title),
    facts: (m.facts ?? []).slice(0, 4).map((f) => sanitizeCredentials(f)),
    files: (m.filesModified ?? []).slice(0, 4),
  }));
  const prompt = [
    'Synthesize these related engineering observations into one concise, durable insight.',
    'Return ONLY valid JSON: {"title":"<=100 chars","content":"concise actionable guidance","facts":["up to 6 concrete facts"],"applicability":"when this applies"}',
    `Entity: ${cluster.entityName}`,
    `Kind: ${cluster.longTermKind}`,
    `Observations: ${JSON.stringify(summaries)}`,
  ].join('\n');

  const response = await callLLM(
    'You consolidate software engineering memories accurately without inventing facts. Output strict JSON only.',
    prompt,
  );
  const raw = response?.content;
  if (!raw) return null;
  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return null;
  const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
  const title = typeof parsed.title === 'string' ? sanitizeCredentials(parsed.title.trim()) : '';
  const content = typeof parsed.content === 'string' ? sanitizeCredentials(parsed.content.trim()) : '';
  if (!title || !content) return null;
  const facts = Array.isArray(parsed.facts)
    ? parsed.facts.filter((f): f is string => typeof f === 'string' && f.trim().length > 0).map((f) => sanitizeCredentials(f.trim())).slice(0, 8)
    : [];
  const applicability = typeof parsed.applicability === 'string' && parsed.applicability.trim()
    ? sanitizeCredentials(parsed.applicability.trim())
    : undefined;
  return { title: title.slice(0, 140), content, facts, ...(applicability ? { applicability } : {}) };
}

/** A graph refresh invalidates links on edit, even if a later scan restores the file.
 * A pin can also predate the first graph binding. Only its exact indexed file may
 * use that reviewed baseline. The caller has already excluded held worktrees. */
function restoredFileEvidence(
  obs: Observation, refs: ObservationCodeRef[], store: CodeGraphStore, cards?: EvidenceCardStore,
): boolean {
  const files = new Map<string, { hash: string; index: number }>();
  for (const [index, path] of (obs.filesModified ?? []).entries()) {
    const file = store.getFile(obs.projectId, path);
    if (file) files.set(file.id, { hash: file.contentHash, index });
  }
  const card = cards?.get(obs.projectId, 'observation', String(obs.id));
  const pin = card && cards?.sourcePin(obs.projectId, card.id)?.pin;
  const reviewed = pin && pin.observation === observationHash(obs) ? pin.files : undefined;
  return refs.every(ref => {
    const file = ref.fileId && files.get(ref.fileId);
    if (!file || !file.hash) return false;
    if (ref.symbolId) {
      return ref.capturedFileHash === file.hash
        && store.listSymbolsForFile(ref.fileId!).some(symbol => symbol.id === ref.symbolId);
    }
    return ref.capturedFileHash === file.hash || reviewed?.[file.index]?.digest === file.hash;
  });
}

/**
 * Detect non-destructive stale/superseded signals across active observations.
 * Priority: superseded > stale-code-ref > stale-decay.
 */
export function detectStaleObservations(
  projectId: string,
  observations: readonly Observation[],
  options: { codeStore?: CodeGraphStore | null; checkedCards?: EvidenceCardStore; now: Date; maxFindings?: number },
): StaleFinding[] {
  const maxFindings = Math.max(1, Math.min(MAX_PAGE_LIMIT, options.maxFindings ?? DEFAULT_MAX_STALE_MARKS));
  const findings: StaleFinding[] = [];
  const sorted = [...observations].sort((a, b) => a.id - b.id);

  // Group by entityName::type for superseded-by-newer detection
  const byEntityType = new Map<string, Observation[]>();
  for (const obs of sorted) {
    const key = `${(obs.entityName || '').trim().toLowerCase()}::${obs.type}`;
    const list = byEntityType.get(key) ?? [];
    list.push(obs);
    byEntityType.set(key, list);
  }

  const hasCodeSnapshot = Boolean(options.codeStore?.latestSnapshot(projectId));

  for (const obs of sorted) {
    if (findings.length >= maxFindings) break;

    // 1. Explicit supersededBy pointer on an active observation
    if (obs.supersededBy != null) {
      findings.push({
        observationId: obs.id,
        kind: 'superseded',
        supersededBy: obs.supersededBy,
        reason: `sleep-reflection: superseded by observation #${obs.supersededBy}`,
      });
      continue;
    }

    // 1b. Bi-temporal validity window explicitly expired on an active observation
    if (obs.validUntil) {
      const untilMs = Date.parse(obs.validUntil);
      if (Number.isFinite(untilMs) && untilMs <= options.now.getTime()) {
        findings.push({
          observationId: obs.id,
          kind: 'stale-decay',
          reason: `sleep-reflection: validity window expired at ${obs.validUntil}`,
        });
        continue;
      }
    }

    // 2. Newer near-duplicate active observation in same entity + type
    const peers = byEntityType.get(`${(obs.entityName || '').trim().toLowerCase()}::${obs.type}`) ?? [];
    const obsTs = Date.parse(obs.createdAt) || 0;
    const obsTitleNorm = obs.title.trim().toLowerCase();
    let newerReplacement: Observation | undefined;
    for (const peer of peers) {
      if (peer.id === obs.id || peer.supersededBy != null || !isValidAtTimestamp(peer, options.now.getTime())) continue;
      const peerTs = Date.parse(peer.createdAt) || 0;
      const isNewer = peerTs > obsTs || (peerTs === obsTs && peer.id > obs.id);
      if (!isNewer) continue;
      const sameTitle = peer.title.trim().toLowerCase() === obsTitleNorm && obsTitleNorm.length > 0;
      const highJaccard = setJaccard(observationFingerprint(obs), observationFingerprint(peer)) >= 0.72;
      if (sameTitle || highJaccard) {
        if (!newerReplacement || peer.id > newerReplacement.id) {
          newerReplacement = peer;
        }
      }
    }
    if (newerReplacement) {
      findings.push({
        observationId: obs.id,
        kind: 'superseded',
        supersededBy: newerReplacement.id,
        reason: `sleep-reflection: superseded by observation #${newerReplacement.id}`,
      });
      continue;
    }

    // 3. All CodeGraph references for this observation are no longer current
    if (hasCodeSnapshot && options.codeStore) {
      const refs = options.codeStore.listObservationRefs(projectId, obs.id);
      if (refs.length > 0 && refs.every(ref => ref.status !== 'current')
        && !restoredFileEvidence(obs, refs, options.codeStore, options.checkedCards)) {
        findings.push({
          observationId: obs.id,
          kind: 'stale-code-ref',
          reason: 'sleep-reflection: linked code references are no longer current',
        });
        continue;
      }
    }

    // 4. Exceeded retention window without immunity
    const retention = projectObservationRetention(obs, { referenceTime: options.now });
    if (retention.zone === 'archive-candidate') {
      findings.push({
        observationId: obs.id,
        kind: 'stale-decay',
        reason: 'sleep-reflection: exceeded retention window without immunity',
      });
    }
  }

  return findings;
}

/**
 * Execute one bounded, idempotent sleep-time reflection pass over a project's
 * active observations.
 */
export async function runSleepReflection(options: SleepReflectionOptions): Promise<SleepReflectionResult> {
  const now = options.now ?? new Date();
  const limit = Math.max(1, Math.min(MAX_PAGE_LIMIT, Math.floor(options.limit ?? DEFAULT_PAGE_LIMIT)));
  const maxSyntheses = Math.max(1, Math.min(MAX_SYNTHESES, Math.floor(options.maxSyntheses ?? DEFAULT_MAX_SYNTHESES)));
  const maxStaleMarks = Math.max(1, Math.min(MAX_STALE_MARKS, Math.floor(options.maxStaleMarks ?? DEFAULT_MAX_STALE_MARKS)));
  const maxLlmCalls = Math.max(0, Math.floor(options.maxLlmCalls ?? DEFAULT_MAX_LLM_CALLS));
  const llmTimeoutMs = Math.max(500, Math.floor(options.llmTimeoutMs ?? DEFAULT_LLM_TIMEOUT_MS));
  const store = options.store ?? getObservationStore();

  const page = await store.loadByProject(options.projectId, {
    status: 'active',
    afterId: options.afterId ?? 0,
    limit: limit + 1,
  });
  const hasMore = page.length > limit;
  const scanned = hasMore ? page.slice(0, limit) : page;
  const nextCursor = hasMore && scanned.length > 0 ? scanned[scanned.length - 1].id : undefined;

  const eligible = scanned.filter(obs => obs.projectId === options.projectId && isEligibleForKnowledgePromotion(obs));
  // Mark stale evidence before selecting any input for optional synthesis.
  let codeStore = options.codeStore;
  if (codeStore === undefined) {
    try {
      const initialized = new CodeGraphStore();
      await initialized.init(options.dataDir);
      codeStore = initialized;
    } catch {
      codeStore = null;
    }
  }

  const longTermStore = new LongTermMemoryStore();
  const evidenceStore = new EvidenceCardStore();
  await Promise.all([longTermStore.init(options.dataDir), evidenceStore.init(options.dataDir)]);
  const context = { projectRoot: options.projectRoot, asOfMs: options.now?.getTime() };
  const held = longTermStore.feedback.heldObservations(
    options.projectId, eligible.map(obs => String(obs.id)), options.projectRoot,
  );
  // Bound writes independently of the set that must be excluded from synthesis.
  const findings = detectStaleObservations(options.projectId, eligible.filter(obs => !held.has(String(obs.id))), {
    codeStore, now, maxFindings: limit, checkedCards: options.projectRoot ? evidenceStore : undefined,
  });
  for (const finding of findings) held.add(String(finding.observationId));
  const staleFindings = findings.slice(0, maxStaleMarks);

  let evidenceCardsMarked = 0;
  if (staleFindings.length > 0) {
    const byId = new Map(eligible.map((obs) => [obs.id, obs]));
    for (const finding of staleFindings) {
      const obs = byId.get(finding.observationId);
      if (!obs) continue;
      const changed = evidenceStore.markObservationStale(obs, finding.reason, `sleep-reflection-${finding.kind}`);
      if (changed) evidenceCardsMarked++;
    }
  }

  const currentlyValid = eligible.filter(obs => obs.supersededBy == null && !held.has(String(obs.id))
    && isValidAtTimestamp(obs, now.getTime()));
  const clusters = detectReflectionClusters(options.projectId, currentlyValid, maxSyntheses);

  let candidatesCreated = 0;
  let candidatesSkippedExisting = 0;
  let llmCallsUsed = 0;
  let llmFallbacks = 0;
  const synthesizedIds: string[] = [];

  const allowLlm = options.useLLM !== false && (Boolean(options.synthesizeWithLLM) || isLLMEnabled());
  const owner = clusters.length > 0
    ? await resolveLocalMemoryOwner(options.dataDir, { create: true })
    : undefined;
  const ownerId = owner?.id ?? 'local-default';

  for (const cluster of clusters) {
    const evidence: LongTermMemoryEvidenceInput[] = cluster.members.map((obs) => ({
      kind: 'observation',
      referenceId: `obs:${options.projectId}:${obs.id}`,
      relation: 'derives',
      locator: `sleep-reflection:${cluster.clusterKey}`,
      capturedHash: durableObservationHash(obs),
    }));

    if (existingReflection(longTermStore, options.projectId, cluster.clusterTag, evidence, context)) {
      candidatesSkippedExisting++;
      continue;
    }

    // The page may predate a correction, including one made during another cluster's request.
    if (!cluster.members.every((member, i) => {
      const current = longTermStore.feedback.currentObservation(
        options.projectId, String(member.id), context.projectRoot, 'project', context.asOfMs,
      );
      return current && durableObservationHash(current) === evidence[i].capturedHash;
    })) continue;
    let synthesized: SynthesizedReflection | null = null;
    if (allowLlm && llmCallsUsed < maxLlmCalls) {
      llmCallsUsed++;
      try {
        const fn = options.synthesizeWithLLM ?? defaultLlmSynthesizer;
        synthesized = await withTimeout(fn(cluster), llmTimeoutMs, 'sleep-reflection LLM synthesis');
        if (!synthesized) llmFallbacks++;
      } catch {
        llmFallbacks++;
        synthesized = null;
      }
    }
    const finalInsight = synthesized ?? synthesizeReflectionHeuristic(cluster);

    const tags = [
      'sleep-reflection',
      cluster.clusterTag,
      `entity:${cluster.entityName.trim().toLowerCase() || 'general'}`,
      ...cluster.sharedConcepts.slice(0, 6),
    ];

    const result = await createLongTermMemoryCandidate({
      ...context,
      dataDir: options.dataDir,
      originProjectId: options.projectId,
      ownerId: ownerId!,
      scope: 'project',
      portability: 'project-bound',
      kind: cluster.longTermKind,
      title: finalInsight.title,
      content: finalInsight.content,
      facts: finalInsight.facts,
      tags,
      ...(finalInsight.applicability ? { applicability: finalInsight.applicability } : {}),
      origin: 'agent',
      evidence,
    }).catch(error => {
      if (error instanceof DurableSourceUnavailable) return undefined;
      throw error;
    });
    if (!result) continue;
    if (!result.created) {
      candidatesSkippedExisting++;
      continue;
    }
    synthesizedIds.push(result.memory.id);
    candidatesCreated++;
  }

  const supersededDetected = staleFindings.filter((f) => f.kind === 'superseded').length;
  const staleDetected = staleFindings.length - supersededDetected;

  return {
    scanned: scanned.length,
    clustersDetected: clusters.length,
    candidatesCreated,
    candidatesSkippedExisting,
    staleDetected,
    supersededDetected,
    evidenceCardsMarked,
    llmCallsUsed,
    llmFallbacks,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    synthesizedIds,
    staleFindings,
  };
}
