import { describe, expect, it } from 'vitest';
import { hanEvidence } from '../../src/memory/long-term-match.js';
import type { LongTermMemory } from '../../src/memory/long-term-types.js';

// Reference scan preserves the skip after a hit and the insertion order of both sets.
function reference(task: string, memory: LongTermMemory) {
  const hits = new Set<string>();
  const focusHits = new Set<string>();
  const stop = ['这个', '那个', '我们', '项目', '仓库', '需要', '可以', '一下', '帮我', '之前', '一个', '今天'];
  const scope = [memory.applicability, ...memory.tags].join(' ').normalize('NFKC');
  const focus = memory.title.normalize('NFKC') + ' ' + scope;
  const detail = [memory.content, ...memory.facts].join(' ').normalize('NFKC');
  let applicable = false;
  for (const match of task.slice(0, 1024).matchAll(/\p{Script=Han}{2,}/gu)) {
    const chars = Array.from(match[0]);
    let pos = 0;
    while (pos + 1 < chars.length) {
      const pair = chars[pos] + chars[pos + 1];
      pos++;
      if (stop.includes(pair) || pair.includes('的') || pair.includes('了') || hits.has(pair)) continue;
      if (focus.includes(pair)) {
        focusHits.add(pair);
        applicable ||= scope.includes(pair);
      } else if (!detail.includes(pair)) continue;
      hits.add(pair);
      pos++;
    }
  }
  return {
    priority: focusHits.size * 2 + hits.size,
    supported: focusHits.size > 0 && (hits.size >= 3 || (focusHits.size >= 2 && applicable)),
    corroborated: focusHits.size > 0,
    hits: [...hits],
    focusHits: [...focusHits],
  };
}

function memory(title: string, content: string, applicability: string, tags: string[], facts: string[]): LongTermMemory {
  return { title, content, applicability, tags, facts } as LongTermMemory;
}

describe('long-term Han evidence parity', () => {
  it('preserves pair order, focus, thresholds and priority', () => {
    const samples = [
      '', 'plain English API', '这个项目需要我们帮我一下', '周报归档周报归档目录',
      '发布日志，发布日志；归档目录', '𠀀𠀁归档𠮷野家', 'ＡＰＩ参数格式神社',
      '甲乙丙丁戊甲乙丙丁', 'x'.repeat(1022) + '周报归档',
      'x'.repeat(1023) + '𠀀𠀁周报', '周报。归档，目录',
    ];
    const fields = [
      memory('周报归档目录', '发布日志保留目录', '未指定目录', ['周报'], ['归档规则']),
      memory('这个项目需要我们', '甲乙丙丁戊', '今天可以', ['发布日志'], ['归档目录']),
      memory('𠀀𠀁𠮷野家', '神社与参数格式', '周报归档', ['ＡＰＩ'], ['甲乙丙丁']),
      memory('English API', 'Only English', '', [], []),
    ];
    let seed = 19371;
    const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    const parts = ['周报归档', '归档目录', '项目需要', '甲乙丙丁', '𠀀𠀁', '神社', 'ＡＰＩ', '的了', '，', 'English'];
    for (let i = 0; i < 120; i++) {
      let task = '';
      for (let j = 0; j < 12; j++) task += parts[next() % parts.length];
      samples.push(task);
    }
    for (const task of samples) {
      const match = hanEvidence(task);
      for (const item of fields) {
        const actual = match(item);
        expect({ ...actual, hits: [...actual.hits], focusHits: [...actual.focusHits] })
          .toEqual(reference(task, item));
      }
    }
  });

  it('preserves English case folding on multilingual fields', () => {
    for (const value of ['API/JSON', '周报 ABC', 'ＦＯＯ Bar', 'İstanbul', 'ΣΟΣ', 'Straße', '𐐀']) {
      expect(value.toLocaleLowerCase('en-US')).toBe(value.toLowerCase());
    }
  });
});
