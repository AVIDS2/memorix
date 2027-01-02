import { randomUUID } from 'node:crypto';
import { countTextTokens, truncateToTokenBudget } from '../compact/token-budget.js';
import type { EmbeddingProvider } from '../embedding/provider.js';
import { withTimeoutSignal } from '../timeout.js';
import { sanitizeCredentials } from './secret-filter.js';
import type { Observation } from '../types.js';
import { resolveLocalMemoryOwner } from './owner.js';
import {
  currentDurableSources, isPortableSource, durableObservationHash, DurableSourceUnavailable, existingDerivation, type DurableSourceContext,
} from './long-term-sources.js';
import { needsConfirmation } from './formation/evidence.js';
import { canManageObservation } from './visibility.js';
import { LongTermMemoryStore } from './long-term-store.js';
import { distinctFieldMatch, hanEvidence, intentClauses, positiveClauses, standoutSimilarity, type ClauseMatch } from './long-term-match.js';
import {
  LONG_TERM_MEMORY_EVIDENCE_KINDS,
  LONG_TERM_MEMORY_EVIDENCE_RELATIONS,
  LONG_TERM_MEMORY_KINDS,
  LONG_TERM_MEMORY_PORTABILITIES,
  LONG_TERM_MEMORY_SCOPES,
  type CreateLongTermMemoryInput,
  type DurableRetrievalDiagnostics,
  type LongTermMemory,
  type LongTermMemoryEvidence,
  type LongTermMemoryEvidenceInput,
  type LongTermMemoryKind,
  type LongTermMemoryPortability,
  type LongTermMemoryReader,
  type LongTermMemoryScope,
  type LongTermMemorySelection,
} from './long-term-types.js';

const MAX_TEXT_LENGTH = 12_000;
const MAX_LIST_ITEMS = 40;
const MAX_RETRIEVAL_CANDIDATES = 1_000;
const MAX_SEMANTIC_CANDIDATES = 48;
const SEMANTIC_RETRIEVAL_TIMEOUT_MS = 1_800;
const LOCAL_READ_LIMIT_MS = 30_000;
const MIN_SEMANTIC_SIMILARITY = 0.58;

const STOP_TERMS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'when', 'what',
  '如何', '什么', '这个', '那个', '我们', '项目', '进行', '需要', '继续', '处理',
]);

function isOneOf<T extends readonly string[]>(value: unknown, values: T): value is T[number] {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

function compactText(value: string, field: string, max = MAX_TEXT_LENGTH): string {
  if (typeof value !== 'string') throw new Error('Long-term memory ' + field + ' must be text.');
  const safe = sanitizeCredentials(value).replace(/\s+/g, ' ').trim();
  if (!safe) throw new Error('Long-term memory ' + field + ' is required.');
  if (safe.length > max) throw new Error('Long-term memory ' + field + ' is too long.');
  return safe;
}

function compactList(values: string[] | undefined, field: string): string[] {
  if (!values) return [];
  if (!Array.isArray(values)) throw new Error('Long-term memory ' + field + ' must be an array.');
  return [...new Set(values
    .filter((value): value is string => typeof value === 'string')
    .map(value => compactText(value, field, 500)))]
    .slice(0, MAX_LIST_ITEMS);
}

function normalizeEvidence(input: LongTermMemoryEvidenceInput[]): LongTermMemoryEvidenceInput[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new Error('A long-term memory requires at least one source evidence reference.');
  }
  return input.map((evidence) => {
    if (!evidence || !isOneOf(evidence.kind, LONG_TERM_MEMORY_EVIDENCE_KINDS)) {
      throw new Error('Long-term memory evidence kind is invalid.');
    }
    if (!isOneOf(evidence.relation, LONG_TERM_MEMORY_EVIDENCE_RELATIONS)) {
      throw new Error('Long-term memory evidence relation is invalid.');
    }
    return {
      kind: evidence.kind,
      referenceId: compactText(evidence.referenceId, 'evidence reference', 1_000),
      relation: evidence.relation,
      ...(evidence.locator ? { locator: compactText(evidence.locator, 'evidence locator', 1_000) } : {}),
      ...(evidence.capturedHash ? { capturedHash: compactText(evidence.capturedHash, 'evidence hash', 1_000) } : {}),
    };
  });
}

function assertScope(scope: unknown): asserts scope is LongTermMemoryScope {
  if (!isOneOf(scope, LONG_TERM_MEMORY_SCOPES)) throw new Error('Long-term memory scope is invalid.');
}

function assertKind(kind: unknown): asserts kind is LongTermMemoryKind {
  if (!isOneOf(kind, LONG_TERM_MEMORY_KINDS)) throw new Error('Long-term memory kind is invalid.');
}

function assertPortability(value: unknown): asserts value is LongTermMemoryPortability {
  if (!isOneOf(value, LONG_TERM_MEMORY_PORTABILITIES)) {
    throw new Error('Long-term memory portability is invalid.');
  }
}

function assertPortableEvidence(scope: LongTermMemoryScope, portability: LongTermMemoryPortability, evidence: LongTermMemoryEvidenceInput[]): void {
  if (portability !== 'portable') return;
  if (scope !== 'user') {
    throw new Error('Only user-scoped long-term memories may be portable across projects.');
  }
  if (evidence.some(item => !isPortableSource(item))) {
    throw new Error('Portable user memory may only use manual or user-confirmed evidence; project code, Git, observation, test, session, claim, and workflow evidence must remain project-bound.');
  }
}

function requireTeamReader(scope: LongTermMemoryScope, reader?: LongTermMemoryReader): void {
  if (scope === 'team' && reader?.isTeamMember !== true) {
    throw new Error('Team long-term memory requires an explicit active team identity for this project.');
  }
}

function matchesScope(memory: LongTermMemory, reader: LongTermMemoryReader): boolean {
  if (memory.scope === 'project') return memory.originProjectId === reader.projectId;
  if (memory.scope === 'team') {
    return memory.originProjectId === reader.projectId && reader.isTeamMember === true;
  }
  if (!reader.ownerId || memory.ownerId !== reader.ownerId) return false;
  return memory.portability === 'portable' || memory.originProjectId === reader.projectId;
}

export function canReadLongTermMemory(memory: LongTermMemory, reader: LongTermMemoryReader): boolean {
  return matchesScope(memory, reader);
}

export function isEligibleLongTermMemory(memory: LongTermMemory): boolean {
  return memory.state === 'qualified' || memory.state === 'approved';
}

function taskTerms(task: string): string[] {
  // The matcher uses default Unicode casing, with no locale-specific tailoring.
  const matches = task.toLowerCase().match(/[\p{L}\p{N}_./:-]+/gu) ?? [];
  return [...new Set(matches.filter(term => term.length > 1 && !STOP_TERMS.has(term)))].slice(0, 16);
}

function kindFitScore(kind: LongTermMemoryKind, task: string): number {
  const normalized = task.toLowerCase();
  const hints: Record<LongTermMemoryKind, string[]> = {
    episodic: ['resume', 'continue', 'handoff', 'previous', 'session', '接手', '继续', '交接', '上次', '会话'],
    semantic: ['why', 'what', 'architecture', 'design', 'decision', 'reason', '为什么', '是什么', '架构', '设计', '决策', '原因'],
    procedural: ['how', 'steps', 'procedure', 'run', 'release', 'publish', 'verify', 'implement', '流程', '步骤', '发布', '验证', '修复', '实现'],
  };
  return hints[kind].some(hint => normalized.includes(hint)) ? 1 : 0;
}

function validationFreshnessScore(memory: LongTermMemory): number {
  const validatedAt = memory.lastValidatedAt ?? memory.approvedAt ?? memory.qualifiedAt;
  if (!validatedAt) return 0;
  const time = Date.parse(validatedAt);
  if (!Number.isFinite(time)) return 0;
  const ageDays = Math.max(0, Date.now() - time) / (24 * 60 * 60 * 1000);
  if (ageDays <= 30) return 0.35;
  if (ageDays <= 90) return 0.15;
  return 0;
}

function scoreForTask(memory: LongTermMemory, task: string, terms: string[]) {
  if (terms.length === 0) return undefined;
  const title = memory.title.toLowerCase();
  const content = memory.content.toLowerCase();
  const facts = memory.facts.length ? memory.facts.join(' ').toLowerCase() : '';
  const tags = memory.tags.length ? memory.tags.join(' ').toLowerCase() : '';
  const applicability = (memory.applicability ?? '').toLowerCase();
  let score = memory.state === 'approved' ? 0.5 : 0;
  const matched: string[] = [];
  for (const term of terms) {
    let termScore = 0;
    if (title.includes(term)) termScore += 5;
    if (tags.includes(term)) termScore += 4;
    if (applicability.includes(term)) termScore += 3;
    if (facts.includes(term)) termScore += 2;
    if (content.includes(term)) termScore += 1;
    if (termScore > 0) {
      score += termScore;
      matched.push(term);
    }
  }
  if (matched.length === 0) return undefined;
  score += kindFitScore(memory.kind, task);
  const freshnessScore = validationFreshnessScore(memory);
  score += freshnessScore;
  const kindLabel = memory.kind === 'procedural' ? 'procedure' : memory.kind === 'semantic' ? 'fact' : 'episode';
  const freshness = freshnessScore > 0 ? '; recently validated' : '';
  return { score, matched, reason: kindLabel + ' matches ' + matched.slice(0, 3).join(', ') + freshness };
}

/** Shared lexical evidence. Authentication and source checks belong to the caller. */
function prepareLexicalTask(task: string) {
  const literalTask = task.normalize('NFKC').toLowerCase();
  const { positive, restricted, excluded } = positiveClauses(task);
  const terms = taskTerms(positive);
  const evidence = hanEvidence(positive);
  const exclusions = hanEvidence(excluded.join(' '));
  const specified = /(?:就叫|就用|指定为|设为|设置为|固定为)\s*\S+/u.test(positive);
  const han = /\p{Script=Han}/u.test(positive);
  const match = (memory: LongTermMemory) => {
    const lexical = scoreForTask(memory, positive, terms);
    const phrases = evidence(memory);
    const exact = memory.title.normalize('NFKC').toLowerCase() === literalTask;
    const condition = specified && phrases.corroborated ? memory.applicability ?? '' : '';
    const requiresDefault = /未(?:被|明确)?(?:指定|提供|给出)/u.test(condition);
    const explicitValue = /(?:明确|已经|已)(?:指定|给出|提供)/u.test(condition);
    const scope = [memory.title, memory.applicability, ...memory.tags].join(' ').normalize('NFKC').toLowerCase();
    const suppressed = !exact && (requiresDefault || excluded.some(action => scope.includes(action)));
    const literal = exact || explicitValue || (lexical && (!han || lexical.matched.length > 1 || terms.length === 1));
    return { lexical, phrases, exact, explicitValue, suppressed, literal };
  };
  return { positive, restricted, excluded, exclusions, han, specified, match };
}

/** Match only records whose caller has already verified authorization and provenance. */
export function createAuthorizedLongTermMatcher(task: string): (memory: LongTermMemory) => { score: number; reason: string } | undefined {
  const trimmed = task.trim();
  const prepared = prepareLexicalTask(trimmed);
  return memory => {
    if (!trimmed || memory.scope !== 'user' || !isEligibleLongTermMemory(memory)) return;
    const { lexical, phrases, exact, explicitValue, suppressed, literal } = prepared.match(memory);
    if (suppressed) return;
    // A positive request to inspect a subject does not cancel a prohibition
    // on changing it. Require a whole title or two independent scope pairs.
    if (prepared.restricted) {
      const title = memory.title.normalize('NFKC').trim().toLowerCase();
      if ((title.length >= 2 && prepared.excluded.some(action => action.includes(title))) ||
          prepared.exclusions(memory).focusHits.size >= 2) return;
    }
    // A supplied English value must not be replaced by a default preference.
    // This conservative remote-only check does not change local selection.
    if (/\b(?:set|name|call)\b.{0,120}\b(?:to|as)\b\s+\S+/iu.test(prepared.positive)
      && /\b(?:no\s+\w+\s+(?:is\s+)?(?:specified|provided|given)|not\s+(?:specified|provided|given)|unspecified)\b/iu.test(memory.applicability ?? '')
      && (lexical?.matched.length ?? 0) >= 2) return;
    if (!literal && !phrases.supported) return;
    const phraseScore = phrases.supported || explicitValue ? Math.min(10, phrases.priority) : 0;
    return {
      score: exact ? 20 : Math.min(10, Math.max(literal ? lexical?.score ?? 0 : 0, phraseScore)),
      reason: [exact ? 'exact title' : lexical?.reason, explicitValue ? 'explicit scope' : phrases.supported ? 'phrase match' : '']
        .filter(Boolean).join('; '),
    };
  };
}

type LongTermEmbeddingProvider = Pick<EmbeddingProvider, 'embedBatch' | 'getCachedEmbeddings' | 'local'>;

interface LocalQuery {
  controller: AbortController;
  result: Promise<number[][]>;
  users: number;
  checkpointFailed: boolean;
}

// Only the caller's query vectors can be shared. Each read owns its document
// candidates, permission checks, scoring and receipts, even if it joins a load.
const localQueries = new WeakMap<LongTermEmbeddingProvider, Map<string, LocalQuery>>();

async function localQuery(
  provider: LongTermEmbeddingProvider, texts: string[], scope: string, signal: AbortSignal,
  timeoutMs: number, report: DurableRetrievalDiagnostics,
): Promise<number[][]> {
  const key = JSON.stringify([scope, texts]);
  const pending = localQueries.get(provider) ?? new Map<string, LocalQuery>();
  localQueries.set(provider, pending);
  let job = pending.get(key);
  if (!job) {
    const controller = new AbortController();
    const entry: LocalQuery = {
      controller, users: 0, checkpointFailed: false,
      result: Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return provider.embedBatch(texts, {
          timeoutMs, signal: controller.signal, retry: false, pinProvider: true, checkpoint: true,
          onCheckpointFailure: () => { entry.checkpointFailed = true; },
        });
      }),
    };
    pending.set(key, entry);
    job = entry;
  }
  const active = job;
  active.users++;
  const release = () => {
    if (--active.users === 0) {
      pending.delete(key);
      if (signal.aborted) active.controller.abort(signal.reason);
    }
  };
  signal.addEventListener('abort', release, { once: true });
  try {
    const vectors = await active.result;
    signal.throwIfAborted();
    if (active.checkpointFailed) report.checkpointFailed = true;
    return vectors;
  } finally {
    signal.removeEventListener('abort', release);
    if (!signal.aborted) release();
  }
}

function semanticText(memory: LongTermMemory): string {
  return sanitizeCredentials([
    memory.title,
    memory.applicability,
    memory.tags.join(' '),
    memory.facts.join(' '),
    memory.content,
  ].filter((value): value is string => Boolean(value)).join('\n'))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT_LENGTH);
}

function cosineSimilarity(left: number[], right: number[]): number {
  if (left.length === 0 || left.length !== right.length) return 0;
  let dot = 0;
  let leftMagnitude = 0;
  let rightMagnitude = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
    dot += a * b;
    leftMagnitude += a * a;
    rightMagnitude += b * b;
  }
  if (leftMagnitude === 0 || rightMagnitude === 0) return 0;
  return dot / Math.sqrt(leftMagnitude * rightMagnitude);
}

function semanticSelection(memory: LongTermMemory, similarity: number, task: string): { score: number; reason: string } | undefined {
  const kindLabel = memory.kind === 'procedural' ? 'procedure' : memory.kind === 'semantic' ? 'fact' : 'episode';
  const freshness = validationFreshnessScore(memory) > 0 ? '; recently validated' : '';
  return {
    score: similarity * 10 + (memory.state === 'approved' ? 0.5 : 0) + kindFitScore(memory.kind, task) + validationFreshnessScore(memory),
    reason: kindLabel + ' semantic match ' + similarity.toFixed(2) + freshness,
  };
}

/** The cold limit bounds generation, not the number of cached candidates we can score. */
async function semanticScores(
  task: string, eligible: LongTermMemory[], stillCurrent: (memory: LongTermMemory) => boolean,
  report: DurableRetrievalDiagnostics, clauses: Map<string, ClauseMatch>[], localOnly: boolean,
  explicit: LongTermEmbeddingProvider | null | undefined, scope: string,
  interactive: boolean, parentSignal?: AbortSignal,
): Promise<Map<string, number>> {
  const scores = new Map<string, number>();
  const started = Date.now();
  let deadline = started + SEMANTIC_RETRIEVAL_TIMEOUT_MS;
  const remaining = () => deadline - Date.now();
  const phase = new AbortController();
  const parent = parentSignal ? AbortSignal.any([phase.signal, parentSignal]) : phase.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Only an uncached loopback probe or local query can borrow time. The
  // outer deadline caps the entire operation, including document scoring.
  const arm = (duration: number) => {
    clearTimeout(timer);
    deadline = Math.min(started + LOCAL_READ_LIMIT_MS, Date.now() + duration);
    timer = setTimeout(() => phase.abort(new Error('Durable retrieval timed out')), remaining());
    return remaining();
  };
  if (interactive) arm(SEMANTIC_RETRIEVAL_TIMEOUT_MS);
  let local = false;
  report.stage = 'init';
  try {
    parent.throwIfAborted();
    await withTimeoutSignal(async signal => {
      const check = () => {
        signal.throwIfAborted();
        if (remaining() <= 0) throw new Error('Durable retrieval timed out');
      };
      let provider = explicit;
      if (provider === undefined) {
        const { getEmbeddingProvider } = await import('../embedding/provider.js');
        check();
        provider = await getEmbeddingProvider({
          requestTimeoutMs: remaining(), retry: false, signal, localOnly,
          localProbeBudget: () => {
            signal.throwIfAborted();
            local = true;
            return interactive ? arm(LOCAL_READ_LIMIT_MS) : remaining();
          },
        });
        signal.throwIfAborted();
        if (interactive && local) arm(SEMANTIC_RETRIEVAL_TIMEOUT_MS);
      }
      check();
      report.initMs = Date.now() - started;
      if (!provider) {
        report.status = 'unavailable';
        return;
      }
      local = provider.local === true;
      const cacheOnly = localOnly && provider.local !== true && (explicit === undefined || provider.local === false);
      if (cacheOnly) report.cacheOnly = true;
      const embed = (texts: string[]) => {
        check();
        return provider.embedBatch(texts, {
          timeoutMs: remaining(), retry: false, signal, pinProvider: true, checkpoint: true,
          onCheckpointFailure: () => { report.checkpointFailed = true; },
        });
      };
      // Providers without a document cache cannot carry progress between calls.
      // Keep their single, bounded batch and the same revalidation contract.
      if (!provider.getCachedEmbeddings) {
        if (cacheOnly) return;
        const batch = eligible.slice(0, MAX_SEMANTIC_CANDIDATES).filter(stillCurrent);
        if (!batch.length) return;
        report.stage = 'documents';
        const [query, ...vectors] = await embed([task, ...batch.map(semanticText)]);
        check();
        if (!query || vectors.length !== batch.length) throw new Error('Incomplete batch');
        batch.forEach((m, i) => scores.set(m.id, cosineSimilarity(query, vectors[i])));
        report.generated = batch.length;
        return;
      }
      report.stage = 'cache';
      const candidates = eligible.filter(stillCurrent);
      if (!candidates.length) return;
      const parts = provider.local ? intentClauses(task) : [];
      const queries = [task, ...parts];
      const documents = candidates.map(semanticText);
      const scopes = parts.length ? candidates.map(m => m.applicability ? sanitizeCredentials(m.applicability) : '') : [];
      const titles = parts.length > 1 ? candidates.map(m =>
        m.portability === 'portable' && m.applicability ? sanitizeCredentials(m.title) : '') : [];
      const texts = [...new Set([...queries, ...documents, ...scopes, ...titles].filter(Boolean))];
      const cached = await provider.getCachedEmbeddings(texts);
      check();
      const vectors = new Map(texts.map((t, i) => [t, cached[i]] as const));
      report.cached = documents.filter(t => vectors.get(t)).length;
      report.queryCached = Boolean(vectors.get(task));
      report.queryParts = parts.length;
      report.generated = 0;
      report.stage = 'query';
      const fetchMissing = async (inputs: string[], coldQuery = false) => {
        const batch = [...new Set(inputs.filter(t => !vectors.get(t)))];
        if (!batch.length || cacheOnly) return;
        check();
        const result = coldQuery && interactive && local
          ? await localQuery(provider, batch, scope, signal, arm(LOCAL_READ_LIMIT_MS), report)
          : await embed(batch);
        if (coldQuery && interactive && local) {
          report.localQueryMs = Date.now() - started;
          arm(SEMANTIC_RETRIEVAL_TIMEOUT_MS);
        }
        check();
        if (result.length !== batch.length || batch.some((_, i) => !result[i]?.length)) {
          throw new Error('Incomplete embedding batch');
        }
        batch.forEach((t, i) => vectors.set(t, result[i]));
      };
      // Cold queries still share one request. If only optional clauses
      // are missing, score warm evidence before the next cancellable call.
      if (!report.queryCached) await fetchMissing(queries, true);
      const query = vectors.get(task);
      if (!query) return;
      parts.forEach(() => clauses.push(new Map()));
      const confirm = new Set<string>();
      const score = (i: number) => {
        const vector = vectors.get(documents[i]);
        const id = candidates[i].id;
        const scope = vectors.get(scopes[i]);
        const title = vectors.get(titles[i]);
        if (vector && !scores.has(id)) scores.set(id, cosineSimilarity(query, vector));
        parts.forEach((text, index) => {
          const part = vectors.get(text);
          if (!part) return;
          const titleScore = title ? cosineSimilarity(part, title) : undefined;
          if (titleScore !== undefined && titleScore >= MIN_SEMANTIC_SIMILARITY) {
            if (!scope) confirm.add(scopes[i]);
            if (!vector) confirm.add(documents[i]);
          }
          clauses[index].set(id, {
            ...(vector && { document: cosineSimilarity(part, vector) }),
            ...(scope && { scope: cosineSimilarity(part, scope) }),
            ...(titleScore !== undefined && { title: titleScore }),
          });
        });
      };
      if (parts.some(t => !vectors.get(t))) {
        candidates.forEach((_, i) => score(i));
        await fetchMissing(parts);
      }
      const pending = new Map<string, number[]>();
      candidates.forEach((_, index) => {
        score(index);
        for (const text of [titles[index], scopes[index], documents[index]]) {
          if (!text || vectors.get(text)) continue;
          const indices = pending.get(text) ?? [];
          indices.push(index);
          pending.set(text, indices);
        }
      });
      if (cacheOnly) return;
      // One embedding can serve multiple records, each with its own live
      // source check. Repeated text must not consume the cold budget twice.
      // Spread the first half of the cold budget across short titles. As
      // soon as a clause matches, check its scope and body in the next batch.
      const previews = titles.filter(Boolean).slice(0, MAX_SEMANTIC_CANDIDATES / 2);
      report.stage = 'documents';
      // Start with a single document even on slow endpoints. Adapt to measured
      // throughput, leaving headroom rather than starting a likely timeout.
      let batchSize = 1;
      let perDocument = 0;
      for (let i = 0; pending.size && i < MAX_SEMANTIC_CANDIDATES;) {
        check();
        const count = Math.min(batchSize, MAX_SEMANTIC_CANDIDATES - i, pending.size);
        if (perDocument && remaining() < perDocument * count * 1.5) break;
        const queue = new Set([...confirm, ...previews, ...pending.keys()]);
        const batch: [string, number[]][] = [];
        for (const text of queue) {
          const indices = pending.get(text);
          if (!indices) continue;
          pending.delete(text);
          if (indices.some(j => stillCurrent(candidates[j]))) batch.push([text, indices]);
          if (batch.length === count) break;
        }
        i += count;
        if (!batch.length) continue;
        const before = Date.now();
        const previous = scores.size;
        await fetchMissing(batch.map(([text]) => text));
        for (const [, indices] of batch) indices.forEach(score);
        report.generated += scores.size - previous;
        perDocument = (Date.now() - before) / batch.length;
        batchSize = Math.min(8, batchSize * 2);
      }
    }, interactive ? LOCAL_READ_LIMIT_MS : SEMANTIC_RETRIEVAL_TIMEOUT_MS, 'Long-term semantic retrieval', parent);
    if (report.status !== 'unavailable') report.status = scores.size < eligible.length ? 'partial' : 'complete';
  } catch (error) {
    parentSignal?.throwIfAborted();
    report.status = error instanceof Error && /time(?:d out|out)/i.test(error.message) ? 'timeout' : 'error';
    if (local && report.status === 'timeout' && ['query', 'init'].includes(report.stage)) {
      report.nextAction = interactive ? 'check-local-provider' : 'request-context';
    }
  } finally {
    clearTimeout(timer);
  }
  report.deferred = eligible.length - scores.size;
  report.elapsedMs = Date.now() - started;
  return scores;
}

function createStore(dataDir: string): Promise<LongTermMemoryStore> {
  const store = new LongTermMemoryStore();
  return store.init(dataDir).then(() => store);
}

export interface CreateManualLongTermMemoryInput {
  dataDir: string;
  projectId: string;
  scope: LongTermMemoryScope;
  kind: LongTermMemoryKind;
  title: string;
  content: string;
  facts?: string[];
  tags?: string[];
  applicability?: string;
  portability?: LongTermMemoryPortability;
  reader?: LongTermMemoryReader;
}

/** Create a local manually declared candidate with explicit user/manual provenance. */
export async function createManualLongTermMemory(input: CreateManualLongTermMemoryInput): Promise<{
  memory: LongTermMemory;
  evidence: LongTermMemoryEvidence[];
}> {
  const owner = await resolveLocalMemoryOwner(input.dataDir, { create: true });
  if (!owner) throw new Error('Memorix could not resolve a local memory owner.');
  assertScope(input.scope);
  const evidence: LongTermMemoryEvidenceInput[] = input.scope === 'user'
    ? [{ kind: 'user', referenceId: owner.id, relation: 'user-confirmed' }]
    : [{ kind: 'manual', referenceId: 'manual:' + randomUUID(), relation: 'supports' }];
  return createLongTermMemoryWithDataDir({
    dataDir: input.dataDir,
    originProjectId: input.projectId,
    ownerId: owner.id,
    scope: input.scope,
    kind: input.kind,
    portability: input.portability,
    title: input.title,
    content: input.content,
    facts: input.facts,
    tags: input.tags,
    applicability: input.applicability,
    origin: 'manual',
    evidence,
    reader: input.reader,
  });
}

export interface PromoteObservationToLongTermInput {
  projectRoot?: string;
  dataDir: string;
  observation: Observation;
  scope: LongTermMemoryScope;
  kind: LongTermMemoryKind;
  tags?: string[];
  applicability?: string;
  reader?: LongTermMemoryReader;
}

/**
 * Promote an existing observation without duplicating or hiding its source.
 * Observation-derived items are deliberately project-bound.
 */
export async function promoteObservationToLongTermMemory(input: PromoteObservationToLongTermInput): Promise<{
  created: boolean;
  memory: LongTermMemory;
  evidence: LongTermMemoryEvidence[];
}> {
  if (!canManageObservation(input.observation, input.reader ?? { projectId: input.observation.projectId })) {
    throw new DurableSourceUnavailable();
  }
  const owner = await resolveLocalMemoryOwner(input.dataDir, { create: true });
  if (!owner) throw new Error('Memorix could not resolve a local memory owner.');
  return createLongTermMemoryWithDataDir({
    dataDir: input.dataDir,
    projectRoot: input.projectRoot,
    originProjectId: input.observation.projectId,
    ownerId: owner.id,
    scope: input.scope,
    kind: input.kind,
    portability: 'project-bound',
    title: input.observation.title,
    content: input.observation.narrative,
    facts: input.observation.facts,
    tags: input.tags ?? input.observation.concepts,
    applicability: input.applicability,
    origin: input.observation.source === 'git' ? 'git' : 'agent',
    evidence: [{
      kind: 'observation',
      referenceId: 'obs:' + input.observation.projectId + ':' + input.observation.id,
      relation: 'derives',
      capturedHash: durableObservationHash(input.observation),
    }],
    reader: input.reader,
  });
}

export interface CreateLongTermMemoryCandidateInput extends CreateLongTermMemoryInput, DurableSourceContext {
  dataDir: string;
}

/** Create a candidate only. Qualification and approval are deliberate later transitions. */
export async function createLongTermMemoryCandidate(input: CreateLongTermMemoryCandidateInput): Promise<{
  created: boolean;
  memory: LongTermMemory;
  evidence: LongTermMemoryEvidence[];
}> {
  return createLongTermMemoryWithDataDir(input);
}

async function createLongTermMemoryWithDataDir(input: CreateLongTermMemoryCandidateInput): Promise<{
  created: boolean;
  memory: LongTermMemory;
  evidence: LongTermMemoryEvidence[];
}> {
  const write = prepareLongTermCandidate(input);
  const store = await createStore(input.dataDir);
  return store.transaction(() => write(store));
}

/** Validate before opening the local store. A caller with its own transaction
 * can apply the same candidate, evidence and audit writes on that connection. */
export function prepareLongTermCandidate(input: Omit<CreateLongTermMemoryCandidateInput, 'dataDir'>) {
  assertScope(input.scope);
  assertKind(input.kind);
  const portability = input.portability ?? 'project-bound';
  assertPortability(portability);
  requireTeamReader(input.scope, input.reader);
  const evidenceInputs = normalizeEvidence(input.evidence);
  assertPortableEvidence(input.scope, portability, evidenceInputs);
  const now = new Date().toISOString();
  const memory: LongTermMemory = {
    id: randomUUID(),
    originProjectId: compactText(input.originProjectId, 'origin project id', 1_000),
    ownerId: compactText(input.ownerId, 'owner id', 160),
    scope: input.scope,
    kind: input.kind,
    state: 'candidate',
    portability,
    title: compactText(input.title, 'title', 500),
    content: compactText(input.content, 'content'),
    facts: compactList(input.facts, 'facts'),
    tags: compactList(input.tags, 'tags'),
    ...(input.applicability ? { applicability: compactText(input.applicability, 'applicability', 1_000) } : {}),
    origin: input.origin ?? 'manual',
    createdAt: now,
    updatedAt: now,
    accessCount: 0,
  };
  return (store: LongTermMemoryStore) => {
    if (!currentDurableSources(store, memory, evidenceInputs, input)) throw new DurableSourceUnavailable();
    const prior = existingDerivation(store, memory, evidenceInputs, input);
    if (prior) return { created: false, memory: prior, evidence: store.listEvidence(prior.id) };
    store.insert(memory);
    const written = evidenceInputs.map(item => store.insertEvidence({ memoryId: memory.id, ...item, createdAt: now }));
    store.recordEvent({
      memoryId: memory.id,
      kind: 'created',
      toState: 'candidate',
      detail: 'Created as a source-backed long-term memory candidate.',
      createdAt: now,
    });
    return { created: true, memory, evidence: written };
  };
}

function transitionDetail(value: string): string {
  return compactText(value, 'transition reason', 1_000);
}

interface TransitionInput extends DurableSourceContext {
  id: string;
  automatic?: boolean;
  expected: 'candidate' | 'qualified';
  next: 'qualified' | 'approved';
  event: 'qualified' | 'approved';
  reason: string;
}

async function transitionMemory(input: TransitionInput & { dataDir: string }): Promise<LongTermMemory> {
  const change = prepareLongTermTransition(input);
  const store = await createStore(input.dataDir);
  return store.transaction(() => change(store));
}

export function prepareLongTermTransition(input: TransitionInput) {
  return (store: LongTermMemoryStore) => {
    const current = store.get(input.id);
    if (!current) throw new Error('Long-term memory was not found.');
    if (input.automatic && needsConfirmation(current.title, current.content)) {
      throw new Error('Proposed procedures require a deliberate review.');
    }
    if (current.state !== input.expected) {
      throw new Error('Long-term memory must be ' + input.expected + ' before it can be ' + input.next + '.');
    }
    const evidence = store.listEvidence(current.id);
    if (!currentDurableSources(store, current, evidence, input)) throw new DurableSourceUnavailable();
    const now = new Date().toISOString();
    const next: LongTermMemory = {
      ...current,
      state: input.next,
      updatedAt: now,
      lastValidatedAt: now,
      ...(input.next === 'qualified' ? { qualifiedAt: now } : { approvedAt: now }),
    };
    store.update(next);
    store.recordEvent({
      memoryId: next.id,
      kind: input.event,
      fromState: current.state,
      toState: next.state,
      detail: transitionDetail(input.reason),
      createdAt: now,
    });
    return next;
  };
}

export async function qualifyLongTermMemory(input: DurableSourceContext & { dataDir: string; id: string; reason: string }): Promise<LongTermMemory> {
  return transitionMemory({ ...input, expected: 'candidate', next: 'qualified', event: 'qualified' });
}

export async function approveLongTermMemory(input: DurableSourceContext & { dataDir: string; id: string; reason: string }): Promise<LongTermMemory> {
  return transitionMemory({ ...input, expected: 'qualified', next: 'approved', event: 'approved' });
}

export async function archiveLongTermMemory(input: { dataDir: string; id: string; reason: string }): Promise<LongTermMemory> {
  const store = await createStore(input.dataDir);
  return store.transaction(() => archiveLongTermInStore(store, input.id, input.reason));
}

export function archiveLongTermInStore(store: LongTermMemoryStore, id: string, reason: string): LongTermMemory {
  const current = store.get(id);
  if (!current) throw new Error('Long-term memory was not found.');
  if (current.state === 'archived' || current.state === 'superseded') {
    throw new Error('Long-term memory is already inactive.');
  }
  return archiveRecord(store, current, reason);
}

function archiveRecord(store: LongTermMemoryStore, current: LongTermMemory, reason: string): LongTermMemory {
  const now = new Date().toISOString();
  const next: LongTermMemory = { ...current, state: 'archived', archivedAt: now, updatedAt: now };
  store.update(next);
  store.recordEvent({
    memoryId: next.id,
    kind: 'archived',
    fromState: current.state,
    toState: 'archived',
    detail: transitionDetail(reason),
    createdAt: now,
  });
  return next;
}

/** Only unchanged identities from the confirmed snapshot may be archived. */
export function archiveLongTermBatch(
  store: LongTermMemoryStore,
  targets: readonly import('../store/purge-targets.js').PurgeTarget[],
  reason: string,
): number {
  return store.transaction(() => {
    let count = 0;
    for (const target of targets) {
      if (target.memoryId === null) continue;
      const current = store.get(target.memoryId);
      if (!current || current.originProjectId !== target.projectId || current.createdAt !== target.createdAt
        || current.state === 'archived' || current.state === 'superseded') continue;
      archiveRecord(store, current, reason);
      count++;
    }
    return count;
  });
}

/**
 * Retire an active record in favor of another qualified or approved record.
 * The replacement remains its own audited artifact; this only records the
 * relationship and prevents the old record from entering future Worksets.
 */
export async function supersedeLongTermMemory(input: DurableSourceContext & {
  dataDir: string;
  id: string;
  supersededBy: string;
  reason: string;
}): Promise<LongTermMemory> {
  const store = await createStore(input.dataDir);
  const change = prepareLongTermSupersession(input);
  return store.transaction(() => change(store));
}

export function prepareLongTermSupersession(input: DurableSourceContext & { id: string; supersededBy: string; reason: string }) {
  return (store: LongTermMemoryStore) => {
    const current = store.get(input.id);
    if (!current) throw new Error('Long-term memory was not found.');
    if (current.state === 'archived' || current.state === 'superseded') {
      throw new Error('Long-term memory is already inactive.');
    }
    if (current.id === input.supersededBy) {
      throw new Error('Long-term memory cannot supersede itself.');
    }
    const replacement = store.get(input.supersededBy);
    if (!replacement || !isEligibleLongTermMemory(replacement)) {
      throw new Error('Replacement long-term memory must be qualified or approved.');
    }
    if (!currentDurableSources(store, replacement, store.listEvidence(replacement.id), input)) throw new DurableSourceUnavailable();
    if (replacement.scope !== current.scope) {
      throw new Error('Replacement long-term memory must use the same scope.');
    }
    if (current.scope === 'user' && replacement.ownerId !== current.ownerId) {
      throw new Error('User long-term memory may only be superseded by the same local owner.');
    }
    if (current.scope !== 'user' && replacement.originProjectId !== current.originProjectId) {
      throw new Error('Project and team long-term memory may only be superseded within the same project.');
    }
    const now = new Date().toISOString();
    const next: LongTermMemory = {
      ...current,
      state: 'superseded',
      supersededBy: replacement.id,
      updatedAt: now,
    };
    store.update(next);
    store.recordEvent({
      memoryId: next.id,
      kind: 'superseded',
      fromState: current.state,
      toState: 'superseded',
      detail: transitionDetail(input.reason),
      createdAt: now,
    });
    return next;
  };
}

/**
 * Explicit statements can qualify directly. Tentative instructions require
 * review, as do hook-captured and git-derived candidates.
 */
export async function maybeAutoQualifyLongTermMemory(input: DurableSourceContext & {
  dataDir: string;
  id: string;
  source?: 'agent' | 'git' | 'manual';
  sourceDetail?: 'explicit' | 'hook' | 'git-ingest';
}): Promise<LongTermMemory | null> {
  if (input.source !== 'manual' && input.sourceDetail !== 'explicit') return null;
  try {
    return await transitionMemory({
      automatic: true, expected: 'candidate', next: 'qualified', event: 'qualified',
      dataDir: input.dataDir,
      id: input.id,
      projectRoot: input.projectRoot,
      reader: input.reader,
      reason: 'auto-qualified: explicit request carries its own source evidence',
    });
  } catch {
    // Already beyond candidate, or the record no longer exists.
    return null;
  }
}

export interface LongTermMaintenanceResult {
  archived: number;
  superseded: number;
}

/**
 * Rule-leg self maintenance: stale active records archive themselves, and a
 * newer record supersedes older ones sharing the same title within the same
 * scope and kind. Deterministic and offline; the optional LLM lane can layer
 * semantic consolidation on top later.
 */
export async function maintainLongTermMemories(input: {
  projectRoot?: string;
  dataDir: string;
  projectId: string;
  now?: Date;
  decayDays?: number;
}): Promise<LongTermMaintenanceResult> {
  const now = input.now ?? new Date();
  const decayDays = input.decayDays ?? 30;
  const cutoff = now.getTime() - decayDays * 24 * 60 * 60 * 1000;
  const result: LongTermMaintenanceResult = { archived: 0, superseded: 0 };
  const store = await createStore(input.dataDir);
  const all = store.list({ originProjectId: input.projectId });

  // Decay: qualified/approved records with no read or write activity since
  // the cutoff archive themselves.
  for (const memory of all) {
    if (memory.state !== 'qualified' && memory.state !== 'approved') continue;
    const lastActivity = Date.parse(memory.lastAccessedAt ?? memory.updatedAt);
    if (!Number.isFinite(lastActivity) || lastActivity >= cutoff) continue;
    try {
      await archiveLongTermMemory({
        dataDir: input.dataDir,
        id: memory.id,
        reason: 'auto-archive: no activity since ' + new Date(lastActivity).toISOString().slice(0, 10),
      });
      result.archived += 1;
    } catch { /* already inactive */ }
  }

  // Supersede: within one scope and kind, records sharing a title keep only
  // the newest; the rest are retired with a traceable supersededBy link.
  const groups = new Map<string, LongTermMemory[]>();
  for (const memory of store.list({ originProjectId: input.projectId })) {
    if (memory.state !== 'qualified' && memory.state !== 'approved') continue;
    const key = memory.scope + '\0' + memory.kind + '\0' + memory.title.trim().toLowerCase();
    const group = groups.get(key) ?? [];
    group.push(memory);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => {
      const byCreatedAt = Date.parse(b.createdAt) - Date.parse(a.createdAt);
      if (byCreatedAt !== 0) return byCreatedAt;
      const byUpdatedAt = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
      if (byUpdatedAt !== 0) return byUpdatedAt;
      return b.id.localeCompare(a.id);
    });
    const newest = group[0];
    for (const older of group.slice(1)) {
      try {
        await supersedeLongTermMemory({
          dataDir: input.dataDir,
          id: older.id,
          supersededBy: newest.id,
          projectRoot: input.projectRoot,
          reason: 'auto-supersede: a newer record shares the same title',
        });
        result.superseded += 1;
      } catch { /* scope or owner boundary, or already inactive */ }
    }
  }

  return result;
}

export async function listLongTermMemories(input: {
  projectRoot?: string;
  dataDir: string;
  reader: LongTermMemoryReader;
  includeInactive?: boolean;
  limit?: number;
}): Promise<Array<{ memory: LongTermMemory; evidence: LongTermMemoryEvidence[] }>> {
  const store = await createStore(input.dataDir);
  const visible = store.list({ limit: input.limit ?? 100 })
    .filter(memory => canReadLongTermMemory(memory, input.reader))
    .filter(memory => input.includeInactive || memory.state !== 'archived' && memory.state !== 'superseded');
  const refs = store.evidenceFor(visible.map(memory => memory.id));
  return visible.map(memory => ({ memory, evidence: refs.get(memory.id) ?? [] }))
    .filter(item => currentDurableSources(store, item.memory, item.evidence, input));
}

export async function getLongTermMemoryDetail(input: {
  projectRoot?: string;
  dataDir: string;
  id: string;
  reader: LongTermMemoryReader;
  /** Brief references are live recommendations. Direct audit reads may inspect history. */
  activeOnly?: boolean;
}): Promise<{ memory: LongTermMemory; evidence: LongTermMemoryEvidence[]; events: ReturnType<LongTermMemoryStore['listEvents']> }> {
  const store = await createStore(input.dataDir);
  const memory = store.get(input.id);
  const evidence = memory ? store.listEvidence(memory.id) : [];
  if (!memory || (input.activeOnly && !isEligibleLongTermMemory(memory))
    || !canReadLongTermMemory(memory, input.reader) || !currentDurableSources(store, memory, evidence, input)) {
    throw new Error('Long-term memory was not found in the active scope.');
  }
  store.markAccess([memory.id]);
  return { memory, evidence, events: store.listEvents(memory.id) };
}

export async function selectLongTermMemoriesForTask(input: {
  projectRoot?: string;
  dataDir: string;
  projectId: string;
  task?: string;
  agentId?: string;
  isTeamMember?: boolean;
  limit?: number;
  /** Tests and bounded integrations may provide an already-ready provider. Null disables semantic fallback. */
  embeddingProvider?: LongTermEmbeddingProvider | null;
  intent?: 'explicit' | 'automatic';
  signal?: AbortSignal;
  onDiagnostics?: (report: DurableRetrievalDiagnostics) => void;
}): Promise<LongTermMemorySelection[]> {
  input.signal?.throwIfAborted();
  const task = input.task?.trim();
  if (!task) return [];
  const owner = await resolveLocalMemoryOwner(input.dataDir, { create: false });
  const reader: LongTermMemoryReader = {
    projectId: input.projectId,
    ...(owner ? { ownerId: owner.id } : {}),
    ...(input.agentId ? { agentId: input.agentId } : {}),
    ...(input.isTeamMember ? { isTeamMember: true } : {}),
  };
  const store = await createStore(input.dataDir);
  const context = { reader, projectRoot: input.projectRoot };
  // Provider initialization and embedding both yield to other writers.
  const stillCurrent = (memory: LongTermMemory) => {
    const current = store.get(memory.id);
    return current !== undefined && current.updatedAt === memory.updatedAt && isEligibleLongTermMemory(current)
      && canReadLongTermMemory(current, reader)
      && currentDurableSources(store, current, store.listEvidence(current.id), context);
  };
  const prepared = prepareLexicalTask(task);
  const { positive, restricted, exclusions, han, specified } = prepared;
  const match = (memory: LongTermMemory, refs: LongTermMemoryEvidence[]) => ({
    memory, refs, ...prepared.match(memory),
  });
  const originalTerms = taskTerms(task);
  const ranked: ReturnType<typeof match>[] = [];
  let eligible = 0;
  let suppressed = 0;
  let localOnly = false;
  for (const page of store.retrievalPages(reader)) {
    const refs = store.evidenceFor(page.map(memory => memory.id));
    for (const memory of page) {
      const sources = refs.get(memory.id) ?? [];
      if (!isEligibleLongTermMemory(memory) || !canReadLongTermMemory(memory, reader)
        || !currentDurableSources(store, memory, sources, context)) continue;
      eligible++;
      localOnly ||= Boolean(scoreForTask(memory, task, originalTerms));
      const item = match(memory, sources);
      if (item.suppressed) {
        suppressed++;
        continue;
      }
      ranked.push(item);
    }
    // Bound the working set after each page, using the same stable order
    // for cold generation. Recency breaks ties rather than discarding hits.
    ranked.sort((a, b) => Number(b.exact) - Number(a.exact)
      || b.phrases.priority - a.phrases.priority || (b.lexical?.score ?? 0) - (a.lexical?.score ?? 0)
      || b.memory.updatedAt.localeCompare(a.memory.updatedAt) || a.memory.id.localeCompare(b.memory.id));
    if (ranked.length > MAX_RETRIEVAL_CANDIDATES) ranked.length = MAX_RETRIEVAL_CANDIDATES;
  }
  const report: DurableRetrievalDiagnostics = {
    status: eligible ? 'lexical' : 'empty', eligible, shortlisted: ranked.length,
    lexical: ranked.filter(item => item.lexical || item.phrases.supported).length,
    belowThreshold: 0, truncated: 0, selected: 0, suppressed,
  };
  // Exact lookups keep the fast path. Otherwise prioritize likely documents
  // for warming without letting a single lexical hit veto other intents.
  const literalLookup = ranked.some(item => item.exact);
  const enrich = positive && ranked.length && !literalLookup
    && !(ranked.length === 1 && ranked[0].lexical);
  const clauses: Map<string, ClauseMatch>[] = [];
  const scores = enrich
    ? await semanticScores(task, ranked.map(item => item.memory), stillCurrent, report, clauses, localOnly, input.embeddingProvider,
      JSON.stringify([input.dataDir, reader.projectId, reader.ownerId, reader.agentId, reader.isTeamMember]),
      input.intent !== 'automatic', input.signal)
    : new Map<string, number>();
  input.signal?.throwIfAborted();
  const current = ranked.filter(item => (!literalLookup || item.exact) && stillCurrent(item.memory));
  const measured = current.flatMap(({ memory }) => scores.get(memory.id) ?? []);
  const standout = standoutSimilarity(measured);
  const best = Math.max(0, ...measured);
  const strongest = current.find(item => scores.get(item.memory.id) === best);
  const soleStrongHit = measured.filter(score => score >= MIN_SEMANTIC_SIMILARITY).length === 1;
  let positiveWins = 0;
  const secondary = new Map<string, number>();
  const recovered = new Map<string, number>();
  const parts = intentClauses(task);
  for (const [index, fields] of clauses.entries()) {
    const clause = new Map<string, number>();
    const visible = new Map<string, ClauseMatch>();
    for (const { memory } of current) {
      const hit = fields.get(memory.id);
      if (!hit) continue;
      visible.set(memory.id, hit);
      if (hit.document !== undefined) clause.set(memory.id,
        hit.scope === undefined ? hit.document : (hit.document + hit.scope) / 2);
    }
    // Short fields are a fallback for diluted compound tasks. Do not
    // broaden an already confident whole-task result with topic neighbours.
    if (parts.length > 1 && !specified && best < MIN_SEMANTIC_SIMILARITY) {
      const independent = distinctFieldMatch(visible, MIN_SEMANTIC_SIMILARITY);
      if (independent) recovered.set(independent.id, Math.max(recovered.get(independent.id) ?? 0, independent.score));
    }
    const matches = current.filter(item => clause.has(item.memory.id))
      .sort((a, b) => clause.get(b.memory.id)! - clause.get(a.memory.id)!);
    const first = matches[0];
    if (!first) continue;
    const score = clause.get(first.memory.id)!;
    if (first === strongest && matches[1] && score > clause.get(matches[1].memory.id)!) positiveWins++;
    if (score < MIN_SEMANTIC_SIMILARITY) continue;
    const cue = hanEvidence(parts[index])(first.memory);
    if (!cue.corroborated && (restricted || first !== strongest)) continue;
    if (strongest && best >= MIN_SEMANTIC_SIMILARITY && first !== strongest) {
      // Sharing the subject doesn't imply sharing an action. A separate
      // clause winner needs independent evidence to overcome a near tie.
      const complementary = (scores.get(first.memory.id) ?? 0) >= MIN_SEMANTIC_SIMILARITY
        && first.phrases.hits.size > 1
        && [...first.phrases.hits].some(hit => !strongest.phrases.hits.has(hit));
      if (!complementary && ((clause.get(strongest.memory.id) ?? 0) >= MIN_SEMANTIC_SIMILARITY
        || (score < best && cue.hits.size < 2 && !first.phrases.supported))) continue;
    }
    secondary.set(first.memory.id, Math.max(secondary.get(first.memory.id) ?? 0, score));
  }
  const leadingTerms = strongest?.lexical?.matched;
  let selected: LongTermMemorySelection[] = [];
  for (const { memory, refs, lexical, phrases, exact, explicitValue, literal } of current) {
    const full = scores.get(memory.id);
    const part = (secondary.size ? secondary : recovered).get(memory.id);
    const similarity = part === undefined ? full : Math.max(part, full ?? 0);
    // Several shared technical terms can all describe the same subject.
    // Keep a near tie, a distinct clause, or evidence specific to this rule.
    if (han && literal && lexical && !exact && !explicitValue && !part && strongest && leadingTerms
      && full !== undefined && best >= MIN_SEMANTIC_SIMILARITY && best - full > (1 - best) / 10
      && lexical.matched.some(term => /[a-z0-9]/u.test(term))
      && lexical.matched.every(term => leadingTerms.includes(term))
      && (!phrases.supported || [...phrases.hits].every(hit => strongest.phrases.hits.has(hit)))) {
      report.suppressed!++;
      continue;
    }
    // One shared topic word is insufficient when the request also says
    // what not to do, unless independent positive clauses agree on it.
    const positiveWinner = full === best && best >= MIN_SEMANTIC_SIMILARITY
      && (phrases.hits.size > 1 || (soleStrongHit && positiveWins > 1 && phrases.corroborated));
    if (restricted && !literal && !phrases.supported
      && (exclusions(memory).corroborated || (!part && !positiveWinner))) {
      report.suppressed!++;
      continue;
    }
    // Allow two equally strong preferences for the same action. Weaker
    // neighbours must add evidence distinct from the leading match.
    if (!literal && !part && strongest && full !== undefined && best > full && han
      && !(memory.applicability && memory.applicability === strongest.memory.applicability && phrases.supported)) {
      const novel = [...phrases.hits].filter(pair => !strongest.phrases.hits.has(pair)).length;
      const dominated = 1 - full > 1.5 * (1 - best);
      const shared = strongest.phrases.hits.size && !novel && !phrases.supported;
      // An incidental word in the body is not a separate action when a
      // stronger clause winner already covers all of the applicability cues.
      const covered = current.some(other => secondary.has(other.memory.id)
        && (other.phrases.supported || phrases.focusHits.size || full < MIN_SEMANTIC_SIMILARITY)
        && [...phrases.focusHits].every(pair => other.phrases.focusHits.has(pair))
        && [...phrases.hits].filter(pair => !other.phrases.hits.has(pair)).length < 2);
      if ((best >= MIN_SEMANTIC_SIMILARITY && (shared ||
          (dominated && novel < 2 && phrases.hits.size <= strongest.phrases.hits.size)))
        || covered
        || (full < MIN_SEMANTIC_SIMILARITY && phrases.hits.size < 3)) {
        report.suppressed!++;
        continue;
      }
    }
    const semantic = similarity !== undefined && (similarity >= MIN_SEMANTIC_SIMILARITY
      || (similarity === standout && phrases.corroborated))
      ? semanticSelection(memory, similarity, task) : undefined;
    if (similarity !== undefined && !semantic) report.belowThreshold++;
    if (!literal && !phrases.supported && !semantic) continue;
    const phraseScore = phrases.supported || explicitValue ? Math.min(10, phrases.priority) : 0;
    // Bounded contributions stop one verbose field or one incidental word
    // dominating a second, independently supported intent.
    const lexicalScore = Math.min(10, Math.max(literal ? lexical?.score ?? 0 : 0, phraseScore));
    const score = exact ? 20 : Math.max(lexicalScore, semantic?.score ?? 0)
      + (lexicalScore && semantic ? 1 : 0);
    selected.push({
      memory, evidence: refs, score,
      reason: [exact ? 'exact title' : lexical?.reason, explicitValue ? 'explicit scope' : phrases.supported ? 'phrase match' : '',
        semantic?.reason].filter(Boolean).join('; '),
    });
  }
  selected.sort((left, right) => right.score - left.score
    || right.memory.updatedAt.localeCompare(left.memory.updatedAt) || left.memory.id.localeCompare(right.memory.id));

  const limit = Math.max(1, Math.min(input.limit ?? 3, 5));
  report.truncated += Math.max(0, selected.length - limit);
  selected = selected.slice(0, limit);
  input.onDiagnostics?.({ ...report, selected: selected.length });
  store.markAccess(selected.map(item => item.memory.id));
  return selected;
}

export function renderLongTermMemorySummary(memory: LongTermMemory, maxTokens = 22): string {
  const source = [memory.title, memory.applicability, memory.content].filter(Boolean).join(': ');
  const safe = sanitizeCredentials(source).replace(/\s+/g, ' ').trim();
  if (countTextTokens(safe) <= maxTokens) return safe;
  if (memory.scope === 'user' && memory.portability === 'portable') {
    // Prefer a complete scoped instruction. When it won't fit, make it
    // explicit that the linked rule is an excerpt, including any omissions.
    const clean = (value: string) => sanitizeCredentials(value).replace(/\s+/g, ' ').trim();
    const rule = clean(memory.content);
    const scope = clean(memory.applicability ?? memory.title);
    const scoped = scope + ': ' + rule;
    if (countTextTokens(scoped) <= maxTokens) return scoped;
    // Never start midway through a rule. A skipped clause can contain
    // the condition which authorises the next action. Quote a contiguous
    // preview and require expansion before relying on any partial rule.
    const parts = rule.split(/(?<=[，、。；！？])|(?<=[.!?;])(?=\s)/u);
    let excerpt = '';
    for (const part of parts) {
      if (countTextTokens('Read ref “' + excerpt + part + '…”') > maxTokens) break;
      excerpt += part;
    }
    if (excerpt) return 'Read ref “' + excerpt + '…”';
    const title = clean(memory.title);
    const label = 'Read ref: ' + title;
    // A space-delimited truncation can erase the entire Han title. Keep a
    // recognizable label, not an unqualified fragment of the instruction.
    if (/^\p{Script=Han}/u.test(title) && countTextTokens(label) > maxTokens) {
      const prefix = [...title].slice(0, maxTokens * 2);
      while (prefix.length) {
        const preview = 'Read ref: ' + prefix.join('') + '…';
        if (countTextTokens(preview) <= maxTokens) return preview;
        prefix.pop();
      }
    }
    return truncateToTokenBudget(label, maxTokens);
  }
  return truncateToTokenBudget(safe, maxTokens);
}
