import type { EvidenceLine } from './evidence-review.js';

// The strict contract deliberately trades recall for verifiable quotation.
// Preserve case, negation, conditions and punctuation inside each sentence.
function sentences(text: string): string[] {
  return text.normalize('NFC').split(/(?<=[.!?])\s+|(?<=[。！？])\s*|[\r\n]+/u)
    .map(s => s.trim().replace(/\s+/gu, ' ').replace(/[。.]$/u, ''))
    .filter(Boolean);
}

export function isExtractivelySupported(answer: string, evidence: readonly EvidenceLine[], question = '') {
  const claims = new Set(sentences(answer));
  if (!claims.size || !evidence.length) return false;
  const user = /\b(?:i|me|my|mine|we|us|our)\b|我/iu.test(question);
  const assistant = /\b(?:you|your|assistant)\b|你/iu.test(question);
  const matched = new Set<string>();
  for (const line of evidence) {
    if (user !== assistant && line.role !== (user ? 'user' : 'assistant')) return false;
    let relevant = false;
    for (const sentence of sentences(line.text)) {
      if (!claims.has(sentence)) continue;
      relevant = true;
      matched.add(sentence);
    }
    if (!relevant) return false;
  }
  if (matched.size !== claims.size) return false;
  for (const match of question.matchAll(/"([^"\n]{1,80})"|“([^”\n]{1,80})”|「([^」\n]{1,80})」/gu)) {
    if (!answer.includes(match[1] ?? match[2] ?? match[3])) return false;
  }
  return true;
}
