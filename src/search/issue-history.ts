/** A caller-supplied, already authorized and redacted issue summary. */
export interface IssueHistoryEntry {
  text: string;
  files: readonly string[];
  /** Cost of the entire rendered entry, including separators. */
  tokens: number;
}

const generic = new Set(('and are bug can code could does error expected fix for from have how issue new not ' +
  'problem should that the this when which will with would you your please using use what test tests ' +
  'src lib index dist readme json package node undefined version steps reproduce actual behavior ' +
  'consider following description hello report feature request example examples').split(' '));

function issueText(text: string): string {
  return text.slice(0, 8192)
    .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
    .replace(/https?:\/\/[^\s)]+/gi, ' ');
}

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
  const body = issueText(query).trim();
  const headline = body.split(/\r?\n/, 1)[0];
  const title = terms(headline);
  // A named API or quoted rule is more specific than shared framework vocabulary.
  const identifiers = [
    ...Array.from(headline.matchAll(/`([\w./-]{3,})`/g), m => m[1]),
    ...(headline.match(/\b[a-z]+[A-Z][a-zA-Z0-9]+\b/g) ?? []),
  ].map(token => token.toLowerCase()).filter(token => !generic.has(token));
  const wanted = terms(body);
  const candidates = ranked.slice(0, 32).flatMap(entry => {
    if (!Number.isSafeInteger(entry.tokens) || entry.tokens <= 0 || entry.tokens > maxTokens) return [];
    const files = [...new Set(entry.files.slice(0, 24))].sort();
    const paths = terms(files.join(' '));
    const description = issueText(entry.text);
    const evidence = (description + '\n' + files.join('\n')).toLowerCase();
    if (identifiers.length && !identifiers.some(token => evidence.includes(token))) return [];
    const words = terms(description);
    let score = 0;
    let anchored = false;
    for (const word of wanted) {
      if (paths.has(word) || words.has(word)) {
        if (title.has(word) || paths.has(word)) anchored = true;
        score += (title.has(word) ? 3 : 1) * (paths.has(word) ? 2 : 1);
      }
    }
    // Weak body-only overlap is common between unrelated issues in one repo.
    if (!anchored && score < 5) return [];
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
