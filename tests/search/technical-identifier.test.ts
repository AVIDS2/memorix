import { describe, expect, it } from 'vitest';
import { containsIdentifier, singleIdentifier } from '../../src/search/technical-identifier.js';

describe('single technical identifiers', () => {
  it.each([
    ['看一下#812的说明', '#812', '#8120'],
    ['查看 #812', '#812', '#812suffix'],
    ['查看 #812', '#812', 'project#812'],
    ['src/run.ts 怎么用', 'src/run.ts', '../src/run.ts'],
    ['src/run.ts 怎么用', 'src/run.ts', '@scope/src/run.ts'],
    ['src/run.ts 怎么用', 'src/run.ts', '/src/run.ts'],
    ['config.json 放在哪', 'config.json', 'C:\\archive\\config.json'],
    ['config.json 放在哪', 'config.json', 'config.json.bak'],
    ['查看 #812', '#812', 'doc.md#812'],
    ['Archive/West 设置', 'Archive/West', 'Archive/West 已迁移至 archive/west'],
    ['查 v2.7.1 更新', 'v2.7.1', 'v2.7.11'],
    ['src/store/read.ts 的说明', 'src/store/read.ts', 'old/src/store/read.ts'],
    ['请查 Archive/West', 'Archive/West', 'archive/west'],
    ['同步 cache.maxRow', 'cache.maxRow', 'cache.maxRows'],
    ['错误 ERR_CACHE_01', 'ERR_CACHE_01', 'ERR_CACHE_10'],
    ['sync.cache-v2，导出', 'sync.cache-v2', 'sync.cache.v2'],
  ])('recognizes %s without matching a neighbor', (q, key, near) => {
    expect(singleIdentifier(q)).toBe(key);
    expect(containsIdentifier([`查询 ${key}。`], key)).toBe(true);
    expect(containsIdentifier([near], key)).toBe(false);
  });

  it('does not boost a case conflict split across title and body', () => {
    expect(containsIdentifier(['Archive/West', '已迁移至 archive/west'], 'Archive/West')).toBe(false);
    expect(containsIdentifier(['Archive/West', 'See unrelated.md'], 'Archive/West')).toBe(true);
  });

  it.each(['C:\\old\\config.json', '不用 package-lock.json，改看新配置', '不查 #812', 'ignore #812', 'without legacy.ini', 'use defaults instead of legacy.ini'])(
    'does not infer a positive lookup from %s',
    query => expect(singleIdentifier(query)).toBeUndefined(),
  );

  it.each(['3.14', 'plain text', 'near-miss', 'a/b 和 c/d', '不要 #123', 'not data/file', 'https://a.test/dev', 'a@b.net'])(
    'leaves ambiguous or ordinary input alone: %s',
    query => expect(singleIdentifier(query)).toBeUndefined(),
  );
});
