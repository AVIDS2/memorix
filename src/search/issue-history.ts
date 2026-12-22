/** A caller-supplied, already authorized and redacted issue summary. */
export interface IssueHistoryEntry {
  text: string;
  files: readonly string[];
  /** Cost of the entire rendered entry, including separators. */
  tokens: number;
}

const generic = new Set(('and are bug can code could does error expected fix for from have how issue new not ' +
  'problem should that the this when which will with would you your please using use what test tests ' +
  'src lib index dist readme json package node undefined version steps reproduce actual behavior').split(' '));

function terms(text: string): Set<string> {
  const tokens = text.slice(0, 8192).toLowerCase().match(/[a-z][a-z0-9_]{2,}|[\p{Script=Han}]{2,}/gu) ?? [];
  return new Set(tokens.filter(t => !generic.has(t)));
}

/**
 * Select compact engineering context from ranked, readable candidates.
 * Keep input rank on ties. Preserve whole entries and avoid repeated path sets.
 * This is an optional post-filter, never a permission or verification check.
 */
export function selectIssueHistory<T extends IssueHistoryEntry>(
  query: string, ranked: readonly T[], maxTokens = 360,
): T[] {
  if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) return [];
  const title = terms(query.split(/\r?\n/, 1)[0]);
  const wanted = terms(query);
  const candidates = ranked.slice(0, 32).flatMap(entry => {
    if (!Number.isSafeInteger(entry.tokens) || entry.tokens <= 0 || entry.tokens > maxTokens) return [];
    const files = [...new Set(entry.files.slice(0, 24))].sort();
    const paths = terms(files.join(' '));
    const words = terms(entry.text);
    let score = 0;
    for (const word of wanted) {
      if (paths.has(word) || words.has(word)) {
        score += (title.has(word) ? 3 : 1) * (paths.has(word) ? 2 : 1);
      }
    }
    const key = files.length ? JSON.stringify(files) : entry.text;
    return score >= 3 ? [{ entry, key, score }] : [];
  });
  const selected: T[] = [];
  const seen = new Set<string>();
  for (const { entry, key } of candidates.sort((a, b) => b.score - a.score)) {
    if (seen.has(key) || entry.tokens > maxTokens) continue;
    seen.add(key);
    selected.push(entry);
    maxTokens -= entry.tokens;
    if (selected.length === 2) break;
  }
  return selected;
}
