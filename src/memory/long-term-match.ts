import type { LongTermMemory } from './long-term-types.js';

// Explicit contrasts can end a negation even in speech without punctuation.
// "不要同时…" is a single prohibition, unlike "…不变同时…".
const CLAUSE_BOUNDARY = /[，,;；。!?！？\n]|(?<!不)但是?|而是|(?<=不变|原样)同时/u;

/** Clauses explicitly preserving existing values should not supply positive
 * evidence for an unsolicited preference. Keep the actual task unchanged. */
export function positiveClauses(task: string): { positive: string; restricted: boolean; excluded: string[] } {
  // A-not-A questions ask about an action rather than excluding it.
  const parts = task.normalize('NFKC').toLowerCase().replace(/(\p{Script=Han}{1,2})不\1/gu, '$1')
    .split(CLAUSE_BOUNDARY);
  const preserve = /保持原|维持原|原样|不变|(?:别|不要|无需|不用|禁止|不许)(?:再|去)?(?:改|动|调整|修改|变更)|\b(?:unchanged|as[- ]is)\b/u;
  const exclude = /(?:也)?不是|不需要|不要|不许|无需|禁止|\bdo not\b|^\s*(?:先|暂时|请|也)?(?:别(?!的|人)|不(?!过|仅|但|同|能))/u;
  const excluded: string[] = [];
  let restricted = false;
  const included = parts.map(part => {
    const match = exclude.exec(part);
    const index = match?.index ?? -1;
    if (match) {
      const action = part.slice(index + match[0].length).trim();
      if (action.length >= 2) excluded.push(action);
    }
    if (index < 0 && !preserve.test(part)) return part;
    restricted = true;
    return index < 0 ? '' : part.slice(0, index);
  });
  return { positive: included.join(' ').trim(), restricted, excluded };
}

/** Preserve the unmodified task as the primary query. A longer Han request
 * can also carry independent actions, each much shorter than its background. */
export function intentClauses(task: string): string[] {
  const parts = task.split(CLAUSE_BOUNDARY).map(part => part.trim())
    .filter(part => /\p{Script=Han}/u.test(part) && part.length >= 5
      && !/^(?:别|不|无需|禁止|(?:暂时|目前|还)?没有)/u.test(part) && !positiveClauses(part).restricted);
  return parts.length > 1 || positiveClauses(task).restricted ? [...new Set(parts)].slice(0, 3) : [];
}

// A single Han pair often identifies only the broad topic. Count disjoint
// pairs, once each, with evidence in the fields that describe when to apply it.
export function hanEvidence(task: string): (memory: LongTermMemory) => {
  priority: number; supported: boolean; corroborated: boolean; hits: Set<string>; focusHits: Set<string>;
} {
  // Prepare once per task. Keep a slot for every pair, including excluded
  // pairs, because a match must skip exactly one overlapping position.
  const generic = new Set(['这个', '那个', '我们', '项目', '仓库', '需要', '可以', '一下', '帮我', '之前', '一个', '今天']);
  const runs = (task.slice(0, 1024).match(/\p{Script=Han}{2,}/gu) ?? []).map(run => {
    const chars = Array.from(run);
    const pairs: string[] = [];
    for (let i = 1; i < chars.length; i++) {
      const pair = chars[i - 1] + chars[i];
      pairs.push(generic.has(pair) || /[的了]/u.test(pair) ? '' : pair);
    }
    return pairs;
  });
  return memory => {
    const hits = new Set<string>();
    const focusHits = new Set<string>();
    if (!runs.length) return { priority: 0, supported: false, corroborated: false, hits, focusHits };
    const scope = [memory.applicability, ...memory.tags].join(' ').normalize('NFKC');
    const focus = memory.title.normalize('NFKC') + ' ' + scope;
    const detail = [memory.content, ...memory.facts].join(' ').normalize('NFKC');
    let applicable = false;
    for (const run of runs) {
      for (let i = 0; i < run.length; i++) {
        const pair = run[i];
        if (!pair || hits.has(pair)) continue;
        if (focus.includes(pair)) {
          focusHits.add(pair);
          if (scope.includes(pair)) applicable = true;
        } else if (!detail.includes(pair)) continue;
        hits.add(pair);
        i++;
      }
    }
    return {
      priority: focusHits.size * 2 + hits.size,
      supported: focusHits.size > 0 && (hits.size >= 3 || (focusHits.size >= 2 && applicable)),
      corroborated: focusHits.size > 0,
      focusHits,
      hits,
    };
  };
}

/** A rank is not a confidence score. Admit a weak top hit only with textual
 * corroboration and a distinct upper outlier in a non-trivial sample. */
export function standoutSimilarity(scores: number[]): number | undefined {
  if (scores.length < 8) return;
  const sorted = scores.sort((a, b) => b - a);
  const upper = sorted[Math.floor(sorted.length / 4)];
  const lower = sorted[Math.floor(sorted.length * 3 / 4)];
  const spread = upper - lower;
  const best = sorted[0];
  // Tukey upper fence plus a margin relative to the remaining cosine distance.
  if (best > 0 && best > upper + 1.5 * spread && best - sorted[1] > (1 - best) / 10) return best;
}

/** A short field can express an action more precisely than its long
 * explanation. Keep the evidence separate until the reader is rechecked. */
export interface ClauseMatch {
  document?: number;
  title?: number;
  scope?: number;
}

export function distinctFieldMatch(
  matches: Map<string, ClauseMatch>, minimum: number,
): { id: string; score: number } | undefined {
  const ranked = (field: keyof ClauseMatch) => [...matches]
    .filter(([, hit]) => hit[field] !== undefined)
    .sort(([, a], [, b]) => b[field]! - a[field]!);
  const titles = ranked('title');
  const scopes = ranked('scope');
  const docs = ranked('document');
  for (const [field, list] of [['title', titles], ['scope', scopes]] as const) {
    if (list.length < 2) continue;
    const [id, hit] = list[0];
    const score = hit[field]!;
    if (hit.title === undefined || hit.scope === undefined) continue;
    if (score < minimum || score - list[1][1][field]! <= (1 - score) / 10) continue;
    const both = titles[0]?.[0] === id && scopes[0]?.[0] === id;
    const supported = docs[0]?.[0] === id && docs.length > 1
      && hit.document! > docs[1][1].document!;
    if ((both && (hit.title + hit.scope) / 2 >= minimum)
      || (supported && standoutSimilarity(list.map(([, value]) => value[field]!)) === score)) return { id, score };
  }
}
