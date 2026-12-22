/**
 * Memory Consolidation Engine
 *
 * Automatic cleanup resolves exact copies locally. Only explicit execution merges similar text.
 * Uses text similarity (Jaccard on token n-grams) to find clusters of related
 * observations, then merges them into a single observation preserving key facts.
 *
 * Strategy:
 * 1. Group observations by entity + type
 * 2. Within each group, compute pairwise similarity
 * 3. Cluster observations above a similarity threshold
 * 4. Merge each cluster into a consolidated observation
 * 5. Remove originals, keep the merged result
 *
 * Inspired by Engram's duplicate_count and MemCP's MAGMA consolidation.
 */

import type { Observation } from '../types.js';
import { getObservationStore, getObservationStoreDataDir, type ObservationStore, type StoreTransaction } from '../store/obs-store.js';
import { isEligibleForAutomaticDelivery } from './admission.js';
import { sourceDigest } from '../store/source-policy.js';
import { resolve } from 'node:path';

/** Default similarity threshold for merging (0.0-1.0) */
const DEFAULT_SIMILARITY_THRESHOLD = 0.45;

/** Higher threshold for high-value types — only near-duplicates should merge */
const HIGH_VALUE_SIMILARITY_THRESHOLD = 0.85;

/** Types that require much higher similarity to merge (carry unique implementation detail) */
const HIGH_VALUE_TYPES = new Set(['gotcha', 'decision', 'trade-off', 'reasoning', 'problem-solution']);

/** Minimum cluster size to trigger consolidation */
const MIN_CLUSTER_SIZE = 2;

/** Maximum observations to process in one consolidation run */
const MAX_BATCH_SIZE = 500;

/**
 * Tokenize text into word-level tokens for similarity comparison.
 */
function tokenize(text: string): Set<string> {
  return new Set(
    text
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
      .split(/\s+/)
      .filter(t => t.length > 1),
  );
}

/**
 * Compute Jaccard similarity between two sets of tokens.
 */
function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Build a text fingerprint from an observation for similarity matching.
 */
function observationFingerprint(obs: Observation): string {
  return [obs.title, obs.narrative, ...obs.facts, ...obs.concepts].join(' ');
}

/** A cluster of similar observations to be merged */
export interface ConsolidationCluster {
  /** IDs of observations in this cluster */
  ids: number[];
  /** Titles of observations in this cluster */
  titles: string[];
  /** Average pairwise similarity */
  similarity: number;
  /** The entity these belong to */
  entityName: string;
  /** The observation type */
  type: string;
}

/** Result of a consolidation run */
export interface ConsolidationResult {
  /** Number of clusters found */
  clustersFound: number;
  /** Number of observations merged */
  observationsMerged: number;
  /** Number of observations after consolidation */
  observationsAfter: number;
  /** Number of active project observations inspected in this bounded pass. */
  scanned: number;
  /** Present when another bounded pass is needed to cover this project. */
  nextCursor?: number;
  /** Details of each merge */
  merges: Array<{
    clusterId: number;
    mergedIds: number[];
    resultTitle: string;
    factCount: number;
  }>;
}

interface ConsolidationPage {
  observations: Observation[];
  nextCursor?: number;
}

export interface ConsolidationOptions {
  threshold?: number;
  limit?: number;
  afterId?: number;
  /** Use a request-scoped store when running inside a multi-project host. */
  store?: ObservationStore;
  /** Reject execution if a signed dashboard preview is stale. */
  expectedSnapshot?: string;
}

function clampBatchSize(limit: number | undefined): number {
  if (!Number.isFinite(limit)) return MAX_BATCH_SIZE;
  return Math.min(MAX_BATCH_SIZE, Math.max(1, Math.floor(limit!)));
}

function clampCursor(afterId: number | undefined): number {
  if (!Number.isFinite(afterId)) return 0;
  return Math.max(0, Math.floor(afterId!));
}

async function loadConsolidationPage(
  projectId: string,
  options: ConsolidationOptions,
): Promise<ConsolidationPage> {
  const limit = clampBatchSize(options.limit);
  const store = options.store ?? getObservationStore();
  const page = await store.loadByProject(projectId, {
    status: 'active',
    afterId: clampCursor(options.afterId),
    limit: limit + 1,
  });
  const hasMore = page.length > limit;
  const observations = hasMore ? page.slice(0, limit) : page;
  return hasMore && observations.length > 0
    ? { observations, nextCursor: observations[observations.length - 1].id }
    : { observations };
}

function ordinaryObservation(obs: Observation): boolean {
  return (obs.status ?? 'active') === 'active' && (obs.visibility ?? 'project') === 'project'
    && isEligibleForAutomaticDelivery(obs) && obs.valueCategory !== 'ephemeral'
    && !obs.topicKey && obs.supersededBy == null && !obs.validUntil && (!obs.validFrom || obs.validFrom === obs.createdAt)
    && !obs.spatialContext && !obs.executionOutcome && !obs.progress && !obs.attachments?.length
    && obs.source !== 'git' && !obs.commitHash && !obs.relatedCommits?.length && !obs.relatedEntities?.length;
}

function protectedIds(store: ObservationStore, projectId: string, ids: number[]): Set<number> {
  // Backends without review metadata cannot authorize a merge.
  return store.consolidationProtectedIds?.(projectId, ids) ?? new Set(ids);
}

async function recheckMembers(
  tx: StoreTransaction, store: ObservationStore, projectId: string,
  observations: Observation[], ids: number[],
): Promise<Map<number, Observation>> {
  const planned = new Map(observations.map(item => [item.id, JSON.stringify(item)]));
  const rows = await Promise.all(ids.map(id => tx.getById(id)));
  const protectedNow = protectedIds(store, projectId, ids);
  const result = new Map<number, Observation>();
  for (const [index, row] of rows.entries()) {
    const id = ids[index];
    if (!row || row.projectId !== projectId || protectedNow.has(id)
        || !ordinaryObservation(row) || JSON.stringify(row) !== planned.get(id)) {
      throw new ConsolidationChangedError();
    }
    result.set(id, row);
  }
  return result;
}

/** Background work can retire a duplicate, never merge text or remove a source ID. */
export async function resolveExactCopies(
  dataDir: string, projectId: string, options: { afterId: number; limit: number },
): Promise<{ nextCursor?: number }> {
  const store = getObservationStore();
  if (resolve(getObservationStoreDataDir()) !== resolve(dataDir)) {
    throw new Error('Consolidation store does not match the maintenance target.');
  }
  const { observations, nextCursor } = await loadConsolidationPage(projectId, { ...options, store });
  const groups = new Map<string, Observation[]>();
  for (const item of observations) {
    if (item.projectId !== projectId || !ordinaryObservation(item)) continue;
    // Only ignore row identity, write bookkeeping and the default creation-time validity.
    // Preserve case, punctuation, source, owner, session, array order and all new fields.
    const { id: _id, createdAt: _created, updatedAt: _updated, writeGeneration: _generation,
      validFrom: _start, ...content } = item;
    const key = JSON.stringify(content);
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  const repeated = [...groups.values()].filter(group => group.length > 1);
  if (!repeated.length) return { nextCursor };
  const held = protectedIds(store, projectId, repeated.flatMap(group => group.map(item => item.id)));
  const allowed = repeated.filter(group => group.every(item => !held.has(item.id)));
  if (!allowed.length) return { nextCursor };
  await store.atomic(async tx => {
    const ids = allowed.flatMap(group => group.map(item => item.id));
    await recheckMembers(tx, store, projectId, observations, ids);
    for (const group of allowed) {
      group.sort(newestFirst);
      for (const copy of group.slice(1)) {
        if (!await tx.setStatus(copy.id, 'resolved', 'active')) {
          throw new Error('Consolidation candidate changed during cleanup.');
        }
        await tx.enqueueMaintenanceJob?.({
          projectId, kind: 'observation-project', dedupeKey: `observation-project:${copy.id}`,
          payload: { observationId: copy.id },
        });
      }
    }
  });
  return { nextCursor };
}

function newestFirst(a: Observation, b: Observation): number {
  return Date.parse(b.updatedAt || b.createdAt) - Date.parse(a.updatedAt || a.createdAt) || b.id - a.id;
}

function findClusters(observations: Observation[], threshold: number, store: ObservationStore, projectId: string): ConsolidationCluster[] {
  // Pending automatic evidence must stay individually inspectable until its
  // source-backed qualification step completes. Consolidating it first would
  // erase the evidence grain the control plane still needs to audit.
  // Consolidation is a project-level maintenance action. Personal notes and
  // targeted handoffs must remain individually inspectable and are never
  // merged by a background job or another agent's manual cleanup.
  const scoped = observations.filter(item => item.projectId === projectId && ordinaryObservation(item));
  const held = protectedIds(store, projectId, scoped.map(item => item.id));
  const eligible = scoped.filter(item => !held.has(item.id));
  if (eligible.length < MIN_CLUSTER_SIZE) return [];

  const groups = new Map<string, Observation[]>();
  for (const obs of eligible) {
    const key = JSON.stringify([obs.entityName, obs.type, obs.sessionId, obs.source, obs.sourceDetail, obs.createdByAgentId]);
    const group = groups.get(key) ?? [];
    group.push(obs);
    groups.set(key, group);
  }

  const clusters: ConsolidationCluster[] = [];
  for (const group of groups.values()) {
    if (group.length < MIN_CLUSTER_SIZE) continue;

    const groupType = group[0].type;
    const effectiveThreshold = HIGH_VALUE_TYPES.has(groupType)
      ? Math.max(threshold, HIGH_VALUE_SIMILARITY_THRESHOLD)
      : threshold;
    const fingerprints = group.map(obs => ({ obs, tokens: tokenize(observationFingerprint(obs)) }));
    const clustered = new Set<number>();

    for (let i = 0; i < fingerprints.length; i++) {
      if (clustered.has(fingerprints[i].obs.id)) continue;

      const cluster: Observation[] = [fingerprints[i].obs];
      let totalSim = 0;
      let simCount = 0;
      for (let j = i + 1; j < fingerprints.length; j++) {
        if (clustered.has(fingerprints[j].obs.id)) continue;
        const sim = jaccardSimilarity(fingerprints[i].tokens, fingerprints[j].tokens);
        if (sim >= effectiveThreshold) {
          cluster.push(fingerprints[j].obs);
          totalSim += sim;
          simCount++;
        }
      }

      if (cluster.length >= MIN_CLUSTER_SIZE) {
        for (const obs of cluster) clustered.add(obs.id);
        clusters.push({
          ids: cluster.map(o => o.id),
          titles: cluster.map(o => o.title),
          similarity: simCount > 0 ? totalSim / simCount : 0,
          entityName: cluster[0].entityName,
          type: cluster[0].type,
        });
      }
    }
  }

  return clusters;
}

export class ConsolidationChangedError extends Error {
  constructor() {
    super('Consolidation candidates changed. Refresh the preview before retrying.');
  }
}

async function prepareConsolidation(projectId: string, opts?: ConsolidationOptions) {
  const store = opts?.store ?? getObservationStore();
  const page = await loadConsolidationPage(projectId, { ...opts, store });
  const clusters = findClusters(page.observations, opts?.threshold ?? DEFAULT_SIMILARITY_THRESHOLD, store, projectId);
  const groups = clusters.map(cluster => cluster.ids);
  const members = new Set(groups.flat());
  const snapshot = sourceDigest(JSON.stringify([groups, page.observations.filter(item => members.has(item.id))]));
  return { store, page, clusters, snapshot };
}

export async function previewConsolidation(projectId: string, opts?: ConsolidationOptions) {
  const { clusters, snapshot } = await prepareConsolidation(projectId, opts);
  return { clusters, snapshot };
}

/**
 * Find clusters of similar observations that could be consolidated.
 * Does NOT modify data — use this for preview / dry run.
 */
export async function findConsolidationCandidates(
  _projectDir: string,
  projectId: string,
  opts?: ConsolidationOptions,
): Promise<ConsolidationCluster[]> {
  return (await previewConsolidation(projectId, opts)).clusters;
}

/**
 * Execute consolidation — merge clusters into single observations.
 *
 * For each cluster:
 * 1. Keep the most recent observation as the "primary"
 * 2. Merge facts, files, concepts from all members (deduplicated)
 * 3. Create a consolidated narrative
 * 4. Remove the other members
 */
export async function executeConsolidation(
  _projectDir: string,
  projectId: string,
  opts?: ConsolidationOptions,
): Promise<ConsolidationResult> {
  const { store, page, clusters, snapshot } = await prepareConsolidation(projectId, opts);
  if (opts?.expectedSnapshot !== undefined && snapshot !== opts.expectedSnapshot) {
    throw new ConsolidationChangedError();
  }

  if (clusters.length === 0) {
    return {
      clustersFound: 0,
      observationsMerged: 0,
      observationsAfter: await store.countByProject(projectId),
      scanned: page.observations.length,
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      merges: [],
    };
  }

  const result: ConsolidationResult = {
    clustersFound: clusters.length,
    observationsMerged: 0,
    observationsAfter: 0,
    scanned: page.observations.length,
    ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
    merges: [],
  };

  await store.atomic(async (tx) => {
    const checked = await recheckMembers(tx, store, projectId, page.observations, clusters.flatMap(c => c.ids));
    const idsToRemove = new Set<number>();
    const updated = new Map<number, Observation>();

    for (let ci = 0; ci < clusters.length; ci++) {
      const cluster = clusters[ci];
      const members = cluster.ids.map(id => checked.get(id)!).sort(newestFirst);
      const primary = members[0];
      const others = members.slice(1);

      // Merge facts (deduplicated)
      const allFacts = new Set(primary.facts);
      for (const other of others) {
        for (const fact of other.facts) allFacts.add(fact);
      }

      // Merge files (deduplicated, case-insensitive)
      const fileSet = new Set(primary.filesModified.map(f => f.toLowerCase()));
      const allFiles = [...primary.filesModified];
      for (const other of others) {
        for (const f of other.filesModified) {
          if (!fileSet.has(f.toLowerCase())) {
            fileSet.add(f.toLowerCase());
            allFiles.push(f);
          }
        }
      }

      // Merge concepts (deduplicated)
      const conceptSet = new Set(primary.concepts);
      for (const other of others) {
        for (const c of other.concepts) conceptSet.add(c);
      }

      // Build consolidated narrative
      const narrativeParts = [primary.narrative];
      for (const other of others) {
        if (other.narrative !== primary.narrative) {
          narrativeParts.push(`[Consolidated from #${other.id}] ${other.narrative}`);
        }
      }

      // Update primary
      primary.facts = [...allFacts];
      primary.filesModified = allFiles;
      primary.concepts = [...conceptSet];
      primary.narrative = narrativeParts.join('\n\n');
      primary.updatedAt = new Date().toISOString();
      primary.revisionCount = (primary.revisionCount ?? 1) + others.length;
      updated.set(primary.id, primary);

      // Mark others for removal
      for (const other of others) {
        idsToRemove.add(other.id);
      }

      result.observationsMerged += others.length;
      result.merges.push({
        clusterId: ci,
        mergedIds: cluster.ids,
        resultTitle: primary.title,
        factCount: primary.facts.length,
      });
    }

    const updatedList = [...updated.values()];
    const removedList = [...idsToRemove];
    await Promise.all(updatedList.map((observation) => tx.update(observation)));
    await Promise.all(removedList.map((id) => tx.remove(id)));
    await Promise.all(updatedList.map((observation) => tx.enqueueMaintenanceJob?.({
      projectId,
      kind: 'observation-project',
      dedupeKey: `observation-project:${observation.id}`,
      payload: { observationId: observation.id },
    })));
    if (updatedList.length > 0) {
      await tx.enqueueMaintenanceJob?.({
        projectId,
        kind: 'vector-backfill',
        dedupeKey: 'vector-backfill',
        payload: { limit: 12 },
      });
    }
    await Promise.all(removedList.map((id) => tx.enqueueMaintenanceJob?.({
      projectId,
      kind: 'observation-project',
      dedupeKey: `observation-project:${id}`,
      payload: { observationId: id, deleted: true },
    })));
  });

  result.observationsAfter = await store.countByProject(projectId);

  return result;
}
