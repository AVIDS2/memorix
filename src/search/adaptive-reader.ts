import { countTextTokens } from '../compact/token-budget.js';
import {
  formatMemoryReader, needsMoreEvidence,
  type MemoryPassage, type MemoryRequest, type MemoryResponder, type ReaderOptions,
} from './memory-reader.js';

export interface AdaptiveReaderOptions extends ReaderOptions {
  /** A second read can include the remaining ranked passages. Default 5. */
  initialSources?: number;
  /** Per-source limit on the second pass. Default 4096, or twice an unusually large first budget. */
  retryTokensPerSource?: number;
  /** Cap for the entire second input (message contents), including repeated context. Zero disables it. */
  maxExtraTokens?: number;
}

export type ReadTrigger = 'empty' | 'uncertain' | 'missing-quantity' | 'missing-reference';
export type ReadDecision = 'sufficient' | 'exhausted' | 'budget' | 'expanded';

export interface AdaptiveReadResult {
  answer: string;
  calls: number;
  reason: ReadDecision;
  trigger?: ReadTrigger;
  sourceIds: number[];
  partialIds: number[];
  inputTokens: number;
  extraTokens: number;
}

/** Signals of missing evidence, not an estimate of whether the model is correct. */
export function readTrigger(question: string, answer: string): ReadTrigger | undefined {
  const text = answer.trim().slice(0, 8192);
  if (!text) return 'empty';
  if (needsMoreEvidence(text)
    || /\b(?:unclear|unspecified|undetermined|not (?:enough|stated|given|recorded|clear|available)|can(?:not|['’]t) (?:tell|confirm|verify|calculate|infer)|(?:doesn['’]t|don['’]t|do not|does not) (?:say|show|specify|mention|know|have|include|establish|provide)|no (?:record|evidence|mention|information))\b|不(?:清楚|确定|知道)|未(?:提及|提到|说明|给出|记录)|没有(?:足够|明确|记录)|无法(?:确认|判断|得知|计算)|缺少(?:证据|信息)/iu.test(text)) {
    return 'uncertain';
  }
  if (/\bhow (?:many|much (?:money|time|more|less))\b|多少|几(?:次|天|个|年|件|小时|分钟)/iu.test(question)
    && !/[\p{N}零两〇一二三四五六七八九十百千万亿半]|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|(?:thir|four|fif|six|seven|eigh|nine)teen|(?:twen|thir|for|fif|six|seven|eigh|nine)ty|hundred|thousand|million|billion|dozen|half|both|none|neither|once|twice|a few|a couple|a single)\b/iu.test(text)) {
    return 'missing-quantity';
  }
}

type View = ReturnType<typeof formatMemoryReader>;
const cost = (request: MemoryRequest) => request.messages.reduce((sum, msg) => sum + countTextTokens(msg.content), 0);

// A confident answer can overlook a named item. Look in the evidence, excluding the question itself.
function missingReferences(question: string, first: View) {
  const refs = new Set<string>();
  for (const match of question.matchAll(/"([^"\n]{2,80})"|“([^”\n]{2,80})”|「([^」\n]{2,80})」|\b([A-Z][A-Z0-9]*[_-][A-Z0-9_-]{2,60})\b/gu)) {
    refs.add((match[1] ?? match[2] ?? match[3] ?? match[4]).trim().toLowerCase());
    if (refs.size >= 8) break;
  }
  if (!refs.size) return [];
  const shown = first.selected.map(row => row.text.toLowerCase());
  return [...refs].filter(ref => ref.length > 1 && !shown.some(text => text.includes(ref)));
}

function addsEvidence(first: View, next: View) {
  // Ignore omission markers and repeated copies of a session. Dates and roles matter.
  const prior = new Set(first.selected.flatMap(s => s.text.split('\n').map(line => JSON.stringify([s.at, line]))));
  return next.selected.some(s => s.text.split('\n').some(line =>
    line && line !== '…' && !prior.has(JSON.stringify([s.at, line]))));
}

/** Two calls at most. The host supplies a stable, already authorized ranking and a stateless responder. */
export async function readAdaptiveMemory(
  question: string, load: () => Promise<readonly MemoryPassage[]>, respond: MemoryResponder,
  options: AdaptiveReaderOptions = {},
): Promise<AdaptiveReadResult | undefined> {
  const { initialSources = 5, tokensPerSource = 640, mode, now, maxExtraTokens = 24576 } = options;
  const retry = options.retryTokensPerSource ?? Math.min(32768, Math.max(4096, tokensPerSource * 2));
  if (!Number.isSafeInteger(initialSources) || initialSources < 1 || initialSources > 20
    || !Number.isSafeInteger(tokensPerSource) || tokensPerSource < 1 || tokensPerSource > 32768
    || !Number.isSafeInteger(retry) || retry <= tokensPerSource || retry > 32768
    || !Number.isSafeInteger(maxExtraTokens) || maxExtraTokens < 0) throw new RangeError('Invalid adaptive reader budget');
  const sources = await load();
  if (!sources.length) return;
  if (sources.length > 20) throw new RangeError('Use at most 20 authorized passages');
  const snapshot = JSON.stringify(sources);
  const valid = async () => JSON.stringify(await load()) === snapshot && JSON.stringify(sources) === snapshot;
  const first = formatMemoryReader(question, sources.slice(0, initialSources), { tokensPerSource, mode, now });
  const called = first.request.sourceIds.length > 0;
  const initialCost = called ? cost(first.request) : 0;
  const answer = called ? await respond(first.request) : '';
  if (called && !await valid()) return;
  const gap = readTrigger(question, answer);
  const missing = gap ? [] : missingReferences(question, first);
  const trigger = gap ?? (missing.length ? 'missing-reference' : undefined);
  const stop = (reason: ReadDecision): AdaptiveReadResult | undefined => called && answer.trim() ? {
    answer, calls: 1, reason, trigger, inputTokens: initialCost, extraTokens: 0,
    sourceIds: first.request.sourceIds, partialIds: first.request.partialIds,
  } : undefined;
  if (!trigger) return stop('sufficient');
  if (!first.request.partialIds.length && sources.length <= initialSources) return stop('exhausted');
  if (!maxExtraTokens) return stop('budget');

  // Prefer more evidence. Shrink the per-source allowance if a full retry would overrun the cap.
  let budget = retry;
  while (budget > tokensPerSource) {
    const wider = formatMemoryReader(question, sources, { tokensPerSource: budget, mode, now });
    if (!addsEvidence(first, wider)) return stop('exhausted');
    if (missing.length && !wider.selected.some(row => {
      const text = row.text.toLowerCase();
      return missing.some(ref => text.includes(ref));
    })) return stop('exhausted');
    const extraTokens = cost(wider.request);
    if (extraTokens <= maxExtraTokens) {
      const expanded = await respond(wider.request);
      if (!await valid() || !expanded.trim()) return;
      return {
        answer: expanded, calls: called ? 2 : 1, reason: 'expanded', trigger,
        sourceIds: wider.request.sourceIds, partialIds: wider.request.partialIds,
        inputTokens: initialCost + extraTokens, extraTokens,
      };
    }
    budget = Math.min(budget - 1, Math.floor(budget * Math.min(0.75, maxExtraTokens / extraTokens)));
  }
  return stop('budget');
}
