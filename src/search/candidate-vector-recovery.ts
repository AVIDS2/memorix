import type { Observation } from '../types.js';
import type { VectorRevision } from '../store/obs-store.js';
import type { EmbeddingProvider } from '../embedding/provider.js';
import { withTimeout, withTimeoutSignal } from '../timeout.js';
import {
  createSemanticIndexProfile,
  findSemanticVectorKeys,
  semanticVectorKey,
  upsertSemanticVectors,
  type SemanticVectorRecord,
} from './semantic-index.js';

export interface CandidateVectorRecoveryItem {
  observation: Observation;
  revision?: VectorRevision;
}

export interface CandidateVectorRecoveryOptions {
  dataDir: string;
  provider: EmbeddingProvider;
  candidates: readonly CandidateVectorRecoveryItem[];
  signal?: AbortSignal;
}

export const EXPLICIT_CANDIDATE_RECOVERY_LIMIT = 6;
const MAX_CANDIDATE_TEXT_CHARS = 16_000;
const CANDIDATE_EMBED_TIMEOUT_MS = 2_500;
const CANDIDATE_WRITE_TIMEOUT_MS = 1_000;

function observationEmbeddingText(observation: Observation): string {
  return [observation.title ?? '', observation.narrative ?? '', ...(observation.facts ?? [])].join(' ');
}

function isCompatibleVector(vector: unknown, dimensions: number): vector is number[] {
  return Array.isArray(vector) && vector.length === dimensions && vector.every(Number.isFinite);
}

/**
 * Recover a tiny set of missing candidate vectors during an explicit search.
 * The caller supplies only already-authorized, currently eligible observations.
 * This path never runs a remote provider and writes only the derived semantic
 * index; SQLite observations remain canonical.
 */
export async function recoverMissingCandidateVectors(
  options: CandidateVectorRecoveryOptions,
): Promise<number> {
  const { provider, dataDir, signal } = options;
  if (provider.local !== true || signal?.aborted || options.candidates.length === 0) return 0;

  const profile = createSemanticIndexProfile(provider);
  const bounded = new Map<string, CandidateVectorRecoveryItem>();
  for (const item of options.candidates) {
    const observation = item.observation;
    if (!observation.projectId || !Number.isSafeInteger(observation.id)) continue;
    const key = semanticVectorKey(observation.projectId, observation.id);
    if (!bounded.has(key)) bounded.set(key, item);
    if (bounded.size >= EXPLICIT_CANDIDATE_RECOVERY_LIMIT) break;
  }
  if (bounded.size === 0) return 0;

  const items = [...bounded.values()];
  let existing: Set<string> | null;
  try {
    existing = await findSemanticVectorKeys(dataDir, profile, items.map(({ observation }) => ({
      projectId: observation.projectId,
      observationId: observation.id,
    })));
  } catch {
    return 0;
  }
  if (!existing) return 0;

  const missing = items.filter(({ observation }) => !existing!.has(semanticVectorKey(observation.projectId, observation.id)));
  const selected = missing.map((item) => ({ item, text: observationEmbeddingText(item.observation) }))
    .filter(({ text }) => text.trim().length > 0 && text.length <= MAX_CANDIDATE_TEXT_CHARS);
  if (selected.length === 0 || signal?.aborted) return 0;

  let vectors: number[][];
  try {
    vectors = await withTimeoutSignal(
      (requestSignal) => provider.embedBatch(selected.map(({ text }) => text), {
        timeoutMs: CANDIDATE_EMBED_TIMEOUT_MS,
        retry: false,
        pinProvider: true,
        signal: requestSignal,
      }),
      CANDIDATE_EMBED_TIMEOUT_MS,
      'Candidate vector recovery',
      signal,
    );
  } catch {
    return 0;
  }
  if (signal?.aborted || vectors.length !== selected.length) return 0;

  const records: SemanticVectorRecord[] = [];
  for (let index = 0; index < selected.length; index++) {
    const { observation, revision } = selected[index].item;
    const vector = vectors[index];
    if (!isCompatibleVector(vector, provider.dimensions)) continue;
    records.push({
      observationId: observation.id,
      projectId: observation.projectId,
      status: observation.status ?? 'active',
      visibility: observation.visibility ?? 'project',
      vector,
      ...(revision ? { revision } : {}),
    });
  }
  if (records.length === 0 || signal?.aborted) return 0;

  try {
    await withTimeout(
      upsertSemanticVectors(dataDir, profile, records),
      CANDIDATE_WRITE_TIMEOUT_MS,
      'Candidate vector persistence',
    );
    return records.length;
  } catch {
    return 0;
  }
}
