import type { Observation } from '../types.js';
import { declinesMemory, localOnly, unsafe } from '../memory/prompt-privacy.js';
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
export function automaticRecallMatcher(query: string): (row: Pick<Observation, 'title' | 'entityName' | 'narrative' | 'facts' | 'concepts' | 'filesModified'>) => boolean {
  if (declinesMemory(query)) return () => false;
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

type GitLead = Pick<Observation, 'title' | 'concepts' | 'filesModified'>;

// A commit is evidence of a change, not necessarily advice for today's task.
// Ignore shared filenames and commit boilerplate. A distinctive symbol or two
// independent subject words can justify one lead. Recency never breaks a tie.
export function pickGitHistory<T extends GitLead>(query: string, rows: readonly T[]): T | undefined {
  if (!rows.length || localOnly.test(query) || unsafe.test(query)) return;
  const matches = automaticRecallMatcher(query);
  // Drop paths before splitting identifiers (including paths before commas).
  // A lower-case namespace alone says little about the requested member.
  const subject = normalize(query)
    .replace(/[a-z0-9_./@-]+/gu, word => word.includes('.') && paths(word).length ? ' ' : word);
  const prefixes = new Set(query.match(/\b[a-z_][a-z_0-9]*(?=\.[a-zA-Z_])/g) ?? []);
  const topics = [...terms(subject)].filter(t => !/^(?:handle|handling|support|when|with|using|from|into|should|not|new|use|allow|function|class|value|type|return|invalid|修复|修改|测试|问题|代码|实现)$/.test(t));
  const symbols = new Set((query.match(/[a-zA-Z_]\w*/g) ?? [])
    .filter(s => /[a-z][A-Z]|[a-zA-Z]_[a-zA-Z]/.test(s) && !/^(?:TypeError|ValueError|IndexError|KeyError)$/.test(s))
    .map(s => s.toLowerCase()));
  let best = 0;
  let winner: T | undefined;
  for (const row of rows) {
    if (unsafe.test(row.title) || !matches({ ...row, entityName: '', narrative: '', facts: [] })) continue;
    const found = terms(normalize([row.title, ...row.concepts].join(' ')));
    const shared = topics.filter(t => !prefixes.has(t) && found.has(t));
    const exact = shared.some(t => symbols.has(t));
    if (!exact && shared.length < 2) continue;
    const score = shared.length + (exact ? 3 : 0);
    if (score > best) {
      best = score;
      winner = row;
    } else if (score === best) winner = undefined;
  }
  return winner;
}
