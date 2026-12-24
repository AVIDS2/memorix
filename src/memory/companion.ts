import type { MemoryClient, StoreInput, StoreResult } from '../sdk.js';
import type { Observation } from '../types.js';
import { isValidAtTimestamp } from '../core/retrieval-policy.js';
import { blockedText, captureCandidate, companionPrefix as prefix, withdrawalKey, type CompanionTurn } from './companion-capture.js';
import { prepareMemoryReader, readMemory, type MemoryResponder } from '../search/memory-reader.js';
export type { CompanionTurn } from './companion-capture.js';
import { rankConversation, conversationExcerpt, type ConversationEmbedder } from '../search/conversation.js';
import { reviewMemory } from '../search/evidence-review.js';
import { readAdaptiveMemory, type AdaptiveReaderOptions } from '../search/adaptive-reader.js';
import { choiceCandidate, signalPrefix, styleHints } from './preference-signals.js';
import { countTextTokens } from '../compact/token-budget.js';

export interface CompanionOptions {
  /** Automatic preferences expire after 30 days by default. Explicit memories do not. */
  retentionDays?: number;
  /** Opt into low-risk formatting hints from repeated independent sessions. */
  inferStyle?: boolean;
  /** Optional, trusted callback. Receives the query and all eligible texts in this workspace. */
  embed?: ConversationEmbedder;
}

interface CompanionPort {
  pages: () => AsyncIterable<Observation[]>;
  lookup: (key: string) => Promise<Observation | undefined>;
  save: (input: StoreInput, previous: Observation | null) => Promise<StoreResult>;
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

  async function records(includeSignals = false) {
    const rows: Observation[] = [];
    const now = Date.now();
    let chars = 0;
    for await (const page of port.pages()) {
      for (const row of page) {
        if (!live(row, now) || (!includeSignals && row.topicKey?.startsWith(signalPrefix))) continue;
        chars += row.narrative.length;
        if (rows.length >= (includeSignals ? 576 : 512) || chars > 7_900_000) throw new RangeError('Use a smaller companion workspace');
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

  async function observe(turn: CompanionTurn) {
    const choice = options.inferStyle ? choiceCandidate(turn, client.projectId) : undefined;
    const candidate = choice ?? captureCandidate(turn);
    if (!candidate) return undefined;
    const { text, topicKey } = candidate;
    const now = Date.now();
    const at = turn.observedAt ?? now;
    if (!Number.isSafeInteger(at) || at < 0 || at > now) throw new RangeError('Invalid observation time');
    const until = at + (choice ? Math.min(days, 7) : days) * 86_400_000;
    const old = await port.lookup(topicKey);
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
    if (old && old.status === 'active' && !old.validUntil && old.narrative === text) return old;
    const rows = await records(true);
    if (!rows.some(r => r.topicKey === topicKey)) {
      const count = rows.filter(r => !!r.topicKey?.startsWith(signalPrefix) === !!choice).length;
      if (choice && count >= 64) return undefined;
      if (!choice && count >= 512) throw new RangeError('Use a smaller companion workspace');
    }
    const { observation } = await port.save({
      entityName: 'companion', type: 'discovery', topicKey, title: text.slice(0, 80), narrative: text,
      source: 'manual', sourceDetail: durable ? 'explicit' : 'hook',
      validFrom: new Date(at).toISOString(),
      validUntil: durable ? undefined : new Date(until).toISOString(),
      valueCategory: durable ? 'core' : 'contextual',
    }, old ?? null);
    return observation;
  }

  async function recall(query: string, budget = 640) {
    if (!Number.isSafeInteger(budget) || budget < 1 || budget > 32_768) throw new RangeError('Invalid token budget');
    if (query.length > 8192 || blockedText(query)) return [];
    const rows = await records();
    const hits = await rankConversation(query, rows.map(r => r.narrative), embed);
    const result: Array<{ id: number; text: string; validFrom?: string; validUntil?: string; excerpted: boolean }> = [];
    let left = budget;
    for (const hit of hits) {
      if (!left || result.length === 5) break;
      const row = rows[hit.index];
      // A callback can take long enough for an edit, withdrawal or expiry.
      const current = await client.get(row.id);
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

  async function forget(id: number) {
    const row = await client.get(id);
    if (!row?.topicKey?.startsWith(prefix) || row.status !== 'active') return false;
    return (await port.close([row], false)).includes(id);
  }
  /** Convenience hook for hosts. Never send private turns or tool output to recall. */
  async function onTurn(turn: CompanionTurn, budget = 640) {
    if (turn.role !== 'user' || turn.private || turn.text.length > 8192) return [];
    if (!Number.isSafeInteger(budget) || budget < 1 || budget > 32_768) throw new RangeError('Invalid token budget');
    const target = withdrawalKey(turn);
    if (target) {
      const row = await port.lookup(target);
      if (row && live(row, Date.now())) await port.close([row], false);
      return [];
    }
    if (blockedText(turn.text)) return [];
    await cleanup();
    await observe(turn);
    return recall(turn.text, budget);
  }

  /** Build a request for a trusted host. No model call or transcript persistence. */
  async function reader(query: string, budget = 640) {
    if (query.length > 8192 || blockedText(query)) return undefined;
    const hits = await recall(query, budget);
    if (!hits.length) return undefined;
    return prepareMemoryReader(query, hits.map(hit => ({
      id: hit.id, at: hit.validFrom, partial: hit.excerpted,
      turns: [{ role: 'user', text: hit.text }],
    })), { now: new Date().toISOString(), tokensPerSource: budget });
  }

  async function authorizedSources(query: string, limit = 5) {
    const rows = await records();
    const hits = (await rankConversation(query, rows.map(r => r.narrative), embed)).slice(0, limit);
    const load = async () => {
      const selected = await Promise.all(hits.map(hit => client.get(rows[hit.index].id)));
      return selected.flatMap((current, i) => {
        const original = rows[hits[i].index];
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
    if (query.length > 8192 || blockedText(query)) return undefined;
    return readMemory(query, await authorizedSources(query), respond, { ...options, now: new Date().toISOString() });
  }

  async function adaptiveAnswer(query: string, respond: MemoryResponder, limits: Omit<AdaptiveReaderOptions, 'now'> = {}) {
    if (query.length > 8192 || blockedText(query)) return undefined;
    return readAdaptiveMemory(query, await authorizedSources(query, 20), respond, { ...limits, now: new Date().toISOString() });
  }

  async function review(query: string, respond: MemoryResponder, audit: MemoryResponder,
    limits: { tokensPerSource?: number; retryTokensPerSource?: number } = {}) {
    if (query.length > 8192 || blockedText(query)) return undefined;
    return reviewMemory(query, await authorizedSources(query), respond, audit, { ...limits, now: new Date().toISOString() });
  }

  async function preferences(currentRequest = '') {
    return styleHints(await records(!!options.inferStyle), currentRequest);
  }

  async function context(turn: CompanionTurn, budget = 640) {
    const evidence = await onTurn(turn, budget);
    const hints = turn.private || turn.role !== 'user' || turn.text.length > 8192 || blockedText(turn.text)
      ? [] : await preferences(turn.text);
    return { evidence, hints };
  }

  async function clearStyleSignals() {
    const rows = (await records(true)).filter(r => r.topicKey?.startsWith(signalPrefix));
    return rows.length ? port.close(rows, false) : [];
  }

  return { observe, recall, reader, answer, adaptiveAnswer, review, preferences, context, clearStyleSignals,
    onTurn, list: () => records(!!options.inferStyle), forget, cleanup };
}
