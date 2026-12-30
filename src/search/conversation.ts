import { fitsInBudget, countTextTokens } from '../compact/token-budget.js';

const stop = new Set(('a an and any are as at be been by can could did do does for from had has have how i if in is it me my of on or s should that the their them there they this to was were what when where which who why will with would you your').split(' '));

export function terms(text: string): string[] {
  const tokens = text.toLowerCase().replace(/\p{Script=Han}+/gu, ' $& ').match(/[\p{L}\p{N}]+/gu) ?? [];
  const result: string[] = [];
  for (const word of tokens) {
    if (stop.has(word)) continue;
    if (!/^\p{Script=Han}/u.test(word)) {
      result.push(word);
      continue;
    }
    const chars = Array.from(word);
    if (chars.length === 1) result.push(word);
    for (let i = 1; i < chars.length; i++) result.push(chars[i - 1] + chars[i]);
  }
  return result;
}

export type ConversationVector = readonly number[] | Float32Array;
export type ConversationEmbedder = (texts: string[]) => Promise<readonly ConversationVector[]>;

function norm(vector: ConversationVector, dimension: number): number {
  if (!vector?.length || vector.length !== dimension) throw new Error('Invalid embedding dimension');
  let sum = 0;
  for (const v of vector) {
    if (!Number.isFinite(v)) throw new Error('Invalid embedding value');
    sum += v * v;
  }
  if (!Number.isFinite(sum) || !sum) throw new Error('Invalid embedding norm');
  return Math.sqrt(sum);
}

/** Rank a small, already authorized partition. Indices refer to input order. */
export async function rankConversation(
  query: string, texts: readonly string[], embed?: ConversationEmbedder,
): Promise<Array<{ index: number; score: number }>> {
  if (!query.trim() || !texts.length) return [];
  if (texts.length > 512 || texts.reduce((n, t) => n + t.length, query.length) > 8_000_000) {
    throw new RangeError('Use a smaller conversation partition');
  }
  return rankNotebook(query, texts, embed);
}

// Corpus-wide term statistics and a single stable sort keep relevance
// independent of page boundaries. Only one vector batch is held at a time.
export async function rankNotebook(
  query: string, texts: readonly string[], embed?: ConversationEmbedder,
  stillReadable?: (from: number, to: number) => Promise<boolean>,
): Promise<Array<{ index: number; score: number }>> {
  if (!query.trim() || !texts.length) return [];
  const words = new Set(terms(query));
  const frequency = new Map<string, number>();
  const docs = texts.map(text => {
    const tokens = terms(text);
    const counts = new Map<string, number>();
    for (const t of tokens) {
      if (words.has(t)) counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    for (const t of counts.keys()) frequency.set(t, (frequency.get(t) ?? 0) + 1);
    return { counts, length: tokens.length };
  });
  const avg = Math.max(1, docs.reduce((s, d) => s + d.length, 0) / docs.length);
  const lexical = docs.map(({ counts, length }) => {
    let score = 0;
    for (const [term, count] of counts) {
      const idf = Math.log((docs.length + 1) / (frequency.get(term)! + 0.5));
      score += idf * count / (count + 1.2 * (0.25 + 0.75 * length / avg));
    }
    return score;
  });
  const hits = lexical.map((score, index) => ({ index, score }));
  if (embed) {
    const max = lexical.reduce((best, v) => Math.max(best, v), 0);
    const boost = Math.min(0.18, 0.06 + avg / 4000);
    let dimension: number | undefined;
    for (let start = 0; start < texts.length;) {
      let end = start, size = query.length;
      while (end < texts.length && end - start < 512 && size + texts[end].length <= 8_000_000) {
        size += texts[end++].length;
      }
      if (start === end) throw new RangeError('Conversation item too large');
      // The previous callback may have suspended capture or revoked a note.
      if (start && stillReadable && !await stillReadable(start, end)) return [];
      const batch = await embed([query, ...texts.slice(start, end)]);
      if (batch.length !== end - start + 1) throw new Error('Misaligned embedding batch');
      const target = batch[0];
      dimension ??= target?.length;
      const q = norm(target, dimension);
      for (let i = start; i < end; i++) {
        const row = batch[i - start + 1];
        const length = norm(row, dimension);
        let dot = 0;
        for (let j = 0; j < row.length; j++) dot += target[j] * row[j];
        hits[i].score = dot / (q * length) + (max ? boost * lexical[i] / max : 0);
      }
      start = end;
    }
  }
  return hits.filter(hit => hit.score > 0).sort((a, b) => b.score - a.score || a.index - b.index);
}

/** Extract intact evidence, preserving original order and marking omissions. */
export function conversationExcerpt(query: string, text: string, budget: number): string {
  if (!Number.isSafeInteger(budget) || budget < 1) throw new RangeError('Invalid token budget');
  if (fitsInBudget(text, budget) !== false) return text;
  const words = new Set(terms(query));
  const parts = text.split(/\n(?=(?:user|assistant|excerpt): )/u);
  const spans: string[] = [];
  for (const part of parts) {
    const role = part.match(/^(?:user|assistant|excerpt): /u)?.[0] ?? '';
    const lines = part.slice(role.length).split(/(?<=[.!?。！？])\s+|\n+/u);
    let block = '';
    for (const line of lines) {
      if (block && block.length + line.length > 420) {
        spans.push(role + block);
        block = '';
      }
      block += (block ? ' ' : '') + line;
    }
    if (block) spans.push(role + block);
  }
  const candidates = spans.map((span, i) => {
    const overlap = new Set(terms(span).filter(t => words.has(t))).size;
    const correction = /\b(?:actually|instead|no longer|correction|changed|cancelled|not anymore)\b|改成|更正|取消|不再|改为/iu.test(span);
    return { i, score: overlap + (correction ? 1.5 : 0) + (span.startsWith('user: ') ? 0.6 : 0) };
  }).sort((a, b) => b.score - a.score || b.i - a.i);
  const selected: number[] = [];
  let result = '';
  let remaining = budget;
  for (const { i } of candidates) {
    if (remaining < 1) break;
    const cost = countTextTokens(spans[i]);
    if (cost > remaining) continue;
    const ordered = [...selected, i].sort((a, b) => a - b);
    const sample = ordered.map((j, k) =>
      (k && j > ordered[k - 1] + 1 ? '…\n' : '') + spans[j]).join('\n');
    if (fitsInBudget(sample, budget) === false) continue;
    selected.push(i);
    result = sample;
    remaining -= cost;
  }
  return result;
}
