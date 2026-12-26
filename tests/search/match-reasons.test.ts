import { describe, expect, it } from 'vitest';
import { labelMatchReasons, promoteComplementaryNeighbors, promoteOverlappingNeighbors, queryOverlapTokens } from '../../src/search/match-reasons.js';

describe('labelMatchReasons', () => {
  it('marks a vector hit that shares no field tokens as vector, not fuzzy', () => {
    expect(labelMatchReasons([], 'vector')).toEqual(['vector']);
  });

  it('keeps a lexical miss as fuzzy when the mode is hybrid', () => {
    expect(labelMatchReasons([], 'hybrid')).toEqual(['fuzzy']);
  });

  it('appends vector beside real field hits', () => {
    expect(labelMatchReasons(['title', 'narrative'], 'vector')).toEqual(['title', 'narrative', 'vector']);
  });

  it('treats vector-only fallback as vector ranking', () => {
    expect(labelMatchReasons([], 'vector-only (hybrid empty fallback)')).toEqual(['vector']);
  });
});

describe('promoteOverlappingNeighbors', () => {
  it('allows one vector rescue without letting isolated Chinese fragments take over the window', () => {
    const query = '上次那个文件为什么看不清楚了';
    const entries = ['A', 'B', 'C', 'D', 'E', 'F', 'G', '上次会议', '那个例子'].map(title => ({ title }));
    const ranked = promoteOverlappingNeighbors(entries, 5, queryOverlapTokens(query), { query });
    expect(ranked.slice(0, 5).map(entry => entry.title)).toEqual(['A', '上次会议', 'C', 'D', 'E']);
  });

  it('preserves vector order on ties even if only the outside hit matches a standalone term', () => {
    const query = 'Git 上次那个文件为什么看不清楚了';
    const entries = [{ title: 'A' }, { title: '文件编码' }, { title: 'Git config' }];
    expect(promoteOverlappingNeighbors(entries, 2, queryOverlapTokens(query), { query })).toEqual(entries);
  });

  it('skips a weak supplement but keeps looking for an explicit technical term', () => {
    const query = 'Git测试结果怎么看 PowerShell';
    const entries = ['A', 'B', '测试账号', 'PowerShell'].map(title => ({ title }));
    const ranked = promoteOverlappingNeighbors(entries, 2, queryOverlapTokens(query), { query, isSupplement: () => true });
    expect(ranked[1]).toBe(entries[3]);
  });

  it.each([
    ['上次那个文件为什么看不清楚了', '文件为什么乱码'],
    ['文件 上次那个文件为什么看不清楚了', '文件备份'],
    ['Git 上次那个文件为什么看不清楚了', 'GIT config'],
    ['上次的密钥怎么处理了', '凭据轮换'],
  ])('still promotes supported matches for %s', (query, title) => {
    const entries = [{ title: 'A' }, { title: 'B' }, { title }];
    expect(promoteOverlappingNeighbors(entries, 2, queryOverlapTokens(query), { query, isSupplement: () => true })[1]).toBe(entries[2]);
  });

  it('swaps a zero-overlap card inside the window with an overlapping neighbor outside it', () => {
    const entries = [
      { title: 'clash yaml 双端' },
      { title: 'Ollama pull insecure' },
      { title: 'CMFA 导入 yaml' },
    ];
    const promoted = promoteOverlappingNeighbors(entries, 2, ['clash', 'yaml', '导入']);
    expect(promoted.map((entry) => entry.title)[1]).toBe('CMFA 导入 yaml');
  });

  it('keeps the first hit and replaces a weaker later hit with a stronger neighbor', () => {
    const entries = [
      { title: '语义第一名没有这些词' },
      { title: 'clash' },
      { title: 'clash yaml dialer proxy CMFA 导入' },
    ];
    const promoted = promoteOverlappingNeighbors(entries, 2, ['clash', 'yaml', 'dialer', 'proxy', 'cmfa', '导入']);
    expect(promoted[0].title).toBe('语义第一名没有这些词');
    expect(promoted[1].title).toBe('clash yaml dialer proxy CMFA 导入');
  });

  it('keeps a zero-overlap first hit when nothing outside the window shares a query token', () => {
    const entries = [
      { title: '语义改写没有共同词' },
      { title: '另一个零重叠' },
    ];
    expect(promoteOverlappingNeighbors(entries, 1, ['完全不同的词'])).toEqual(entries);
  });
});

describe('promoteComplementaryNeighbors', () => {
  it('requires a credible second operand within a small candidate pool', () => {
    const query = 'Compare payment rollout and session expiry';
    const entries = ['payment rollout', 'payment rollout FAQ', 'session review'].map(title => ({ title }));
    expect(promoteComplementaryNeighbors(entries, 2, query)).toEqual(entries);
    const more = [...entries, { title: 'session expiry' }];
    expect(promoteComplementaryNeighbors(more, 2, query)[1]).toBe(more[3]);
    expect(promoteComplementaryNeighbors(more, 2, 'payment rollout session expiry')).toEqual(more);
  });

  it('moves a distinct Chinese evidence title ahead of a near-duplicate when it adds more uncovered query terms', () => {
    const tokens = queryOverlapTokens('比较前端缓存清理方案与后端令牌刷新方案');
    const entries = [
      { title: '前端缓存清理方案' },
      { title: '前端缓存清理方案细节后端方案' },
      { title: '后端令牌刷新方案' },
    ];

    expect(promoteOverlappingNeighbors(entries, 2, tokens).map((entry) => entry.title)).toEqual([
      '前端缓存清理方案', '前端缓存清理方案细节后端方案', '后端令牌刷新方案',
    ]);
    expect(promoteComplementaryNeighbors(entries, 2, '比较前端缓存清理方案与后端令牌刷新方案').map((entry) => entry.title)).toEqual([
      '前端缓存清理方案', '后端令牌刷新方案', '前端缓存清理方案细节后端方案',
    ]);
  });

  it('keeps the original order when the first title already covers the query or the budget is one', () => {
    const entries = [
      { title: '缓存清理策略' },
      { title: '缓存清理策略细节' },
      { title: '清理策略细节' },
    ];
    expect(promoteComplementaryNeighbors(entries, 2, '缓存清理策略')).toEqual(entries);
    expect(promoteComplementaryNeighbors(entries, 1, '比较缓存清理策略与令牌刷新')).toEqual(entries);
  });
});

describe('queryOverlapTokens', () => {
  it('bridges 密钥泄露复盘 to the words on the secrets-scan card', () => {
    const tokens = queryOverlapTokens('提交代码前没有拦住密钥泄露怎么复盘');
    expect(tokens).toContain('凭据');
    expect(tokens).toContain('收尾');
    expect(tokens).toContain('credential');
  });
});
