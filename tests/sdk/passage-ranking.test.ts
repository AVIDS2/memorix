import { describe, expect, it } from 'vitest';
import { rerankMemoryPassages, type MemoryPassage } from '../../src/sdk.js';

const row = (id: number, text: string, role: 'assistant' | 'user' = 'user'): MemoryPassage =>
  ({ id, turns: [{ text, role }] });

describe('small authorized passage ranking', () => {
  it('keeps the host order on ties, without changing inputs', () => {
    const rows = Object.freeze([row(9, 'tea'), row(2, 'coffee'), row(7, 'soup')]);
    expect(rerankMemoryPassages('station', rows)).toEqual(rows);
    expect(rerankMemoryPassages('station', [])).toEqual([]);
  });
  it.each(['my Ottawa train station', '北京火车站'])('can promote concentrated evidence in %s', question => {
    const rows = [row(1, question + ' filler'.repeat(10)), row(2, 'irrelevant'), row(3, question), row(4, 'nothing')];
    expect(rerankMemoryPassages(question, rows).slice(0, 2).map(p => p.id)).toEqual([1, 3]);
    expect(rows.map(p => p.id)).toEqual([1, 2, 3, 4]);
  });
  it('rejects duplicate ids, invalid roles and overlarge inputs', () => {
    expect(() => rerankMemoryPassages('ask', [row(1, 'a'), row(1, 'b')])).toThrow();
    expect(() => rerankMemoryPassages('ask', [row(1, 'a', 'tool' as 'user')])).toThrow();
    expect(() => rerankMemoryPassages('ask', [row(1, 'a'.repeat(2_000_001))])).toThrow();
    expect(() => rerankMemoryPassages('ask', Array.from({ length: 21 }, (_, i) => row(i, 'a')))).toThrow();
  });
});
