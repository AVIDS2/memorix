import { describe, expect, it } from 'vitest';
import { parseManagement } from '../../src/cli/personal-management-args.js';

const a = '123e4567-e89b-42d3-a456-426614174000';
const b = '123e4567-e89b-42d3-a456-426614174001';

describe('personal management CLI arguments', () => {
  it('parses optional list filters without adding defaults', () => {
    expect(parseManagement(['list'])).toEqual({ action: 'list' });
    expect(parseManagement(['list', '--before', '2026-12-31T10:00:00Z', '--after', a,
      '--limit', '100', '--archived', '--json'])).toEqual({
      action: 'list', before: '2026-12-31T10:00:00Z', afterId: a, limit: 100, archived: true,
    });
  });

  it('parses batch targets, exceptions and explicit application', () => {
    for (const mode of ['revoke', 'archive']) {
      expect(parseManagement([mode, '--ids', `${a}, ${b}`, '--except', b, '--apply', '--json']))
        .toEqual({ action: 'batch', mode, ids: [a, b], except: [b], apply: true });
    }
    expect(parseManagement(['erase', '--ids', a])).toEqual({
      action: 'batch', mode: 'erase', ids: [a], except: [], apply: false,
    });
  });

  it('rejects invalid filters and unsupported options', () => {
    for (const args of [
      [], ['unknown'], ['list', '--before', 'yesterday'], ['list', '--after', 'abc'],
      ['list', '--limit', '0'], ['list', '--limit', '101'], ['list', '--limit', '1.5'],
      ['list', '--limit', '1', '--limit', '2'], ['list', '--apply'], ['list', '--archived=false'],
      ['list', '--archived', 'false'], ['list', '--summary', 'text'], ['list', '--id', a],
      ['list', '--json', '--json'], ['list', '--json=false'],
    ]) expect(() => parseManagement(args), JSON.stringify(args)).toThrow();
  });

  it('rejects invalid or ambiguous batches', () => {
    for (const args of [
      ['revoke'], ['revoke', '--ids', ''], ['revoke', '--ids', `${a},`],
      ['revoke', '--ids', `${a},${a.toUpperCase()}`], ['revoke', '--ids', 'abc'],
      ['erase', '--ids', `${a},${b}`, '--except', b], ['archive', '--ids', a, '--except', b],
      ['archive', '--ids', a, '--except', a], ['archive', '--ids', `${a},${b}`, '--except', `${b},${b}`],
      ['revoke', '--ids', a, '--ids', b], ['revoke', '--ids', a, '--apply=false'],
      ['revoke', '--ids', a, '--apply', 'false'], ['revoke', '--ids', a, '--reason', 'manual'],
      ['revoke', '--ids', Array(1001).fill(a).join(',')],
    ]) expect(() => parseManagement(args), JSON.stringify(args)).toThrow();
  });
});
