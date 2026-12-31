// A compound token is compared as a whole. Keep case and separators significant
// even when FTS or the embedding model folds them together.
function identifiers(text: string): string[] {
  // Keep a Windows path together so its basename cannot become a separate key.
  const chunks = text.match(/[A-Za-z0-9#@._/\\-]+/g) ?? [];
  return chunks.map(chunk => chunk.replace(/\.$/, '')).filter(chunk =>
    /^#[0-9]+$/.test(chunk) || /^[A-Za-z0-9]+(?:[._/-][A-Za-z0-9]+)+$/.test(chunk));
}

export function singleIdentifier(query: string): string | undefined {
  const tokens = identifiers(query);
  if (tokens.length !== 1 || /:\/\/|@/.test(query)) return;
  // For explicit exclusions, defer to the unmodified retrieval order.
  if (/不要|排除|不是|别查|不查|不用|忽略|\b(?:not|except|exclude|ignore|without|instead of)\b/i.test(query)) return;
  const token = tokens[0];
  if (token.startsWith('#')) return token;
  // Avoid treating decimals and ordinary hyphenated words as technical keys.
  if (!/[A-Za-z]/.test(token) || !/[._/0-9]/.test(token)) return;
  return token;
}

export function containsIdentifier(fields: readonly string[], key: string): boolean {
  if (!fields.some(field => field.includes(key))) return false;
  const folded = key.toLowerCase();
  let found = false;
  for (const field of fields) {
    if (!field.toLowerCase().includes(folded)) continue;
    const tokens = new Set(identifiers(field));
    // Migration notes can name the old and new paths in different fields.
    for (const token of tokens) {
      if (token.toLowerCase() === folded && token !== key) return false;
    }
    if (tokens.has(key)) {
      if (tokens.size > 1) return false;
      found = true;
    }
  }
  return found;
}
