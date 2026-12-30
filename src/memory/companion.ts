import type { MemoryClient, StoreInput, StoreResult } from '../sdk.js';
import type { Observation } from '../types.js';
import { isValidAtTimestamp } from '../core/retrieval-policy.js';
import { blockedText, captureCandidate, companionPrefix as prefix, personalAttributeQuery, withdrawalKey, type CompanionTurn } from './companion-capture.js';
import { prepareMemoryReader, readMemory, type MemoryResponder } from '../search/memory-reader.js';
export type { CompanionTurn } from './companion-capture.js';
import { rankNotebook, conversationExcerpt, type ConversationEmbedder } from '../search/conversation.js';
import { reviewMemory, type ReviewOptions } from '../search/evidence-review.js';
import { readAdaptiveMemory, type AdaptiveReaderOptions } from '../search/adaptive-reader.js';
import { choiceCandidate, signalPrefix, styleHints } from './preference-signals.js';
import { countTextTokens } from '../compact/token-budget.js';
import { contentMatch, everydaySelection, pairedRoutine, skipEveryday } from './companion-routines.js';

export interface CompanionOptions {
  /** Opt into everyday routines and subject-scoped recall for a consenting owner. */
  everyday?: boolean;
  /** Automatic preferences expire after 30 days by default. Explicit memories do not. */
  retentionDays?: number;
  /** Opt into low-risk formatting hints from repeated independent sessions. */
  inferStyle?: boolean;
  /** Optional, trusted callback. Receives the query and all eligible texts in this workspace. */
  embed?: ConversationEmbedder;
}

export interface CompanionExportRecord {
  id: number;
  topicKey?: string;
  text: string;
  origin: 'explicit' | 'captured' | 'inferred-style';
  source: Observation['source'];
  sourceDetail: Observation['sourceDetail'];
  createdAt: string;
  updatedAt?: string;
  validFrom?: string;
  validUntil?: string;
}

export interface CompanionExport {
  schemaVersion: 1;
  exportedAt: string;
  records: CompanionExportRecord[];
}

interface CompanionPort {
  pages: () => AsyncIterable<Observation[]>;
  lookup: (key: string) => Promise<Observation | undefined>;
  save: (input: StoreInput, previous: Observation | null, beforeCommit: () => void) => Promise<StoreResult>;
  close: (rows: Observation[], expire: boolean) => Promise<number[]>;
}

function automaticExpiry(row: Observation, now: number) {
  return row.topicKey?.startsWith(prefix) && row.entityName === 'companion'
    && row.status === 'active' && row.sourceDetail === 'hook' && row.valueCategory === 'contextual'
    && row.validUntil && Date.parse(row.validUntil) <= now;
}

function live(row: Observation, now: number) {
  return row.topicKey?.startsWith(prefix) && row.status === 'active' && !row.supersededBy
    && (!row.admissionState || row.admissionState === 'qualified')
    && (!row.validFrom || Number.isFinite(Date.parse(row.validFrom)))
    && (!row.validUntil || Number.isFinite(Date.parse(row.validUntil)))
    && isValidAtTimestamp(row, now) && !blockedText(row.narrative) && row.entityName === 'companion';
}

/** Small, single-owner workspace. The host authenticates the owner and serializes turns. */
export function createCompanion(
  client: MemoryClient, port: CompanionPort, options: CompanionOptions = {},
) {
  if (client.anchor.kind !== 'workspace' || !client.projectId.startsWith('workspace/')) {
    throw new Error('Companion requires a dedicated workspace anchor');
  }
  const days = options.retentionDays ?? 30;
  if (!Number.isInteger(days) || days < 1 || days > 3650) throw new RangeError('Invalid retention days');
  const embed = options.embed;
  const everyday = options.everyday === true;
  let paused = false;
  let generation = 0;

  function isCurrent(ticket: number) {
    return !paused && ticket === generation;
  }

  /** Pausing invalidates reads and captures already waiting on an embedder or host model. */
  function pause() {
    if (!paused) {
      paused = true;
      generation++;
    }
    return true;
  }

  /** Resuming starts a new lifecycle generation; old asynchronous work stays invalid. */
  function resume() {
    if (paused) {
      paused = false;
      generation++;
    }
    return true;
  }

  async function records(includeSignals = false) {
    const rows: Observation[] = [];
    const now = Date.now();
    for await (const page of port.pages()) {
      for (const row of page) {
        if (!live(row, now) || (!includeSignals && row.topicKey?.startsWith(signalPrefix))) continue;
        rows.push(row);
      }
    }
    return rows;
  }

  async function cleanup() {
    const expired: Observation[] = [];
    const now = Date.now();
    for await (const page of port.pages()) {
      for (const row of page) {
        if (automaticExpiry(row, now)) expired.push(row);
        if (expired.length === 32) break;
      }
      if (expired.length === 32) break;
    }
    return expired.length ? port.close(expired, true) : [];
  }

  // Abort inside the canonical transaction. A pause after commit must not
  // convert an edit into a withdrawal of the user's original memory.
  async function save(input: StoreInput, previous: Observation | null, ticket: number) {
    const cancelled = new Error('Capture paused');
    try {
      const { observation } = await port.save(input, previous, () => {
        if (!isCurrent(ticket)) throw cancelled;
      });
      return isCurrent(ticket) ? observation : undefined;
    } catch (error) {
      if (error !== cancelled) throw error;
    }
  }

  async function observe(turn: CompanionTurn) {
    const ticket = generation;
    if (!isCurrent(ticket)) return undefined;
    const choice = options.inferStyle ? choiceCandidate(turn, client.projectId) : undefined;
    const candidate = choice ?? captureCandidate(turn, everyday);
    if (!candidate || !isCurrent(ticket)) return undefined;
    const { text, topicKey } = candidate;
    const now = Date.now();
    const at = turn.observedAt ?? now;
    if (!Number.isSafeInteger(at) || at < 0 || at > now) throw new RangeError('Invalid observation time');
    const until = at + (choice ? Math.min(days, 7) : days) * 86_400_000;
    const old = await port.lookup(topicKey);
    if (!isCurrent(ticket)) return undefined;
    if (old && (old.entityName !== 'companion' || old.supersededBy)) return undefined;
    const durable = candidate.durable || (candidate.corrected && !!old && live(old, now) && !old.validUntil);
    if (!durable && until <= now) return undefined;
    if (old && turn.observedAt !== undefined && at === Date.parse(old.validFrom ?? old.createdAt)) return undefined;
    if (old && at < Date.parse(old.validFrom ?? old.createdAt)) return undefined;
    if (old && !live(old, now)) {
      // Never resurrect withdrawn facts from a replay or an inferred preference.
      if (old.status !== 'active' && (!durable || turn.observedAt !== undefined)) return undefined;
      if (old.status === 'active' && !(old.validUntil && Date.parse(old.validUntil) <= now)) return undefined;
    }
    if (old && !old.validUntil && !durable) return undefined;
    // A later confirmation advances the event-time watermark. Otherwise a
    // delayed correction from before that confirmation can overwrite it.
    if (old && old.status === 'active' && !old.validUntil && old.narrative === text
        && at === Date.parse(old.validFrom ?? old.createdAt)) return old;
    // Only inferred style signals have a separate, bounded retention policy.
    if (choice && (!old || !live(old, now))) {
      let signals = 0;
      for await (const page of port.pages()) {
        if (!isCurrent(ticket)) return undefined;
        for (const row of page) {
          if (row.topicKey?.startsWith(signalPrefix) && live(row, now) && ++signals >= 64) return undefined;
        }
      }
    }
    return save({
      entityName: 'companion', type: 'discovery', topicKey, title: text.slice(0, 80), narrative: text,
      source: 'manual', sourceDetail: durable ? 'explicit' : 'hook',
      validFrom: new Date(at).toISOString(),
      validUntil: durable ? undefined : new Date(until).toISOString(),
      valueCategory: durable ? 'core' : 'contextual',
    }, old ?? null, ticket);
  }

  async function ranked(query: string, ticket: number) {
    if (everyday) {
      if (skipEveryday(query)) return [];
      const key = personalAttributeQuery(query);
      if (key) {
        const row = await port.lookup(key);
        if (!isCurrent(ticket)) return [];
        // Keep tombstones authoritative. With no built-in key at all, the host
        // may still have saved a relevant fact under its own custom topic.
        if (row) return live(row, Date.now()) ? [row] : [];
      }
    }
    const all: Pick<Observation, 'id' | 'topicKey' | 'revisionCount' | 'narrative'>[] = [];
    const now = Date.now();
    for await (const page of port.pages()) {
      if (!isCurrent(ticket)) return [];
      for (const row of page) {
        if (!live(row, now) || row.topicKey?.startsWith(signalPrefix)) continue;
        const { id, topicKey, revisionCount, narrative } = row;
        all.push({ id, topicKey, revisionCount, narrative });
      }
    }
    // A personal default is not evidence for someone else's settings.
    const otherOwner = everyday && /(?:\b(?:their|his|her|your|[\p{L}]+['’]s)\s+(?:(?:default|preferred)\s+)?(?:time ?zone|language|units?)\b|[^我\s]的(?:时区|首选语言|默认语言|单位偏好))/iu.test(query);
    const eligible = otherOwner ? all.filter(row => !row.topicKey?.startsWith(prefix + 'attribute/')) : all;
    const rows = everyday ? everydaySelection(query, eligible, !!embed) : all;
    if (!rows.length) return [];
    // An exact subject and aspect already identify the relevant records.
    if (everyday && rows[0].topicKey?.startsWith(prefix + 'routine/')) return rows;
    const hits = await rankNotebook(query, rows.map(r => r.narrative), embed, async (start, end) => {
      for (let i = start; i < end; i++) {
        if (!isCurrent(ticket)) return false;
        const current = await client.get(rows[i].id);
        if (!current || !live(current, Date.now()) || current.topicKey !== rows[i].topicKey ||
            current.narrative !== rows[i].narrative || current.revisionCount !== rows[i].revisionCount) return false;
      }
      return isCurrent(ticket);
    });
    if (everyday && embed) {
      // A positive cosine is common even for unrelated notes. Require strong
      // evidence for a paraphrase without shared content. Keep lexical matches
      // even when the model handles the owner's language poorly.
      const sharesContent = contentMatch(query);
      return hits.filter(hit => hit.score >= 0.5 || sharesContent(rows[hit.index].narrative))
        .map(hit => rows[hit.index]);
    }
    return hits.map(hit => rows[hit.index]);
  }

  async function recallAt(query: string, budget: number, ticket: number) {
    if (!isCurrent(ticket)) return [];
    if (!Number.isSafeInteger(budget) || budget < 1 || budget > 32_768) throw new RangeError('Invalid token budget');
    if (query.length > 8192 || blockedText(query)) return [];
    const rows = await ranked(query, ticket);
    if (!isCurrent(ticket)) return [];
    const result: Array<{ id: number; text: string; validFrom?: string; validUntil?: string; excerpted: boolean }> = [];
    let left = budget;
    for (const row of rows) {
      if (!left || result.length === 5) break;
      // A callback can take long enough for an edit, withdrawal or expiry.
      const current = await client.get(row.id);
      if (!isCurrent(ticket)) return [];
      if (!current || !live(current, Date.now()) || current.narrative !== row.narrative
          || current.revisionCount !== row.revisionCount) continue;
      const text = conversationExcerpt(query, current.narrative, left);
      if (!text) continue;
      left -= countTextTokens(text);
      result.push({ id: current.id, text, validFrom: current.validFrom, validUntil: current.validUntil,
        excerpted: text !== current.narrative });
    }
    return result;
  }

  async function recall(query: string, budget = 640) {
    return recallAt(query, budget, generation);
  }

  async function correct(id: number, text: string) {
    const ticket = generation;
    if (!isCurrent(ticket) || !Number.isSafeInteger(id) || id < 1 || typeof text !== 'string' || text.length > 2048) return undefined;
    const row = await client.get(id);
    if (!isCurrent(ticket) || !row || !live(row, Date.now()) || !row.topicKey || row.topicKey.startsWith(signalPrefix)) return undefined;
    const candidate = captureCandidate({ role: 'user', text }, everyday);
    // A named attribute cannot silently become another field.
    if ((row.topicKey.startsWith(prefix + 'attribute/') || row.topicKey.startsWith(prefix + 'routine/'))
        && candidate?.topicKey !== row.topicKey) return undefined;
    if (!candidate || (!candidate.durable && !candidate.corrected)) return undefined;
    const current = await port.lookup(row.topicKey);
    if (!isCurrent(ticket) || !current || current.id !== row.id || current.revisionCount !== row.revisionCount
      || current.createdAt !== row.createdAt || !live(current, Date.now())) return undefined;
    const now = Date.now();
    const until = now + days * 86_400_000;
    const durable = candidate.durable || (!current.validUntil && current.sourceDetail === 'explicit');
    return save({
      entityName: 'companion', type: 'discovery', topicKey: current.topicKey,
      title: candidate.text.slice(0, 80), narrative: candidate.text,
      source: 'manual', sourceDetail: durable ? 'explicit' : 'hook',
      validFrom: new Date(now).toISOString(),
      validUntil: durable ? undefined : new Date(until).toISOString(),
      valueCategory: durable ? 'core' : 'contextual',
    }, current, ticket);
  }

  async function forget(id: number) {
    const row = await client.get(id);
    if (!row || row.entityName !== 'companion' || !row.topicKey?.startsWith(prefix) || row.status !== 'active') return false;
    return (await port.close([row], false)).includes(id);
  }
  /** Convenience hook for hosts. Never send private turns or tool output to recall. */
  async function processTurn(turn: CompanionTurn, budget = 640) {
    const quiet = { action: 'quiet' as const, evidence: [] };
    if (turn.role !== 'user' || turn.private || turn.text.length > 8192) return quiet;
    if (!Number.isSafeInteger(budget) || budget < 1 || budget > 32_768) throw new RangeError('Invalid token budget');
    const target = withdrawalKey(turn, everyday);
    if (target) {
      const row = await port.lookup(target);
      if (row && live(row, Date.now()) && (await port.close([row], false)).includes(row.id)) {
        return { action: 'forgotten' as const, id: row.id, evidence: [] };
      }
      return quiet;
    }
    const ticket = generation;
    if (!isCurrent(ticket) || blockedText(turn.text) || (everyday && skipEveryday(turn.text))) return quiet;
    await cleanup();
    if (!isCurrent(ticket)) return quiet;
    const pair = everyday && turn.topic === undefined && pairedRoutine(turn.text.trim());
    if (pair) {
      const ids: number[] = [];
      for (const text of pair) {
        if (!isCurrent(ticket)) return quiet;
        const row = await observe({ ...turn, text });
        if (row) ids.push(row.id);
      }
      return ids.length ? { action: 'saved' as const, id: ids[0], ids, evidence: [] } : quiet;
    }
    const saved = await observe(turn);
    if (everyday && saved) return { action: 'saved' as const, id: saved.id, evidence: [] };
    if (everyday && captureCandidate(turn, true)) return quiet;
    const evidence = await recallAt(turn.text, budget, ticket);
    return { action: evidence.length ? 'recalled' as const : 'quiet' as const, evidence };
  }

  async function onTurn(turn: CompanionTurn, budget = 640) {
    return (await processTurn(turn, budget)).evidence;
  }

  /** Build a request for a trusted host. No model call or transcript persistence. */
  async function reader(query: string, budget = 640) {
    const ticket = generation;
    if (!isCurrent(ticket) || query.length > 8192 || blockedText(query)) return undefined;
    const hits = await recallAt(query, budget, ticket);
    if (!isCurrent(ticket) || !hits.length) return undefined;
    return prepareMemoryReader(query, hits.map(hit => ({
      id: hit.id, at: hit.validFrom, partial: hit.excerpted,
      turns: [{ role: 'user', text: hit.text }],
    })), { now: new Date().toISOString(), tokensPerSource: budget });
  }

  async function authorizedSources(query: string, ticket: number, limit = 5) {
    if (!isCurrent(ticket)) return async () => [];
    const rows = (await ranked(query, ticket)).slice(0, limit);
    if (!isCurrent(ticket)) return async () => [];
    const load = async () => {
      if (!isCurrent(ticket)) return [];
      const selected = await Promise.all(rows.map(row => client.get(row.id)));
      if (!isCurrent(ticket)) return [];
      return selected.flatMap((current, i) => {
        const original = rows[i];
        if (!current || !live(current, Date.now()) || current.revisionCount !== original.revisionCount
          || current.narrative !== original.narrative || current.topicKey !== original.topicKey) return [];
        return [{ id: current.id, at: current.validFrom, turns: [{ role: 'user' as const, text: current.narrative }] }];
      });
    };
    return load;
  }

  async function answer(query: string, respond: MemoryResponder, options: {
    tokensPerSource?: number; retryTokensPerSource?: number;
  } = {}) {
    const ticket = generation;
    if (!isCurrent(ticket) || query.length > 8192 || blockedText(query)) return undefined;
    return readMemory(query, await authorizedSources(query, ticket), respond, { ...options, now: new Date().toISOString() });
  }

  async function adaptiveAnswer(query: string, respond: MemoryResponder, limits: Omit<AdaptiveReaderOptions, 'now'> = {}) {
    const ticket = generation;
    if (!isCurrent(ticket) || query.length > 8192 || blockedText(query)) return undefined;
    return readAdaptiveMemory(query, await authorizedSources(query, ticket, 20), respond, { ...limits, now: new Date().toISOString() });
  }

  async function review(query: string, respond: MemoryResponder, audit: MemoryResponder,
    limits: Pick<ReviewOptions, 'tokensPerSource' | 'retryTokensPerSource' | 'strictAttribution'> = {}) {
    const ticket = generation;
    if (!isCurrent(ticket) || query.length > 8192 || blockedText(query)) return undefined;
    return reviewMemory(query, await authorizedSources(query, ticket), respond, audit, { ...limits, now: new Date().toISOString() });
  }

  async function preferences(currentRequest = '') {
    if (paused || currentRequest.length > 8192 || (currentRequest && (blockedText(currentRequest)
        || (everyday && skipEveryday(currentRequest))))) return [];
    const ticket = generation;
    const rows = await records(!!options.inferStyle);
    return isCurrent(ticket) ? styleHints(rows, currentRequest) : [];
  }

  async function context(turn: CompanionTurn, budget = 640) {
    const ticket = generation;
    const evidence = await onTurn(turn, budget);
    const hints = !isCurrent(ticket) || turn.private || turn.role !== 'user' || turn.text.length > 8192 || blockedText(turn.text)
      ? [] : await preferences(turn.text);
    return isCurrent(ticket) ? { evidence, hints } : { evidence: [], hints: [] };
  }

  async function clearStyleSignals() {
    const rows = (await records(true)).filter(r => r.topicKey?.startsWith(signalPrefix));
    return rows.length ? port.close(rows, false) : [];
  }

  async function exportSnapshot(): Promise<CompanionExport> {
    const rows = await records(true);
    return {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      records: rows.map(row => ({
        id: row.id, topicKey: row.topicKey, text: row.narrative,
        origin: row.topicKey?.startsWith(signalPrefix) ? 'inferred-style'
          : row.sourceDetail === 'explicit' ? 'explicit' : 'captured',
        source: row.source, sourceDetail: row.sourceDetail,
        createdAt: row.createdAt, updatedAt: row.updatedAt,
        validFrom: row.validFrom, validUntil: row.validUntil,
      })),
    };
  }

  return {
    observe, correct, recall, reader, answer, adaptiveAnswer, review, preferences, context,
    clearStyleSignals, onTurn, processTurn, list: () => records(!!options.inferStyle), export: exportSnapshot,
    forget, cleanup, pause, resume, isPaused: () => paused,
  };
}
