import { expect, it } from 'vitest';
import { selectIssueHistory } from '../../src/search/issue-history.js';

const old = { text: 'Unexpected format in parseJson', files: ['lib/parser.ts'], tokens: 120 };
const noise = { text: 'Update library release notes', files: ['README.md'], tokens: 32 };

it('ignores matching issue templates and URL paths while retaining visible identifiers', () => {
  const boilerplate = '<!-- community discussion guidelines --> https://docs.example.org/parseJson';
  expect(selectIssueHistory(boilerplate, [old])).toEqual([]);
  expect(selectIssueHistory('parseJson', [{ ...old, text: boilerplate }])).toEqual([]);
  expect(selectIssueHistory(boilerplate + '\nparseJson', [old])).toEqual([old]);
});

it('requires stronger evidence for body-only matches than title or path matches', () => {
  const history = { ...old, text: 'array type validation' };
  expect(selectIssueHistory('mapping\narray type validation', [history])).toEqual([]);
  expect(selectIssueHistory('mapping\narray type validation parser', [history])).toEqual([history]);
});

it('does not substitute a different API or rule just because the vocabulary matches', () => {
  const other = { ...old, text: 'Unexpected format in parseHtml' };
  expect(selectIssueHistory('Unexpected format in parseJson', [other, old])).toEqual([old]);
  expect(selectIssueHistory('Unexpected format in `rules/no-retry`', [old])).toEqual([]);
});

it('prefers a matching identifier over unrelated recent issues and abstains on boilerplate', () => {
  expect(selectIssueHistory('parseJson formats', [noise, old])).toEqual([old]);
  expect(selectIssueHistory('Fix the problem with my code', [noise, old])).toEqual([]);
});

it('keeps complete entries under the budget and prefers different evidence', () => {
  const variant = { text: 'parseJson unexpected input', files: ['lib/lexer.ts'], tokens: 140 };
  expect(selectIssueHistory('parseJson', [old, { ...old }, variant])).toEqual([old, variant]);
  expect(selectIssueHistory('parseJson', [old, variant], 130)).toEqual([old]);
  expect(selectIssueHistory('parseJson', [old], 0)).toEqual([]);
  expect(selectIssueHistory('parseJson', [{ ...old, tokens: -1 }])).toEqual([]);
});

it('matches paths and does not confuse a repeated generic word with evidence', () => {
  expect(selectIssueHistory('lib/parser.ts', [old, noise])).toEqual([old]);
  expect(selectIssueHistory('fix fix fix bug', [{ ...old, text: 'fix bug' }])).toEqual([]);
});
