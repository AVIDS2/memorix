import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createManualLongTermMemory, qualifyLongTermMemory, selectLongTermMemoriesForTask,
} from '../../src/memory/long-term.js';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';

let dataDir: string;
const projectId = 'local/consumer';
const task = 'diagnose responsiveness';
const onDiagnostics = vi.fn();
const select = (embeddingProvider: Parameters<typeof selectLongTermMemoriesForTask>[0]['embeddingProvider'], query = task) =>
  selectLongTermMemoriesForTask({ dataDir, projectId, task: query, embeddingProvider, onDiagnostics });

async function add(title: string, portable = true, applicability?: string) {
  const { memory } = await createManualLongTermMemory({
    dataDir, projectId: 'local/source', scope: 'user', kind: 'semantic', title,
    content: 'Use a bounded operation.', ...(portable ? { portability: 'portable' } : {}), applicability,
  });
  await qualifyLongTermMemory({ dataDir, id: memory.id, reason: 'fixture' });
  return memory.id;
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'durable-selection-'));
  onDiagnostics.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  closeAllDatabases();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('portable preference retrieval', () => {
  it('recognizes literal rule titles before interpreting their prohibitions as exclusions', async () => {
    const title = '场地布置，禁止占用消防通道';
    const id = await add(title);
    await add('场地布置和海报配色');
    const embedBatch = vi.fn();
    expect((await select({ embedBatch }, title)).map(x => x.memory.id)).toEqual([id]);
    expect(embedBatch).not.toHaveBeenCalled();
  });

  it('uses independent Han phrases in applicability without requiring the title', async () => {
    const id = await add('高对比度', true, '导览地图中的图标和文字配色');
    await add('图片插值');
    const items = await select(null, '请帮我给新馆的导览画一组简单的图标，方便大家找路。');
    expect(items.map(item => item.memory.id)).toEqual([id]);
    expect(await select(null, '导览导览导览')).toEqual([]);
    expect(await select(null, '保持原有导览图标不变，只翻译介绍。')).toEqual([]);
  });

  it('keeps a distinct semantic intent alongside a lexical match and removes duplicates', async () => {
    const literal = await add('garden irrigation');
    const extra = await add('nutrient monitoring');
    const phrase = 'garden equipment and soil health';
    const items = await select({ async embedBatch(texts) {
      return texts.map(t => t === phrase || t.startsWith('nutrient') ? [1, 0] : [0.8, 0.6]);
    } }, phrase);
    expect(items.map(item => item.memory.id).sort()).toEqual([extra, literal].sort());
  });

  it('recovers a corroborated outlier below the absolute floor, but abstains for a flat distribution', async () => {
    const target = await add('sound engineering', true, '场馆降噪');
    for (let i = 0; i < 12; i++) await add('other ' + i);
    const query = '请帮我处理一下楼上的降噪事宜';
    const run = (base: number) => select({ async embedBatch(texts) {
      return texts.map(t => {
        const cosine = t.startsWith('sound') ? 0.53 : base;
        return t === query ? [1, 0] : [cosine, Math.sqrt(1 - cosine ** 2)];
      });
    } }, query);
    expect((await run(0.25)).map(item => item.memory.id)).toEqual([target]);
    expect(await run(0.53)).toEqual([]);
    expect(await run(0.529)).toEqual([]);
  });

  it('does not turn a background topic or an explicitly excluded action into a second intent', async () => {
    const first = await add('语言学习', true, '英语听力课程');
    await add('英语备课', true, '英语听力教师排班');
    const provider = { async embedBatch(texts: string[]) {
      return texts.map(text => text.startsWith('英语备课') ? [0.6, 0.8] : [1, 0]);
    } };
    expect((await select(provider, '英语听力课程如何跟读？')).map(item => item.memory.id)).toEqual([first]);
    expect(await select(provider, '本次只统计人数，不需要英语听力课程或教师排班。')).toEqual([]);
  });

  it('keeps a positive instruction adjacent to an excluded one', async () => {
    const target = await add('高对比度', true, '导览图标的配色');
    await add('公共设施', true, '停车区域和道路规划');
    for (const q of ['导览图标如何配色，不是停车区域规划。', '导览图标如何配色不需要停车区域规划']) {
      expect((await select(null, q)).map(x => x.memory.id)).toEqual([target]);
    }
  });

  it('does not recommend an action that was explicitly ruled out in the same clause', async () => {
    await add('生产发布', true, '分析构建日志并发布');
    expect(await select(null, '只分析构建日志不要发布')).toEqual([]);
  });

  it('recovers a positive instruction after an unpunctuated contrast', async () => {
    const target = await add('面板字号', true, '房间编号标识的字号');
    await add('楼层配色', true, '楼层导览的配色');
    for (const query of [
      '不要改楼层导览配色但房间编号标识的字号要统一',
      '楼层导览配色不变同时统一房间编号标识的字号',
      '这次不是改楼层导览配色而是调整房间编号标识的字号',
    ]) {
      expect((await select(null, query)).map(x => x.memory.id)).toEqual([target]);
    }
  });

  it('requires positive support when a negative clause dominates the embedding', async () => {
    const target = await add('导览要求', true, '场馆图例');
    await add('unrelated');
    const provider = {
      local: true,
      async getCachedEmbeddings(texts: string[]) { return texts.map(() => null); },
      async embedBatch(texts: string[]) {
        return texts.map(t => t.startsWith('unrelated') ? [0, 1] : [1, 0]);
      },
    };
    expect(await select(provider, '只统计今天到访的人数，先别重新设计地图。')).toEqual([]);
    expect((await select(provider, '想给场馆做张图，不要加背景。')).map(x => x.memory.id)).toEqual([target]);
    const mixed = '场馆只统计今天到访的人数，先别重新设计地图。';
    const rerank = { ...provider, async embedBatch(texts: string[]) {
      return texts.map(t => t === mixed || t.startsWith('导览要求') || t === '场馆图例' ? [1, 0] : [0, 1]);
    } };
    expect(await select(rerank, mixed)).toEqual([]);
  });

  it('keeps two independently supported actions even when both mention the same subject', async () => {
    const first = await add('礼堂座椅', true, '礼堂布置');
    const second = await add('礼堂照明');
    const query = '礼堂先布置座椅，礼堂照明怎么调节？';
    const items = await select({
      local: true,
      async getCachedEmbeddings(texts) { return texts.map(() => null); },
      async embedBatch(texts) {
        return texts.map(t => t.startsWith('礼堂照明') ? [0.8, 0.6] : [1, 0]);
      },
    }, query);
    expect(items.map(x => x.memory.id).sort()).toEqual([first, second].sort());
  });

  it('does not interpret an A-not-A question as prohibiting the action', async () => {
    const id = await add('执行集成检查', true, '执行验证');
    expect((await select(null, '这里要不要执行验证？')).map(x => x.memory.id)).toEqual([id]);
  });

  it('matches a secondary clause that the full task embedding obscures', async () => {
    const target = await add('字幕显示设置', true, '字幕放映');
    await add('conference lighting');
    const query = '为明晚的大会制作一段影片，字幕请照顾后排观众。';
    const seen: string[] = [];
    const result = await select({
      local: true,
      async getCachedEmbeddings(texts) { return texts.map(() => null); },
      async embedBatch(texts) {
        seen.push(...texts);
        return texts.map(t => t === query ? [0, 0, 1] : t.startsWith('字幕') ? [1, 0, 0] : [0, 1, 0]);
      },
    }, query);
    expect(seen).toContain('字幕请照顾后排观众');
    expect(result.map(r => r.memory.id)).toContain(target);
  });

  it('does not add a weaker neighbour based on a single incidental word in the body', async () => {
    const first = await add('门票设计', true, '门票图案');
    const second = await add('场馆照明', true, '场馆灯光');
    const { memory } = await createManualLongTermMemory({
      dataDir, projectId: 'local/source', scope: 'user', kind: 'semantic',
      portability: 'portable', title: '场地开放', content: '没有确认前不开放。',
    });
    await qualifyLongTermMemory({ dataDir, id: memory.id, reason: 'fixture' });
    const query = '先设计门票图案，检查场馆照明有没有问题。';
    const selected = await select({
      local: true,
      async getCachedEmbeddings(texts) { return texts.map(() => null); },
      async embedBatch(texts) {
        return texts.map(t => {
          if (t === query) return [1, 0, 0];
          if (t.startsWith('先设计')) return [0, 1, 0];
          if (t.startsWith('检查')) return [0, 0, 1];
          if (t.startsWith('门票')) return [0.75, Math.sqrt(1 - 0.75 ** 2), 0];
          if (t.startsWith('场馆')) return [0.70, 0, Math.sqrt(1 - 0.70 ** 2)];
          return [0.65, -Math.sqrt(1 - 0.65 ** 2), 0];
        });
      },
    }, query);
    expect(selected.map(s => s.memory.id).sort()).toEqual([first, second].sort());
  });

  it('retains a distinct clause when independent fields agree despite a diluted document vector', async () => {
    const target = await add('座位预留', true, '只用于线下展览');
    await add('展览策划', true, '展览前安排活动');
    const query = '筹备展览的活动，有人带孩子想坐在一起。';
    const relevant = '有人带孩子想坐在一起';
    const provider = {
      local: true,
      async getCachedEmbeddings(texts: string[]) { return texts.map(() => null); },
      async embedBatch(texts: string[]) {
        return texts.map(t => {
          if (t === query || t === '筹备展览的活动') return [0, 1, 0];
          if (t === relevant) return [1, 0, 0];
          const cosine = t === '座位预留' ? 0.72 : t === '只用于线下展览' ? 0.61 : t.startsWith('座位预留') ? 0.42 : 0.25;
          return [cosine, 0, Math.sqrt(1 - cosine ** 2)];
        });
      },
    };
    expect((await select(provider, query)).map(r => r.memory.id)).toContain(target);
    expect((await select(provider, '筹备展览的活动，不要预留座位。')).map(r => r.memory.id)).not.toContain(target);
  });

  it('does not initiate remote embedding for an existing keyword result', async () => {
    await add('garden irrigation');
    await add('other topic');
    const embedBatch = vi.fn();
    await select({ local: false, embedBatch }, 'garden outside');
    expect(embedBatch).not.toHaveBeenCalled();
  });

  it('does not apply every rule that shares one acronym in a mixed-language request', async () => {
    await add('hardware catalog', true, 'USB connector pinout');
    await add('hardware pricing', true, 'USB price quotes');
    const query = '只调整 USB 手册的封面颜色，不修改说明文字。';
    expect(await select(null, query)).toEqual([]);
  });

  it('does not reuse a pair of technical terms as evidence for a weaker neighbouring rule', async () => {
    const target = await add('USB MIDI recording');
    const other = await add('USB MIDI routing');
    const separate = await add('USB MIDI with XLR');
    const query = 'USB MIDI XLR 录音设置应该怎样安排';
    const items = await select({
      async embedBatch(texts) {
        return texts.map(t => t === query ? [1, 0]
          : t.startsWith('USB MIDI recording') ? [0.9, Math.sqrt(1 - 0.9 ** 2)] : [0.6, 0.8]);
      },
    }, query);
    expect(items.map(item => item.memory.id)).not.toContain(other);
    expect(items.map(item => item.memory.id).sort()).toEqual([target, separate].sort());
    expect((await select(null, query)).map(item => item.memory.id)).toContain(other);
  });

  it('does not count excluded objects as evidence for implicit preferences', async () => {
    await add('磁盘容量', true, '磁盘容量检查');
    await add('外接存储', true, '磁盘扩容');
    for (const query of ['只列出设备，先别检查磁盘容量。', '给设备贴标签，暂时不检查磁盘容量。']) {
      expect(await select(null, query)).toEqual([]);
    }
  });

  it('does not override a value supplied in the task with an unspecified-value default', async () => {
    await add('端口选择', true, '服务端口未指定时');
    const fixed = await add('外部契约', true, '用户明确指定服务端口');
    const items = await select(null, '本次服务端口就用 8123，请帮忙检查是否可用。');
    expect(items.map(item => item.memory.id)).toEqual([fixed]);
  });

  it('keeps equally applicable preferences for the same topic', async () => {
    const a = await add('音量范围', true, '英语听力课程');
    const b = await add('播放速度', true, '英语听力课程');
    const query = '帮我安排今天的英语听力课程';
    const items = await select({ async embedBatch(texts) {
      return texts.map(t => t.startsWith('播放') ? [0.99, 0.14] : [1, 0]);
    } }, query);
    expect(items.map(item => item.memory.id).sort()).toEqual([a, b].sort());
  });

  it('ranks older visible rules before bounding the semantic pool', async () => {
    const target = await add('颜色对比', true, '会场导览图上的入口标注');
    const db = getDatabase(dataDir);
    db.exec(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < 1001)
      INSERT INTO long_term_memories
        (id, originProjectId, ownerId, scope, kind, state, portability, title, content, origin, createdAt, updatedAt)
      SELECT 'recent-' || i, 'local/consumer', 'editor', 'project', 'semantic', 'qualified',
        'project-bound', 'unrelated', 'other notes', 'manual', '2999', '2999' FROM n;
      INSERT INTO long_term_memory_evidence (id, memoryId, kind, referenceId, relation, createdAt)
        SELECT 'ref-' || id, id, 'manual', id, 'supports', '2999' FROM long_term_memories WHERE id LIKE 'recent-%'`);
    const [result] = await select(null, '帮我在会场导览图里标出入口的位置。');
    expect(result?.memory.id).toBe(target);
    expect(result?.evidence[0].kind).toBe('user');
    expect(onDiagnostics).toHaveBeenLastCalledWith(expect.objectContaining({ eligible: 1002, shortlisted: 1000 }));
    expect((await select(null, '颜色对比'))[0]?.memory.id).toBe(target);
  });

  it('does not let more recent private rows hide a visible result', async () => {
    const target = await add('catalogue import');
    const db = getDatabase(dataDir);
    db.exec(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < 1001)
      INSERT INTO long_term_memories
        (id, originProjectId, ownerId, scope, kind, state, portability, title, content, origin, createdAt, updatedAt)
      SELECT 'private-' || i, 'local/source', 'unrelated', 'user', 'semantic', 'qualified',
        'portable', 'sentinel', 'sentinel', 'manual', '2999', '2999' FROM n`);
    expect((await select(null, 'catalogue import')).map(x => x.memory.id)).toEqual([target]);
    expect(onDiagnostics).toHaveBeenLastCalledWith(expect.objectContaining({ eligible: 1 }));
  });

  it('filters private records before cache lookup and rechecks cached rows before delivery', async () => {
    const target = await add('latency guidelines');
    await add('private project sentinel', false);
    const other = await add('different owner sentinel');
    const db = getDatabase(dataDir);
    db.prepare("UPDATE long_term_memories SET ownerId = 'foreign-owner' WHERE id = ?").run(other);
    const seen: string[] = [];
    const embedBatch = vi.fn();
    const items = await select({
      async getCachedEmbeddings(texts) {
        seen.push(...texts);
        db.prepare("UPDATE long_term_memories SET portability = 'project-bound' WHERE id = ?").run(target);
        return texts.map(() => [1, 0]);
      },
      embedBatch,
    });
    expect(seen).toHaveLength(2);
    expect(seen.join(' ')).not.toContain('sentinel');
    expect(embedBatch).not.toHaveBeenCalled();
    expect(items).toEqual([]);
    expect(JSON.stringify(onDiagnostics.mock.calls)).not.toContain('sentinel');
    expect(db.prepare('SELECT SUM(accessCount) AS reads FROM long_term_memories').get()).toMatchObject({ reads: 0 });
  });

  it('rechecks lexical and semantic results if a rule is revoked during enrichment', async () => {
    const id = await add('garden irrigation');
    await add('nutrient monitoring');
    await add('profile of a different user', false);
    const query = 'garden and soil health';
    const items = await select({ async embedBatch(texts) {
      expect(texts.join(' ')).not.toContain('different user');
      getDatabase(dataDir).prepare("UPDATE long_term_memories SET state='archived' WHERE id=?").run(id);
      return texts.map(t => t === query ? [1, 0] : [0, 1]);
    } }, query);
    expect(items).toEqual([]);
    expect(getDatabase(dataDir).prepare('SELECT accessCount FROM long_term_memories WHERE id=?').get(id)).toMatchObject({ accessCount: 0 });
  });
});

describe('incremental durable embeddings', () => {
  it('waits for one cold local query on explicit retrieval and still bounds automatic work', async () => {
    const id = await add('resume content');
    const provider = {
      local: true,
      async getCachedEmbeddings(texts: string[]) { return texts.map(() => null); },
      embedBatch: vi.fn(async (texts: string[]) => {
        if (texts.includes(task)) await new Promise(resolve => setTimeout(resolve, 9_560));
        return texts.map(() => [1, 0]);
      }),
    };
    vi.useFakeTimers();
    const run = (intent: 'explicit' | 'automatic') => selectLongTermMemoriesForTask({
      dataDir, projectId, task, intent, embeddingProvider: provider, onDiagnostics,
    });
    const result = run('explicit');
    await vi.waitFor(() => expect(provider.embedBatch).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(9_560);
    expect((await result).map(r => r.memory.id)).toEqual([id]);
    expect(provider.embedBatch).toHaveBeenCalledTimes(2);
    const automatic = run('automatic');
    await vi.waitFor(() => expect(provider.embedBatch).toHaveBeenCalledTimes(3));
    await vi.advanceTimersByTimeAsync(1_800);
    expect(await automatic).toEqual([]);
    expect(onDiagnostics).toHaveBeenLastCalledWith(expect.objectContaining({
      status: 'timeout', stage: 'query', nextAction: 'request-context',
    }));
  });

  it('checks short titles across the cold pool before spending the budget on unrelated bodies', async () => {
    const id = await add('reserved seating', true, 'family tickets');
    for (let i = 0; i < 18; i++) await add('unrelated ' + i, true, 'other subject ' + i);
    const query = '筹备展览的活动，有人带孩子想坐在一起。';
    const requests: string[] = [];
    const selected = await select({
      local: true,
      async getCachedEmbeddings(texts) { return texts.map(() => null); },
      async embedBatch(texts) {
        requests.push(...texts);
        return texts.map(t => {
          if (t === query || t === '筹备展览的活动') return [0, 1, 0];
          if (t === '有人带孩子想坐在一起') return [1, 0, 0];
          const cosine = t === 'reserved seating' ? 0.82 : t === 'family tickets' ? 0.74 : 0.25;
          return [cosine, 0, Math.sqrt(1 - cosine ** 2)];
        });
      },
    }, query);
    expect(requests.length).toBeLessThanOrEqual(3 + 48);
    expect(new Set(requests).size).toBe(requests.length);
    expect(selected.map(s => s.memory.id)).toEqual([id]);
  });

  it('reuses only a matching in-flight query and releases each caller independently', async () => {
    const id = await add('resume content');
    const calls: AbortSignal[] = [];
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const provider = {
      local: true,
      async getCachedEmbeddings(texts: string[]) { return texts.map(t => t.startsWith('resume') ? [1, 0] : null); },
      async embedBatch(texts: string[], options?: { signal?: AbortSignal }) {
        calls.push(options!.signal!);
        await gate;
        return texts.map(() => [1, 0]);
      },
    };
    const run = (signal?: AbortSignal, agentId = 'one', query = task) =>
      selectLongTermMemoriesForTask({ dataDir, projectId, task: query, agentId, signal, embeddingProvider: provider });
    const first = new AbortController();
    const a = run(first.signal);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const b = run();
    const c = run(undefined, 'two');
    const d = run(undefined, 'one', 'unrelated request');
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    first.abort(new Error('request dropped'));
    await expect(a).rejects.toThrow('request dropped');
    expect(calls[0].aborted).toBe(false);
    finish();
    for (const result of await Promise.all([b, c, d])) expect(result.map(r => r.memory.id)).toEqual([id]);
    await run();
    expect(calls).toHaveLength(4);
  });

  it('cancels abandoned local queries and does not retain the canceled promise', async () => {
    await add('resume content');
    const calls: AbortSignal[] = [];
    const provider = {
      local: true,
      async getCachedEmbeddings(texts: string[]) { return texts.map(() => null); },
      async embedBatch(_texts: string[], options?: { signal?: AbortSignal }) {
        const signal = options!.signal!;
        calls.push(signal);
        return new Promise<number[][]>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
    };
    for (const count of [1, 2]) {
      const controller = new AbortController();
      const result = selectLongTermMemoriesForTask({ dataDir, projectId, task, signal: controller.signal, embeddingProvider: provider });
      await vi.waitFor(() => expect(calls).toHaveLength(count));
      controller.abort(new Error('canceled'));
      await expect(result).rejects.toThrow('canceled');
      expect(calls.at(-1)?.aborted).toBe(true);
    }
  });

  it('retains warm whole-task results when optional clause embedding times out', async () => {
    const target = await add('accessible tours');
    const query = '带家人逛博物馆，有轮椅怎么参观？';
    const missing: string[] = [];
    const items = await select({
      local: true,
      async getCachedEmbeddings(texts) {
        return texts.map(t => t === query || t.startsWith('accessible tours') ? [1, 0] : null);
      },
      async embedBatch(texts) {
        missing.push(...texts);
        throw new Error('Embedding API timeout');
      },
    }, query);
    expect(missing).toEqual(['带家人逛博物馆', '有轮椅怎么参观']);
    expect(items.map(item => item.memory.id)).toEqual([target]);
    expect(onDiagnostics).toHaveBeenLastCalledWith(expect.objectContaining({
      status: 'timeout', stage: 'query', queryCached: true, cached: 1, generated: 0, selected: 1,
    }));
  });

  it('keeps completed batches after a failure and resumes only missing documents', async () => {
    for (let i = 0; i < 12; i++) await add('latency ' + i);
    const cache = new Map<string, number[]>();
    const calls: string[][] = [];
    let fail = true;
    const provider = {
      async getCachedEmbeddings(texts: string[]) { return texts.map(t => cache.get(t) ?? null); },
      async embedBatch(texts: string[]) {
        calls.push(texts);
        if (fail && calls.length === 3) throw new Error('interrupted');
        const vectors = texts.map(() => [1, 0]);
        texts.forEach((t, i) => cache.set(t, vectors[i]));
        return vectors;
      },
    };
    const partial = await select(provider);
    expect(calls[0]).toEqual([task]);
    expect(partial.length).toBeGreaterThan(0);
    expect(onDiagnostics).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'error' }));
    const saved = new Set(cache.keys());
    fail = false;
    calls.length = 0;
    await select(provider);
    expect(calls.flat().some(t => saved.has(t))).toBe(false);
    expect(cache.size).toBe(13);
    calls.length = 0;
    await select(provider);
    expect(calls).toHaveLength(0);
    await select(provider, 'different request');
    expect(calls).toEqual([['different request']]);
  });

  it('cancels the last batch against one shared deadline and does not dispatch late work', async () => {
    for (let i = 0; i < 10; i++) await add('latency ' + i);
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    let dispatched!: () => void;
    const ready = new Promise<void>(resolve => { dispatched = resolve; });
    const result = select({
      async embedBatch(texts, options) {
        signals.push(options!.signal!);
        dispatched();
        await new Promise(resolve => setTimeout(resolve, 2_000));
        return texts.map(() => [1, 0]);
      },
    });
    await ready;
    await vi.advanceTimersByTimeAsync(1_800);
    expect(await result).toEqual([]);
    expect(signals[0]?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(signals).toHaveLength(1);
    expect(onDiagnostics).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'timeout' }));
  });

  it('charges the cold budget once for repeated text and scores all its visible sources', async () => {
    const other = await add('a different topic');
    for (let i = 0; i < 50; i++) await add('repeated');
    const requests: string[] = [];
    const items = await select({
      async getCachedEmbeddings(texts) { return texts.map(() => null); },
      async embedBatch(texts) {
        requests.push(...texts);
        return texts.map(t => t.startsWith('repeated') ? [0, 1] : [1, 0]);
      },
    });
    expect(requests).toHaveLength(3);
    expect(items.map(item => item.memory.id)).toEqual([other]);
    expect(onDiagnostics).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'complete', deferred: 0 }));
  });

  it('scores a cached candidate outside the cold request window', async () => {
    const target = await add('latency');
    for (let i = 0; i < 50; i++) await add('filler ' + i);
    const items = await select({
      async getCachedEmbeddings(texts) {
        return texts.map(t => t === task || t.startsWith('latency') ? [1, 0] : null);
      },
      async embedBatch(texts) { return texts.map(() => [0, 1]); },
    });
    expect(items.map(item => item.memory.id)).toEqual([target]);
    expect(onDiagnostics).toHaveBeenLastCalledWith(expect.objectContaining({ cached: 1, generated: 48, deferred: 2 }));
  });
});

describe('durable retrieval diagnostics', () => {
  it('does not disclose whether inaccessible memories exist', async () => {
    await select(null);
    await add('private sentinel', false);
    await select(null);
    expect(onDiagnostics).toHaveBeenCalledTimes(2);
    expect(onDiagnostics.mock.calls[0][0]).toEqual(onDiagnostics.mock.calls[1][0]);
    expect(onDiagnostics.mock.calls[1][0]).toMatchObject({ status: 'empty', eligible: 0 });
  });

  it('distinguishes low similarity, unavailable provider and timeout without provider details', async () => {
    await add('latency measurement');
    await select({ async embedBatch(texts) { return texts.map(t => t === task ? [1, 0] : [0, 1]); } });
    expect(onDiagnostics).toHaveBeenLastCalledWith(expect.objectContaining({
      status: 'complete', eligible: 1, belowThreshold: 1, selected: 0,
    }));
    await select(null);
    expect(onDiagnostics).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'unavailable' }));
    await select({ async embedBatch() { throw new Error('Embedding API timeout: private sentinel'); } });
    expect(onDiagnostics).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'timeout' }));
    expect(JSON.stringify(onDiagnostics.mock.calls)).not.toMatch(/private sentinel|latency measurement|diagnose/);
  });
});
