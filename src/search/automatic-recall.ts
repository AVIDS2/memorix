import type { Observation } from '../types.js';
import { queryOverlapTokens } from './match-reasons.js';

// Common prompt scaffolding cannot, on its own, justify adding project history.
const generic = new Set((
  'the a an and or in on for from of to at by with this that it is was my our we you can could please ' +
  'fix fixup fixing repair debug implement update change add run check test tests review refactor issue ' +
  'problem bug regression error code project repo memory memories search show find previous'
).split(' '));

function normalize(text: string): string {
  return text.normalize('NFKC').toLowerCase().replaceAll('\\', '/');
}

function terms(text: string): Set<string> {
  const words = text.match(/[\p{Script=Han}]+|(?:(?!\p{Script=Han})[\p{L}\p{N}_])+/gu) ?? [];
  return new Set(words.flatMap(word => /\p{Script=Han}/u.test(word) ? queryOverlapTokens(word) : [word])
    .filter(word => word.length > 1 && !/^\d+$/u.test(word) && !generic.has(word)));
}

function paths(text: string): string[] {
  // Chinese prose often touches an ASCII path on both sides without spaces.
  return (text.match(/[a-z0-9_./@-]+/gu) ?? [])
    .map(word => word.replace(/^\.?\//, '').replace(/\.$/, ''))
    .filter(word => /[a-z0-9_-]\.(?:[cm]?[jt]sx?|py|rs|go|java|sql|toml|md|json|ya?ml|sh|css|html|cpp|h|c|cs|php|rb|vue)$/u.test(word));
}

function identifiers(text: string): Map<string, Set<string>> {
  const groups = new Map<string, Set<string>>();
  for (const match of text.replace(/\bv(?=\d+\.\d+)/gu, '').matchAll(/(?<![\w#])(#|[a-z]{1,8}(?=\d{3,}\b))?(\d+(?:\.\d+)*)(?!\w)/gu)) {
    const [, prefix, digits] = match;
    const kind = prefix ?? (digits.includes('.') ? 'version' : 'number');
    const values = groups.get(kind) ?? new Set<string>();
    values.add(digits);
    groups.set(kind, values);
  }
  return groups;
}

/** Conservative gate for unsolicited context only. Explicit search remains exploratory. */
export function automaticRecallMatcher(query: string): (row: Observation) => boolean {
  // Formatting requests such as "in 3 steps" do not describe stored values.
  const text = normalize(query).replace(/\b\d+\s+(?:steps?|points?|examples?)\b|\d+\s*(?:步|个例子|条建议)/gu, ' ');
  const requestedPaths = paths(text);
  const requestedIds = identifiers(text);
  const topics = [...terms(text.replace(/修复|修改|调试|实现|优化|问题|报错|测试|请帮我|代码|项目|记忆|之前|回归/gu, ' '))];
  return row => {
    const evidence = normalize([row.title, row.entityName, row.narrative, ...row.facts,
      ...row.concepts, ...row.filesModified].join('\n'));
    if (requestedPaths.length) {
      const files = paths(evidence);
      if (!requestedPaths.some(path => files.some(file => file === path || file.endsWith('/' + path)))) return false;
    }
    if (requestedIds.size) {
      const found = identifiers(evidence);
      // Alternatives of one kind are allowed, but an issue number cannot
      // compensate for a different compiler error or release version.
      for (const [kind, values] of requestedIds) {
        if (![...values].some(value => found.get(kind)?.has(value))) return false;
      }
    }
    if (requestedPaths.length || [...requestedIds.keys()].some(kind => kind !== 'number')) return true;
    const found = terms(evidence);
    return topics.some(topic => found.has(topic));
  };
}
