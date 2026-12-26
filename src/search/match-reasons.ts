/**
 * 向量排序留下和纯词法 fuzzy 分开的标记。
 * mode 为 vector 或 vector-only 时，没有字段贴上就标 vector，不再只剩 fuzzy。
 */
export function labelMatchReasons(fieldHits: readonly string[], mode: string): string[] {
  const reasons = [...fieldHits];
  const rankedByVector = mode === 'vector' || mode.startsWith('vector-only') || mode.startsWith('vector ');
  if (reasons.length === 0) reasons.push(rankedByVector ? 'vector' : 'fuzzy');
  else if (rankedByVector && !reasons.includes('vector')) reasons.push('vector');
  return reasons;
}

const OVERLAP_SYNONYMS: Array<[string, string[]]> = [
  ['密钥', ['凭据', 'credential', 'secret']],
  ['泄露', ['leak']],
  ['复盘', ['收尾']],
];

function queryTerms(query: string): string[] {
  return query.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
}

export function queryOverlapTokens(query: string): string[] {
  const raw = queryTerms(query);
  const tokens = new Set<string>();
  for (const token of raw) {
    if (token.length > 1) tokens.add(token);
    for (const run of token.match(/[\u4e00-\u9fff]+/gu) ?? []) {
      for (let index = 0; index < run.length - 1; index += 1) tokens.add(run.slice(index, index + 2));
      for (const [needle, extras] of OVERLAP_SYNONYMS) {
        if (!run.includes(needle)) continue;
        for (const extra of extras) tokens.add(extra);
      }
    }
  }
  return [...tokens];
}

export function textOverlap(text: string, tokens: readonly string[]): number {
  const haystack = text.toLowerCase();
  return tokens.reduce((count, token) => count + (haystack.includes(token) ? 1 : 0), 0);
}

/**
 * 窗口里词重叠更少的位置，换成窗口外重叠严格更多的近邻。
 * 第 1 名保持不动。重叠数相同则保持原来的顺序。
 */
export function promoteOverlappingNeighbors<T extends { title?: string; entityName?: string }>(
  entries: readonly T[],
  limit: number,
  tokens: readonly string[],
  context?: { query: string; isSupplement?: (entry: T) => boolean },
): T[] {
  const next = [...entries];
  if (tokens.length === 0 || limit <= 1) return next;
  // A single sliding bigram from a longer Chinese phrase is weak evidence.
  // Keep standalone terms and explicit synonym expansions eligible on their own.
  const standalone = new Set(context ? queryTerms(context.query) : tokens);
  for (const [needle, extras] of OVERLAP_SYNONYMS) {
    if (tokens.includes(needle)) {
      standalone.add(needle);
      for (const extra of extras) standalone.add(extra);
    }
  }
  const strongTokens = tokens.filter(token => !/^[\u4e00-\u9fff]{2}$/u.test(token) || standalone.has(token));
  const textOf = (entry: T) => `${entry.title ?? ''} ${entry.entityName ?? ''}`;
  // Allow one semantic neighbor to benefit from a partial match. Otherwise
  // repeated fragments can evict every paraphrase except the first hit.
  let promotedFragment = false;
  for (;;) {
    let weakestIndex = -1;
    let weakestOverlap = Number.POSITIVE_INFINITY;
    const window = Math.min(limit, next.length);
    for (let index = 1; index < window; index += 1) {
      const overlap = textOverlap(textOf(next[index]), tokens);
      if (overlap < weakestOverlap) {
        weakestOverlap = overlap;
        weakestIndex = index;
      }
    }
    let strongestIndex = -1;
    let strongestOverlap = -1;
    let strongestIsFragment = false;
    for (let index = limit; index < next.length; index += 1) {
      const text = textOf(next[index]);
      const overlap = textOverlap(text, tokens);
      if (overlap > strongestOverlap) {
        const fragment = overlap === 1 && !textOverlap(text, strongTokens);
        if (fragment && (promotedFragment || context?.isSupplement?.(next[index]))) continue;
        strongestIsFragment = fragment;
        strongestOverlap = overlap;
        strongestIndex = index;
      }
    }
    if (weakestIndex === -1 || strongestIndex === -1 || strongestOverlap <= weakestOverlap) break;
    if (strongestIsFragment) promotedFragment = true;
    const displaced = next[weakestIndex];
    next[weakestIndex] = next[strongestIndex];
    next[strongestIndex] = displaced;
  }
  return next;
}

export function comparisonOperands(query: string): [string, string] | null {
  if (query.length > 1024) return null;
  const normalized = query.normalize('NFKC').trim().replace(/[?？]$/u, '').trim();
  const englishPrefix = normalized.match(/^(?:compare|contrast|comparison\s+(?:of|between)|difference\s+between)\s+(.+)$/i);
  const chinesePrefix = normalized.match(/^(?:对比|比较|对照)\s*(.+)$/u);
  const chineseSuffix = normalized.match(/^(.+?)(?:有什么区别|有何区别|的区别|的差异|相比|对比|比较|对照)$/u);
  const directEnglishVersus = normalized.match(/^(.+?)\s+(?:versus|vs\.?)\s+(.+)$/i);

  if (directEnglishVersus) return [directEnglishVersus[1], directEnglishVersus[2]];

  const chinese = Boolean(chinesePrefix || chineseSuffix);
  const body = englishPrefix?.[1] ?? chinesePrefix?.[1] ?? chineseSuffix?.[1];
  if (!body) return null;

  const parts = chinese
    ? body.match(/^(.+?)\s*(?:与|和|跟|及)\s*(.+)$/u)
    : body.match(/^(.+?)\s+(?:and|with|against|versus|vs\.?|to)\s+(.+)$/i);
  return parts ? [parts[1].trim(), parts[2].trim()] : null;
}

/**
 * For explicit comparisons, keep the first-ranked result fixed and let a
 * strongly supported second operand pass a near-duplicate of the first. The
 * high-precision query shape and bounded candidate pool prevent an isolated
 * tail word from displacing an otherwise relevant neighbor.
 */
export function promoteComplementaryNeighbors<T extends { title?: string; entityName?: string }>(
  entries: readonly T[],
  limit: number,
  query: string,
): T[] {
  const next = [...entries];
  const requestedLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  const window = Math.min(requestedLimit, next.length);
  if (window <= 1) return next;

  const operands = comparisonOperands(query);
  if (!operands) return next;
  const groups = operands.map((operand) => [...new Set(queryOverlapTokens(operand))]);
  if (groups[0].length === 0 || groups[1].length === 0) return next;

  const textOf = (entry: T) => `${entry.title ?? ''} ${entry.entityName ?? ''}`.normalize('NFKC').toLowerCase();
  const coverageOf = (entry: T, tokens: readonly string[]) => {
    const text = `${entry.title ?? ''} ${entry.entityName ?? ''}`.normalize('NFKC').toLowerCase();
    return tokens.filter((token) => text.includes(token));
  };
  const supportsOperand = (entry: T, operand: string, tokens: readonly string[]) => {
    const text = textOf(entry);
    const matchedCount = coverageOf(entry, tokens).length;
    const literal = operand.normalize('NFKC').trim().toLowerCase();
    const required = Math.max(2, Math.ceil(tokens.length * 0.4));
    return { matchedCount, supported: Boolean(literal) && text.includes(literal) || matchedCount >= required };
  };

  const firstSupports = groups.map((tokens, index) => supportsOperand(next[0], operands[index], tokens).supported);
  const targetGroup = firstSupports[0] && !firstSupports[1] ? 1 : firstSupports[1] && !firstSupports[0] ? 0 : -1;
  if (targetGroup === -1) return next;

  const current = supportsOperand(next[1], operands[targetGroup], groups[targetGroup]);
  const poolEnd = Math.min(next.length, 12);
  let strongestIndex = -1;
  let strongestCoverage = current.matchedCount;
  for (let candidateIndex = 2; candidateIndex < poolEnd; candidateIndex += 1) {
    const candidate = supportsOperand(next[candidateIndex], operands[targetGroup], groups[targetGroup]);
    if (candidate.supported && candidate.matchedCount > strongestCoverage) {
      strongestCoverage = candidate.matchedCount;
      strongestIndex = candidateIndex;
    }
  }

  if (strongestIndex !== -1) [next[1], next[strongestIndex]] = [next[strongestIndex], next[1]];

  return next;
}
