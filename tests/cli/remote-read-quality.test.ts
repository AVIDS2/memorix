import { describe, expect, it, vi } from 'vitest';
import { searchRemote } from '../../src/cli/remote-read-quality.js';

function row(id: number, title: string, narrative = '') {
  return { id, title, narrative, revision: 1 };
}

describe('remote read quality', () => {
  it('keeps server order in one fast request', async () => {
    const rows = [row(2, '正文匹配'), row(1, '完整短语')];
    const read = vi.fn(async () => rows);
    const result = await searchRemote('完整短语', 'fast', 2, read);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith('完整短语', 2);
    expect(result.entries).toEqual(rows);
    expect(result.retrieval.quality).toBe('fast');
  });

  it('ranks full title matches first in balanced mode', async () => {
    const title = row(2, '修复远程读取');
    const body = row(1, '其他标题', '修复远程读取');
    const read = vi.fn(async (_query: string, _limit: number) => [body, title]);
    const result = await searchRemote('远程读取', 'balanced', 2, read);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[0]).toBe('远程读取');
    expect(result.entries).toEqual([title, body]);
    expect(result.retrieval.quality).toBe('balanced');
  });

  it('bounds the candidate window and truncates the final page', async () => {
    const read = vi.fn(async (_query: string, _limit: number) =>
      Array.from({ length: 50 }, (_, i) => row(i + 1, `query ${i}`)),
    );
    const result = await searchRemote('query', 'balanced', 3, read);
    const requested = read.mock.calls[0][1];
    expect(requested).toBeGreaterThan(3);
    expect(requested).toBeLessThanOrEqual(50);
    expect(result.entries).toHaveLength(3);
  });

  it('merges unique word hits after full phrase hits', async () => {
    const phrase = row(1, 'alpha beta');
    const token = row(2, 'alpha');
    const read = vi.fn(async (query: string) =>
      query === 'alpha beta' ? [phrase] : [token, phrase],
    );
    const result = await searchRemote('alpha beta', 'thorough', 2, read);
    expect(result.entries.map((entry) => entry.id)).toEqual([1, 2]);
    expect(result.retrieval.quality).toBe('thorough');
    expect(read.mock.calls.map(([query]) => query)).toEqual(['alpha beta', 'alpha', 'beta']);
  });

  it('issues at most three distinct word searches', async () => {
    const read = vi.fn(async (_query: string) => []);
    await searchRemote('a alpha alpha beta gamma delta', 'thorough', 5, read);
    const queries = read.mock.calls.map(([query]) => query);
    expect(queries[0]).toBe('a alpha alpha beta gamma delta');
    expect(queries.slice(1)).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('does not return partial results when a follow-up fails', async () => {
    const read = vi.fn(async (query: string) => {
      if (query === 'beta') throw new Error('remote unavailable');
      return [row(1, query)];
    });
    await expect(searchRemote('alpha beta', 'thorough', 5, read)).rejects.toThrow('remote unavailable');
  });
});
