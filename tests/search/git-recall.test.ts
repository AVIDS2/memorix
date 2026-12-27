import { describe, expect, it } from 'vitest';
import { pickGitHistory } from '../../src/search/automatic-recall.js';

const patch = (title: string, ...concepts: string[]) => ({ title, concepts, filesModified: ['lib/data.py'] });
const cache = patch('Handle missing keys', 'load_index');
const other = patch('Adjust output format', 'save_index');

describe('unsolicited commit history', () => {
  it('needs more than a path, a generic word or a related name', () => {
    for (const query of ['Fix lib/data.py', 'Fix missing input in lib/data.py', 'Fix load_index_v2', 'handle error']) {
      expect(pickGitHistory(query, [cache, other])).toBeUndefined();
    }
  });
  it('requires a unique lead, independent of order', () => {
    const tie = patch('Document arguments', 'load_index');
    for (const rows of [[tie, cache], [cache, tie]]) {
      expect(pickGitHistory('Fix load_index()', rows)).toBeUndefined();
      expect(pickGitHistory('Fix missing keys in load_index()', rows)).toBe(cache);
    }
    expect(pickGitHistory('修复load_index', [other, cache])).toBe(cache);
    expect(pickGitHistory('Fix missing keys', [cache])).toBe(cache);
  });
  it('does not count a common package prefix as a second subject', () => {
    const sibling = patch('Support new payload for sdk.client.write');
    const correct = patch('Use payload in sdk.open_session', 'open_session');
    expect(pickGitHistory('Support payload in sdk.open_session()', [sibling])).toBeUndefined();
    expect(pickGitHistory('Support payload in sdk.open_session()', [correct, sibling])).toBe(correct);
  });
  it('does not turn a filename into a symbol when punctuation follows it', () => {
    const row = { ...patch('Change load_index', 'load_index'), filesModified: ['lib/load_index.py'] };
    expect(pickGitHistory('Fix lib/load_index.py, please', [row])).toBeUndefined();
  });
  it('honours refusals, mismatched identifiers and paths even for a strong lead', () => {
    for (const query of ['No history, fix load_index', '不要查历史，修复load_index', 'load_index in ui/data.py', 'load_index TS2322']) {
      expect(pickGitHistory(query, [cache])).toBeUndefined();
    }
  });
});
