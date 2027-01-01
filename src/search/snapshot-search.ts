import type { RetrievalQuality } from '../types.js';
import { terms } from './conversation.js';
import { applyIntentBoost, detectQueryIntent } from './intent-detector.js';
import { queryOverlapTokens, textOverlap } from './match-reasons.js';
import { rerankMemoryPassages } from './passage-ranking.js';
import { createSemanticIndexProfile, hasProjectVectors, searchSemanticVectors } from './semantic-index.js';

export interface SnapshotDocument {
  id: number;
  projectId: string;
  title: string;
  narrative: string;
  type?: string;
}

export interface SnapshotSearchOptions<T extends SnapshotDocument> {
  projectId: string;
  /** The caller supplies only authorized, current, redacted documents from the same snapshot. */
  documents: () => Iterable<T>;
  /** Optional conservative candidate view for fast keyword search. */
  keywordDocuments?: (tokens: readonly string[], titleLimit?: number) => Iterable<T>;
  query: string;
  mode: 'keyword' | 'vector' | 'hybrid';
  quality: RetrievalQuality;
  limit: number;
  semantic?: {
    dataDir: string;
    provider: string;
    dimensions: number;
    excludeIds?: number[];
    embedQuery: (text: string) => Promise<number[]>;
  };
}

async function nearest<T extends SnapshotDocument>(
  { projectId, semantic, mode }: SnapshotSearchOptions<T>, query: string, window: number,
) {
  if (mode === 'keyword' || !semantic) return [];
  const { dataDir, provider, dimensions, excludeIds } = semantic;
  if (!provider || !Number.isSafeInteger(dimensions) || dimensions < 1) throw new Error('Invalid semantic profile');
  const profile = createSemanticIndexProfile({ name: provider, dimensions });
  if (!await hasProjectVectors(dataDir, profile, projectId, excludeIds)) return [];
  const vector = await semantic.embedQuery(query);
  if (vector.length !== dimensions || !vector.every(Number.isFinite)) throw new Error('Invalid query vector');
  const scope = excludeIds?.length ? { projectId, excludeIds } : projectId;
  const hits = await searchSemanticVectors({ dataDir, profile, projectId: scope, vector, limit: window });
  const excluded = new Set(excludeIds);
  return (hits ?? []).filter(hit => hit.projectId === projectId && !excluded.has(hit.observationId));
}

/**
 * Read an existing index without starting the store, model discovery or candidate recovery.
 * A vector row is never a source of documents. Intersect both rankings with the caller's view.
 */
export async function searchSnapshot<T extends SnapshotDocument>(options: SnapshotSearchOptions<T>) {
  const { projectId, documents, mode, quality, limit } = options;
  const query = options.query.trim();
  if (!projectId.trim() || !query || query.length > 512 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
      !['keyword', 'vector', 'hybrid'].includes(mode) || !['fast', 'balanced', 'thorough'].includes(quality)) {
    throw new RangeError('Invalid snapshot search');
  }
  const window = limit * (quality === 'fast' ? 1 : quality === 'balanced' ? 3 : 6);
  const intent = detectQueryIntent(query);
  const phrase = query.normalize('NFKC').toLowerCase();
  const tokens = [...new Set([...terms(phrase), ...queryOverlapTokens(phrase)])].slice(0, 64);
  const hits = await nearest(options, query, window);
  if (mode === 'vector' && !hits.length) throw new Error('No matching project vector index');
  const ranks = new Map(hits.map((hit, index) => [hit.observationId, index]));
  const semantic = new Map<number, T>();
  const lexical: { doc: T; score: number }[] = [];
  const compare = (a: { score: number }, b: { score: number }) => b.score - a.score;
  // A title phrase contributes at most 8, and each token can contribute 2
  // from the title and 1 from the body. Include the default type multiplier.
  const fastKeyword = mode === 'keyword' && quality === 'fast';
  const upperBound = fastKeyword ? Math.max(...['', ...Object.keys(intent.typeBoosts)].map(type =>
    applyIntentBoost(8 + 3 * tokens.length, type, intent))) : Infinity;
  let maximumScores = 0;
  // Without a type boost, a single-token title hit scores at least 10.
  // Only a body match can beat it. Later ties lose by stable input order.
  const titleLimit = intent.confidence < 0.3 && tokens.length === 1 && tokens[0] === phrase ? limit : undefined;
  // A phrase match must also match a token before a token-only prefilter is safe.
  const candidates = fastKeyword && options.keywordDocuments
    && tokens.some(token => phrase.includes(token)) ? options.keywordDocuments(tokens, titleLimit) : documents();
  for (const doc of candidates) {
    if (doc.projectId !== projectId) continue;
    if (ranks.has(doc.id)) semantic.set(doc.id, doc);
    if (mode === 'vector') continue;
    const title = doc.title.normalize('NFKC').toLowerCase();
    const body = doc.narrative.normalize('NFKC').toLowerCase();
    const exact = title.includes(phrase) ? 8 : body.includes(phrase) ? 4 : 0;
    const score = exact + 2 * textOverlap(title, tokens) + textOverlap(body, tokens);
    if (!score) continue;
    const boosted = applyIntentBoost(score, doc.type ?? '', intent);
    lexical.push({ doc, score: boosted });
    // Stable sorting preserves input order for ties. Once the fast keyword
    // window is full of maximum scores, no later document can enter it.
    if (fastKeyword && boosted === upperBound && ++maximumScores >= window) break;
    // Bound retained documents even when the query matches the whole project.
    if (lexical.length >= window * 2) lexical.sort(compare).length = window;
  }
  lexical.sort(compare);
  const keyword = lexical.slice(0, window).map(hit => hit.doc);
  if (quality === 'thorough' && keyword.length > 1) {
    const passages = keyword.slice(0, 20).map(doc => ({
      id: doc.id, turns: [{ role: 'excerpt' as const, text: (doc.title + '\n' + doc.narrative).slice(0, 8192) }],
    }));
    const top = new Map(keyword.map(doc => [doc.id, doc]));
    keyword.splice(0, passages.length, ...rerankMemoryPassages(query, passages).map(row => top.get(row.id)!));
  }

  // Reciprocal rank fusion avoids comparing lexical scores and vector distances directly.
  const fused = new Map<number, { doc: T; score: number }>();
  const add = (doc: T, rank: number) => {
    const score = (fused.get(doc.id)?.score ?? 0) + 1 / (60 + rank + 1);
    fused.set(doc.id, { doc, score });
  };
  keyword.forEach(add);
  let rank = 0;
  for (const id of ranks.keys()) {
    const doc = semantic.get(id);
    if (doc) add(doc, rank++);
  }
  const entries = [...fused.values()].sort(compare).slice(0, limit).map(hit => hit.doc);
  const vectorUsed = entries.some(entry => semantic.has(entry.id));
  const backend = mode === 'hybrid' && !vectorUsed ? 'keyword' : mode;
  return { entries, retrieval: { backend, vectorUsed, quality, intent: intent.intent } };
}
