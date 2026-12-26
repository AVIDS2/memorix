import { terms } from './conversation.js';
import type { MemoryPassage } from './memory-reader.js';

type Bag = { size: number; frequency: Map<string, number> };

function bm25(query: string[], bags: Bag[]) {
  const average = Math.max(1, bags.reduce((n, bag) => n + bag.size, 0) / bags.length);
  const weights = new Map(query.map(term => {
    const hits = bags.filter(bag => bag.frequency.has(term)).length;
    return [term, Math.log(1 + (bags.length - hits + 0.5) / (hits + 0.5))];
  }));
  const scores = bags.map(({ size, frequency }) => {
    const norm = 1.2 * (0.25 + 0.75 * size / average);
    let score = 0;
    for (const [term, count] of frequency) score += weights.get(term)! * count * 2.2 / (count + norm);
    return score;
  });
  return { scores, weights };
}

/**
 * Reorder a small, already authorized candidate set. Combine the host rank
 * with whole-passage, user-only and strongest-turn lexical evidence.
 * Stable ties retain host order. No mutation, model calls or memory writes.
 */
export function rerankMemoryPassages(question: string, sources: readonly MemoryPassage[]): MemoryPassage[] {
  if (!question.trim() || question.length > 8192 || sources.length > 20) throw new RangeError('Invalid passage ranking input');
  const query = new Set(terms(question));
  const personal = !/\b(you|your|suggested|recommended)\b|你(?:的|说|建议|推荐)/iu.test(question);
  const ids = new Set<number>();
  let chars = 0;
  const docs = sources.map(source => {
    if (ids.has(source.id) || !Number.isSafeInteger(source.id) || source.turns.length > 1024) throw new Error('Invalid memory source');
    ids.add(source.id);
    const all: Bag = { size: 0, frequency: new Map() };
    const user: Bag = { size: 0, frequency: new Map() };
    const turns = source.turns.map(({ role, text }) => {
      if (!['user', 'assistant', 'excerpt'].includes(role)) throw new Error('Invalid memory role');
      chars += text.length;
      if (chars > 2_000_000) throw new RangeError('Use a smaller evidence set');
      const words = terms(text);
      const relevant = words.filter(word => query.has(word));
      for (const bag of role === 'user' ? [all, user] : [all]) {
        bag.size += words.length;
        for (const term of relevant) bag.frequency.set(term, (bag.frequency.get(term) ?? 0) + 1);
      }
      return { role, matches: new Set(relevant) };
    });
    return { all, user, turns };
  });
  if (sources.length < 2 || !query.size) return [...sources];
  const full = bm25([...query], docs.map(d => d.all));
  const user = bm25([...query], docs.map(d => d.user));
  const scores = docs.map(({ turns }, index) => {
    let strongest = 0;
    for (const { role, matches } of turns) {
      let sum = 0;
      for (const term of matches) sum += full.weights.get(term)!;
      strongest = Math.max(strongest, sum * (personal && role !== 'user' ? 0.65 : 1));
    }
    return { index, score: full.scores[index] + (personal ? 0.85 : 0.13) * user.scores[index] + 1.3 * strongest };
  });
  scores.sort((a, b) => b.score - a.score || a.index - b.index);
  const ranks = scores.map(({ index }, rank) => ({ index, sum: index + rank }));
  ranks.sort((a, b) => a.sum - b.sum || a.index - b.index);
  return ranks.map(({ index }) => sources[index]);
}
