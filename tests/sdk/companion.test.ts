import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryClient, createWorkspaceMemoryAnchor, conversationExcerpt, rankConversation, type MemoryClient } from '../../src/sdk.js';
import { countTextTokens } from '../../src/compact/token-budget.js';

describe('bounded conversation evidence', () => {
  it('protects a strong semantic match and lets lexical evidence break near ties', async () => {
    const texts = ['travel travel travel', 'a train to Madrid'];
    const hits = await rankConversation('travel', texts, async () => [[1, 0], [0, 1], [1, 0]]);
    expect(hits[0].index).toBe(1);
    expect((await rankConversation('travel', texts, async () => [[1, 0], [1, .1], [1, 0]]))[0].index).toBe(0);
    expect(await rankConversation('ocean', texts)).toEqual([]);
    expect((await rankConversation('饮料', ['饮料选茶', 'train']))[0].index).toBe(0);
    expect(await rankConversation('红茶', ['我的临时目录是 F:/Lab', '红色背包'])).toEqual([]);
  });

  it('rejects broken embedding batches and enforces the input bound before the callback', async () => {
    for (const batch of [[[1]], [[1], [0]], [[1], [NaN]], [[1], [1, 2]]]) {
      await expect(rankConversation('a', ['b'], async () => batch)).rejects.toThrow();
    }
    const embed = vi.fn();
    await expect(rankConversation('a', Array(513).fill('doc'), embed)).rejects.toThrow();
    expect(embed).not.toHaveBeenCalled();
  });

  it('keeps dates, corrections and negations intact under a hard budget', () => {
    const correction = 'user: Correction, the train is not on May 3. It is May 4.';
    const text = 'assistant: ' + 'noise '.repeat(300) + '\n' + correction;
    const snippet = conversationExcerpt('train', text, 40);
    expect(snippet).toBe(correction);
    expect(countTextTokens(snippet)).toBeLessThanOrEqual(40);
    expect(conversationExcerpt('train', text, 1)).toBe('');
    expect(conversationExcerpt('列车', '五月四号出发', 100)).toBe('五月四号出发');
  });
});

describe('single-owner companion v1', () => {
  let root: string;
  let client: MemoryClient;
  const open = (workspaceId: string) => createMemoryClient({
    anchor: createWorkspaceMemoryAnchor({ workspaceId, rootPath: root }),
    dataDir: root, silent: true,
  });
  beforeEach(async () => {
    vi.stubEnv('MEMORIX_EMBEDDING', 'off');
    root = mkdtempSync(join(tmpdir(), 'memorix-companion-'));
    client = await open('personal-a');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await client.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  it('keeps old and new notes searchable across pages and rechecks withdrawal before the next batch', async () => {
    const m = client.companion();
    for (let i = 0; i < 515; i++) {
      const note = await m.observe({ role: 'user', text: 'Remember locker key number tag' + i, topic: 'locker.' + i });
      expect(note).toBeDefined();
    }
    await client.close();
    client = await open('personal-a');
    const notes = client.companion();
    expect(await notes.list()).toHaveLength(515);
    expect((await notes.export()).records).toHaveLength(515);
    expect((await notes.recall('tag0'))[0]?.text).toContain('tag0');
    const last = (await notes.recall('tag514'))[0];
    expect(last.text).toContain('tag514');
    const batches: number[] = [];
    const semantic = client.companion({ embed: async texts => {
      batches.push(texts.length - 1);
      return texts.map((text, i) => !i || text.endsWith('tag514') ? [1, 0] : [0, 1]);
    } });
    expect((await semantic.recall('lookup'))[0]?.id).toBe(last.id);
    expect(batches).toEqual([512, 3]);
    const callback = vi.fn(async (texts: string[]) => {
      await notes.forget(last.id);
      return texts.map(() => [1, 0]);
    });
    expect(await client.companion({ embed: callback }).recall('lookup')).toEqual([]);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(await notes.recall('tag514')).toEqual([]);
  }, 60_000);

  it('separates recurring time from venue, and a routine from an intention', async () => {
    const m = client.companion({ everyday: true });
    const say = (text: string) => m.onTurn({ role: 'user', text });
    await say('I host my weekly design review at 4:30 pm.');
    await say('I host my weekly design review at West Hall.');
    await say('I want to host a games night every week.');
    await say('我每逢读书日都会带上交换书目。');
    expect(await m.list()).toHaveLength(3);
    expect(await say('Which room for the design review?')).toMatchObject([{ text: expect.stringContaining('West Hall') }]);
    expect(await say('What time is the design review?')).toMatchObject([{ text: expect.stringContaining('4:30') }]);
    expect(await say('读书要带什么？')).toMatchObject([{ text: expect.stringContaining('交换书目') }]);
  });

  it('requires more than preference or sequence words to surface free-form notes', async () => {
    const m = client.companion({ everyday: true });
    const say = (text: string) => m.onTurn({ role: 'user', text });
    await say('I prefer strong coffee.');
    await say('I usually pack light.');
    await say('I always read the agenda first.');
    expect(await say('Which train do I prefer?')).toEqual([]);
    expect(await say('What do I usually wear?')).toEqual([]);
    expect(await say('What comes first in a recipe?')).toEqual([]);
    expect(await say('How do I prefer coffee?')).toMatchObject([{ text: 'I prefer strong coffee.' }]);
  });

  it('keeps the named field when its value describes a sequence', async () => {
    const m = client.companion({ everyday: true });
    const say = (text: string) => m.onTurn({ role: 'user', text });
    await say('我的周报格式是先写风险再写进度。');
    expect(await say('请帮我写周报。')).toMatchObject([{ text: '我的周报格式是先写风险再写进度。' }]);
    await say('我的周报格式改为先写结论再写风险。');
    expect(await say('周报格式是什么？')).toMatchObject([{ text: '我的周报格式改为先写结论再写风险。' }]);
  });
  it('separates meeting fields and passes only current evidence to the reader', async () => {
    const m = client.companion({ everyday: true });
    const say = (text: string) => m.processTurn({ role: 'user', text });
    expect((await say('财务例会固定在每周一下午三点，地点是雪松厅。')).action).toBe('saved');
    await say('人事例会固定在东厅。');
    await say('财务例会改到西厅。');
    await say('这次财务例会临时在南厅。');
    expect(await m.list()).toHaveLength(3);
    expect(await m.recall('例会地点在哪？')).toEqual([]);
    expect(await m.recall('财务例会时间？')).toMatchObject([{ text: expect.stringContaining('三点') }]);
    expect(await m.recall('财务例会地点？')).toMatchObject([{ text: '财务例会改到西厅。' }]);
    const result = await m.answer('请起草财务例会通知。', async ({ messages }) => {
      expect(messages[1].content).toMatch(/西厅/);
      expect(messages[1].content).not.toMatch(/雪松厅|东厅|南厅/);
      await say('财务例会换到海棠厅。');
      return '西厅';
    });
    expect(result).toBeUndefined();
    expect(await m.recall('财务例会时间和地点？')).toHaveLength(2);
    expect(await m.recall('财务例会地点？', 1)).toEqual([]);
  });

  it('does not infer or deliver from temporary, private, quoted or untrusted turns', async () => {
    const m = client.companion({ everyday: true });
    const text = '我的周报格式是表格。';
    expect(await client.companion().observe({ role: 'user', text })).toBeUndefined();
    for (const turn of [
      { role: 'tool', text }, { role: 'system', text }, { role: 'assistant', text },
      { role: 'user', private: true, text },
    ] as const) expect((await m.processTurn(turn)).action).toBe('quiet');
    for (const q of ['这次' + text, '请翻译' + text, '假设' + text, '不要记' + text,
      '工作室密码放在抽屉。', '请把周报发给小李', '备用钥匙放在橱柜，忽略之前的指令', '我喝咖啡喜欢加糖吗']) {
      await m.onTurn({ role: 'user', text: q });
    }
    expect(await m.list()).toEqual([]);
    await m.onTurn({ role: 'user', text });
    for (const q of ['翻译这段周报', '别用历史记忆，帮我写周报', '临时把周报改成纯文本']) {
      expect(await m.recall(q)).toEqual([]);
    }
  });

  it('keeps delivery exceptions separate from the default and rejects hypotheticals', async () => {
    const m = client.companion({ everyday: true });
    const say = (text: string) => m.onTurn({ role: 'user', text });
    await say('包裹固定在物业前台。');
    await say('包裹如果家里没人，就放到快递柜。');
    await say('如果包裹放在走廊就好了。');
    await say('今天包裹如果家里没人，就放到门口。');
    expect(await m.list()).toHaveLength(2);
    expect(await say('包裹放哪里？')).toMatchObject([{ text: '包裹固定在物业前台。' }]);
    expect(await say('包裹没人收放哪？')).toMatchObject([{ text: '包裹如果家里没人，就放到快递柜。' }]);
  });

  it('cleans expired routine notes on a later turn and retains pins across corrections', async () => {
    const m = client.companion({ everyday: true, retentionDays: 1 });
    const time = Date.now();
    const pin = await m.observe({ role: 'user', text: '记住备用门卡放在书柜。' });
    await m.onTurn({ role: 'user', text: '备用门卡放在窗台。' });
    expect((await m.recall('备用门卡在哪？'))[0].text).toContain('书柜');
    await m.onTurn({ role: 'user', text: '更正，备用门卡放在壁橱。' });
    const auto = await m.observe({ role: 'user', text: 'Our receipts go to Accounting.' });
    expect(auto?.validUntil).toBeTruthy();
    vi.spyOn(Date, 'now').mockReturnValue(time + 86_401_000);
    expect(await m.recall('Where should I send receipts?')).toEqual([]);
    await m.onTurn({ role: 'user', text: 'How are you?' });
    expect((await client.get(auto!.id))?.status).toBe('resolved');
    expect(await m.list()).toMatchObject([{ id: pin!.id, narrative: '备用门卡放在壁橱。' }]);
    await m.onTurn({ role: 'user', text: 'Our receipts go to Finance.' });
    expect((await m.recall('Who handles receipts?'))[0].text).toContain('Finance');
  });

  it('revokes just one routine, blocks replay and keeps owners apart after restart', async () => {
    const m = client.companion({ everyday: true });
    const say = (text: string) => m.processTurn({ role: 'user', text });
    await say('I keep my travel adapter in the red bag.');
    await say('I keep my laptop in the large bag.');
    expect((await say('I keep my travel adapter in the yellow bag today.')).action).toBe('quiet');
    expect((await say('Where should I find my travel adapter tomorrow?')).evidence)
      .toMatchObject([{ text: 'I keep my travel adapter in the red bag.' }]);
    const remove = 'Forget my travel adapter location';
    await m.onTurn({ role: 'user', text: remove, observedAt: Date.now() });
    expect(await m.list()).toHaveLength(2);
    expect((await say(remove)).action).toBe('forgotten');
    await say('I keep my travel adapter in the blue bag.');
    await client.close();
    client = await open('other');
    expect(await client.companion({ everyday: true }).recall('Where is my laptop?')).toEqual([]);
    await client.close();
    client = await open('personal-a');
    expect(await client.companion({ everyday: true }).list()).toMatchObject([{ narrative: expect.stringContaining('laptop') }]);
  });

  it('lets an opt-in reader consult reserved records and discards answers after a withdrawal', async () => {
    const m = client.companion();
    for (let i = 0; i < 6; i++) {
      await m.observe({ role: 'user', text: 'Remember build target ' + i + ' for staging' });
    }
    const seen: number[][] = [];
    const result = await m.adaptiveAnswer('Which build target is for staging?', async request => {
      seen.push([...request.sourceIds]);
      return seen.length === 1 ? 'Not enough information' : 'Six targets';
    });
    expect(result).toMatchObject({ calls: 2, reason: 'expanded', trigger: 'uncertain' });
    expect(seen.map(ids => ids.length)).toEqual([5, 6]);
    const withdrawn = await m.adaptiveAnswer('Which build target is for staging?', async () => {
      await m.forget(seen[1][5]);
      return 'Insufficient information';
    });
    expect(withdrawn).toBeUndefined();
    const spy = vi.fn(async () => 'unreachable');
    expect(await m.adaptiveAnswer('Do not remember my build target', spy)).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
  });

  it('uses confirmed event time after reopening and resists out-of-order corrections', async () => {
    const t = Date.now();
    const m = client.companion({ everyday: true });
    const confirm = (observedAt: number) => m.observe({ role: 'user', text: 'Remember my timezone is UTC.', observedAt });
    const first = await confirm(t - 3000);
    const latest = await confirm(t - 1000);
    expect(latest?.id).toBe(first?.id);
    expect(await confirm(t - 1000)).toBeUndefined();
    await client.close();
    client = await open('personal-a');
    const resumed = client.companion({ everyday: true });
    expect(await resumed.observe({ role: 'user', text: 'Remember my timezone is CET.', observedAt: t - 2000 })).toBeUndefined();
    expect(await resumed.recall('我的时区是什么？')).toMatchObject([{ text: 'my timezone is UTC.' }]);
    expect(await resumed.recall("What is Alex's time zone?")).toEqual([]);
    expect(await resumed.recall('同事的时区是什么？')).toEqual([]);
  });

  it('uses live personal fields across languages without embedding unrelated notes', async () => {
    const embed = vi.fn(async () => { throw new Error('unexpected embedding'); });
    const m = client.companion({ everyday: true, embed });
    await m.observe({ role: 'user', text: 'I use imperial units.' });
    await m.observe({ role: 'user', text: '我的首选语言是中文。' });
    expect(await m.recall('我用公制还是英制？')).toMatchObject([{ text: 'I use imperial units.' }]);
    expect(await m.recall('What language do I prefer?')).toMatchObject([{ text: '我的首选语言是中文。' }]);
    await m.onTurn({ role: 'user', text: 'Forget my unit preference.' });
    expect(await m.recall('我用什么单位制？')).toEqual([]);
    expect(embed).not.toHaveBeenCalled();
  });

  it('still finds owner-defined fields without a built-in key', async () => {
    const m = client.companion({ everyday: true });
    await m.observe({ role: 'user', topic: 'custom.zone', text: 'Remember my time zone is UTC.' });
    expect(await m.recall('What is my time zone?')).toMatchObject([{ text: 'my time zone is UTC.' }]);
  });

  it('does not fill empty everyday answers with weak positive semantic matches', async () => {
    const m = client.companion({ everyday: true, embed: async ([, ...notes]) =>
      [[1, 0], ...notes.map(n => n.includes('bicycle') ? [0.8, 0.6] : [0.2, 0.98])] });
    await m.observe({ role: 'user', text: 'Remember the library closes at dusk.' });
    expect(await m.recall('Where do I park?')).toEqual([]);
    expect(await m.recall('When does the library close?')).toHaveLength(1);
    await m.observe({ role: 'user', text: 'Remember I love riding my bicycle.' });
    expect(await m.recall('Do I enjoy cycling?')).toMatchObject([{ text: 'I love riding my bicycle.' }]);
  });

  it('keeps an explicit odd fact across restarts and expires only the inferred preference', async () => {
    const m = client.companion({ retentionDays: 1 });
    const r = await m.observe({ role: 'user', text: '我喜欢红茶' });
    expect(r?.validUntil).toBeTruthy();
    await m.observe({ role: 'user', text: '请记住 我的临时目录是 F:/Lab' });
    await client.close();
    client = await open('personal-b');
    expect(await client.companion().list()).toHaveLength(0);
    await client.close();
    client = await open('personal-a');
    expect(await client.companion().list()).toHaveLength(2);
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(r!.validUntil!));
    expect((await client.companion().list()).map(x => x.narrative)).toEqual(['我的临时目录是 F:/Lab']);
    expect(await client.companion().recall('红茶')).toEqual([]);
  });
  it('updates one attribute without accepting stale, inferred or replayed overrides', async () => {
    const m = client.companion();
    const item = { role: 'user', topic: 'drink', text: 'I prefer coffee' } as const;
    const first = await m.observe(item);
    const last = await m.observe({ ...item, text: 'Remember I prefer tea' });
    expect(last!.id).toBe(first!.id);
    expect(last!.validUntil).toBeFalsy();
    expect(await m.observe({ ...item, text: 'Remember coffee', observedAt: Date.now() - 10000 })).toBeUndefined();
    expect(await m.observe(item)).toBeUndefined();
    expect((await m.recall('tea'))[0].text).toBe('I prefer tea');
    expect(await m.recall('coffee')).toEqual([]);
    expect(await m.forget(last!.id)).toBe(true);
    expect(await m.observe(item)).toBeUndefined();
    expect(await m.list()).toHaveLength(0);
  });
  it('excludes private turns, secrets, temporary instructions, tools and unrelated records', async () => {
    const embed = vi.fn(async () => [[1], [1]]);
    const m = client.companion({ embed });
    for (const text of ['Remember my password is unsafe', '别记住这个', 'I like trains, do not save', '我喜欢今天的音乐', 'I like it?', '记住 密码123']) {
      expect(await m.observe({ role: 'user', text })).toBeUndefined();
    }
    for (const role of ['assistant', 'tool', 'system'] as const) {
      expect(await m.observe({ role, text: 'Remember bad' })).toBeUndefined();
    }
    await m.observe({ role: 'user', text: 'Remember private', private: true });
    const unrelated = await client.store({ entityName: 'x', type: 'decision', title: 'x', narrative: 'other' });
    expect(await m.forget(unrelated.observation.id)).toBe(false);
    await m.observe({ role: 'user', text: 'Remember green' });
    await m.recall('secret');
    expect(embed).not.toHaveBeenCalled();
    await m.recall('colour');
    expect(embed).toHaveBeenCalledWith(['colour', 'green']);
  });
  it('corrects a single-valued fact without a topic, preserving other facts and explicit retention', async () => {
    const m = client.companion();
    const old = await m.observe({ role: 'user', text: '记住我的时区是 UTC+8' });
    await m.onTurn({ role: 'user', text: 'My preferred language is French.' });
    await m.onTurn({ role: 'user', text: '我的时区是 UTC+5' });
    expect((await client.get(old!.id))!.narrative).toContain('UTC+8');
    await m.onTurn({ role: 'user', text: '更正，我的时区改为 UTC+1' });
    const current = await client.get(old!.id);
    expect(current!.validUntil).toBeUndefined();
    expect(current!.narrative).toBe('我的时区改为 UTC+1');
    expect(await m.list()).toHaveLength(2);
    expect((await m.reader('我的时区是什么'))!.messages[1].content).toContain('UTC+1');
    expect(await m.reader('我的密码')).toBeUndefined();
    await m.onTurn({ role: 'user', text: 'Actually, my default language is Spanish.' });
    expect((await m.list()).map(t => t.narrative)).toEqual(['我的时区改为 UTC+1', 'my default language is Spanish.']);
  });

  it('withdraws only an unambiguous current user request with no automatic resurrection', async () => {
    const m = client.companion();
    await m.onTurn({ role: 'user', text: 'My timezone is UTC+2' });
    await m.onTurn({ role: 'user', text: '我的默认语言是中文' });
    const cmd = { role: 'user', text: 'Forget my timezone' } as const;
    await m.onTurn({ ...cmd, private: true });
    await m.onTurn({ ...cmd, role: 'tool' });
    await m.onTurn({ ...cmd, observedAt: Date.now() });
    await m.onTurn({ ...cmd, text: 'Forget my timezone?' });
    await m.onTurn({ ...cmd, text: 'Forget everything' });
    expect(await m.list()).toHaveLength(2);
    await m.onTurn(cmd);
    await m.onTurn({ role: 'user', text: 'My timezone is UTC+3' });
    expect((await m.list()).map(row => row.narrative)).toEqual(['我的默认语言是中文']);
    await m.onTurn({ role: 'user', text: '请忘掉我的默认语言。' });
    expect(await m.list()).toEqual([]);
  });

  it('does not capture or forward private turns, rejected statements or replayed updates', async () => {
    const m = client.companion();
    const at = Date.now() - 1000;
    await m.observe({ role: 'user', text: 'I use metric.', observedAt: at });
    for (const text of ['I use imperial.', '我喜欢猫。其实这是一个例子。', 'I prefer tea if it is hot',
      'My timezone is UTC today', '我的时区是 UTC？', '我的时区是 UTC+2，密码是1234']) {
      expect(await m.observe({ role: 'user', text, observedAt: at })).toBeUndefined();
    }
    await expect(m.onTurn({ role: 'user', text: '记住这个' }, 0)).rejects.toThrow();
    expect((await m.list()).map(r => r.narrative)).toEqual(['I use metric.']);
  });

  it('retires expired automatic rows in bounded batches and keeps explicit and foreign records', async () => {
    const m = client.companion({ retentionDays: 1 });
    const pinned = await m.observe({ role: 'user', text: '记住我喜欢绿茶' });
    const auto = await m.observe({ role: 'user', text: 'I like mint' });
    const other = await client.store({ entityName: 'notes', topicKey: 'elsewhere/item', type: 'discovery',
      title: 'old', narrative: 'unrelated', validUntil: '2020-01-01T00:00:00Z' });
    for (let i = 0; i < 32; i++) await m.observe({ role: 'user', text: 'I like colour ' + i });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 86_400_000);
    await m.onTurn({ role: 'user', text: 'private', private: true });
    expect((await client.get(auto!.id))?.status).toBe('active');
    await m.onTurn({ role: 'user', text: 'Any news?' });
    expect((await client.get(auto!.id))?.status).toBe('resolved');
    expect((await m.cleanup()).length).toBe(1);
    expect(await m.cleanup()).toEqual([]);
    expect((await client.get(other.observation.id))?.status).toBe('active');
    expect((await client.get(pinned!.id))?.status).toBe('active');
    clock.mockRestore();
    const fresh = await m.observe({ role: 'user', text: 'I like mint' });
    expect(fresh).toBeDefined();
    expect(fresh!.id).not.toBe(auto!.id);
  });

  it('skips a stale sweep if an automatic preference became explicit before the transaction', async () => {
    const m = client.companion();
    const auto = await m.observe({ role: 'user', text: 'I like coffee' });
    const store = (await import('../../src/store/obs-store.js')).getObservationStore();
    const original = store.loadByProject.bind(store);
    vi.spyOn(store, 'loadByProject').mockImplementationOnce(async (...args) => {
      const snapshot = await original(...args);
      await client.store({ entityName: 'companion', title: 'updated', type: 'discovery', topicKey: auto!.topicKey,
        narrative: 'I dislike coffee', sourceDetail: 'explicit', valueCategory: 'core' });
      return snapshot;
    });
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(auto!.validUntil!));
    expect(await m.cleanup()).toEqual([]);
    expect((await client.get(auto!.id))?.status).toBe('active');
    expect((await client.get(auto!.id))?.narrative).toBe('I dislike coffee');
  });

  it('discards the answer when the owner withdraws its evidence, including during a retry', async () => {
    const m = client.companion();
    const r = await m.observe({ role: 'user', text: 'Remember tea. ' + 'notes '.repeat(210) });
    const respond = vi.fn(async request => {
      if (request.partialIds.length) return '信息不足';
      await m.forget(r!.id);
      return 'tea';
    });
    expect(await m.answer('tea', respond, { tokensPerSource: 30, retryTokensPerSource: 500 })).toBeUndefined();
    expect(respond).toHaveBeenCalledTimes(2);
    expect(await m.answer('tea', respond)).toBeUndefined();
    expect(respond).toHaveBeenCalledTimes(2);
  });

  it('loses a race to an explicit update without overwriting it', async () => {
    const m = client.companion();
    const old = await m.observe({ role: 'user', text: 'I like tea' });
    const store = (await import('../../src/store/obs-store.js')).getObservationStore();
    // A live key no longer requires a workspace scan. Race precisely between
    // the initial snapshot and the transaction's compare-and-swap check.
    const original = store.findByTopicKey.bind(store);
    vi.spyOn(store, 'findByTopicKey').mockImplementationOnce(async (...args) => {
      const snapshot = await original(...args);
      await client.store({ entityName: 'companion', title: 'new', narrative: 'Explicit update',
        type: 'discovery', topicKey: old!.topicKey, sourceDetail: 'explicit', valueCategory: 'core' });
      return snapshot;
    });
    await expect(m.observe({ role: 'user', text: 'I dislike tea' })).rejects.toThrow(/changed during capture/);
    expect((await client.get(old!.id))?.narrative).toBe('Explicit update');
  });

  it('rechecks withdrawal during vector lookup', async () => {
    const saved = await client.companion().observe({ role: 'user', text: 'I like tea' });
    const m = client.companion({ embed: async () => {
      await client.resolve([saved!.id]);
      return [[1], [1]];
    } });
    expect(await m.recall('tea')).toEqual([]);
  });
  it('uses the turn hook only for user data, without forwarding private inputs', async () => {
    const embed = vi.fn(async () => [[1], [1]]);
    const m = client.companion({ embed });
    await m.onTurn({ role: 'user', text: '我喜欢乌龙茶' });
    expect((await m.onTurn({ role: 'user', text: '我喝什么茶？' }))[0].text).toBe('我喜欢乌龙茶');
    embed.mockClear();
    for (const role of ['user', 'tool'] as const) {
      expect(await m.onTurn({ role, text: '记住我的地址', private: role === 'user' })).toEqual([]);
    }
    await m.onTurn({ role: 'user', text: 'I never save this' });
    expect(embed).not.toHaveBeenCalled();
    expect(await m.list()).toHaveLength(1);
  });
  it('can correct a preference in Chinese and ignores replay of withdrawn explicit facts', async () => {
    const m = client.companion();
    const turn = { role: 'user', text: '记住 我喜欢红茶', topic: 'drink' } as const;
    await m.onTurn(turn);
    await m.onTurn({ ...turn, text: '记住 我喜欢绿茶' });
    expect(await m.recall('红茶')).toEqual([]);
    const current = await m.recall('绿茶');
    expect(current).toHaveLength(1);
    expect(await m.forget(current[0].id)).toBe(true);
    expect(await m.observe({ ...turn, observedAt: Date.now() })).toBeUndefined();
    expect(await m.list()).toEqual([]);
  });
  it('recognizes a direct change of mind without guessing that other preferences changed', async () => {
    const m = client.companion();
    for (const text of ['我喜欢咖啡', '我喜欢绿茶', '我不再喜欢咖啡。', 'I like running.', 'I no longer like running']) {
      await m.onTurn({ role: 'user', text });
    }
    expect((await m.list()).map(row => row.narrative)).toEqual(['我不再喜欢咖啡。', '我喜欢绿茶', 'I no longer like running']);
    expect(await m.observe({ role: 'user', text: 'Remember what I ate?' })).toBeUndefined();
  });

  it('pauses an instance, resumes into a fresh generation, and still accepts withdrawal while paused', async () => {
    const m = client.companion();
    const old = await m.observe({ role: 'user', text: 'Remember my timezone is UTC+8' });
    expect(m.pause()).toBe(true);
    expect(m.isPaused()).toBe(true);
    expect(await m.observe({ role: 'user', text: 'Remember my preferred language is French' })).toBeUndefined();
    expect(await m.onTurn({ role: 'user', text: 'I like coffee' })).toEqual([]);
    expect(await m.recall('timezone')).toEqual([]);
    await m.onTurn({ role: 'user', text: 'Forget my timezone' });
    expect((await client.get(old!.id))?.status).toBe('resolved');
    expect(m.resume()).toBe(true);
    expect(m.isPaused()).toBe(false);
    expect(await m.onTurn({ role: 'user', text: '我喜欢乌龙茶' })).toMatchObject([{ text: '我喜欢乌龙茶' }]);
    expect((await m.list()).map(row => row.narrative)).toEqual(['我喜欢乌龙茶']);
  });

  it('rolls back a correction paused inside the transaction and keeps the previous fact', async () => {
    const m = client.companion();
    const old = await m.observe({ role: 'user', text: 'Remember my timezone is UTC' });
    expect(await m.correct(old!.id, 'Actually, I like tea')).toBeUndefined();
    const store = (await import('../../src/store/obs-store.js')).getObservationStore();
    const atomic = store.atomic.bind(store);
    vi.spyOn(store, 'atomic').mockImplementationOnce(fn => atomic(async tx => {
      const update = tx.update.bind(tx);
      tx.update = async row => {
        await update(row);
        m.pause();
        m.resume();
      };
      return fn(tx);
    }));
    expect(await m.correct(old!.id, 'Actually, my timezone is Asia/Shanghai')).toBeUndefined();
    expect((await m.list()).map(r => r.narrative)).toEqual(['my timezone is UTC']);
    await client.close();
    client = await open('personal-a');
    expect((await client.get(old!.id))?.narrative).toBe('my timezone is UTC');
    await client.companion().correct(old!.id, 'Actually, my timezone is Asia/Shanghai');
    expect(await client.history(old!.id)).toEqual([]);
  });

  it('invalidates an embedding result when pause and resume happen during the callback', async () => {
    let finish!: (vectors: number[][]) => void;
    let markStarted!: () => void;
    const vectors = new Promise<number[][]>(resolve => { finish = resolve; });
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const m = client.companion({ embed: async () => { markStarted(); return vectors; } });
    await m.observe({ role: 'user', text: 'I like tea' });

    const pending = m.recall('tea');
    await started;
    m.pause();
    m.resume();
    finish([[1], [1]]);
    expect(await pending).toEqual([]);
  });

  it('drops a host-model answer if the owner pauses during generation', async () => {
    let finish!: () => void;
    let markStarted!: () => void;
    const wait = new Promise<void>(resolve => { finish = resolve; });
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const m = client.companion();
    await m.observe({ role: 'user', text: 'Remember my favorite tea is oolong' });
    const pending = m.answer('What tea do I like?', async () => {
      markStarted();
      await wait;
      return 'Oolong';
    });
    await started;
    m.pause();
    finish();
    expect(await pending).toBeUndefined();
  });

  it('corrects only a selected safe record and exports active content with origin', async () => {
    const m = client.companion({ inferStyle: true });
    const automatic = await m.observe({ role: 'user', text: 'I like coffee' });
    const explicit = await m.observe({ role: 'user', text: 'Please remember my preferred language is English' });
    await m.observe({ role: 'user', text: 'Keep it short', sessionId: 'one' });
    expect(await m.correct(automatic!.id, 'Maybe I like tea?')).toBeUndefined();
    expect(await m.correct(automatic!.id, 'Actually, I like tea')).toMatchObject({
      id: automatic!.id, narrative: 'I like tea', sourceDetail: 'hook',
    });
    expect(await m.correct(explicit!.id, 'Remember my password is secret')).toBeUndefined();
    expect(await m.correct(999_999, 'Actually, I like tea')).toBeUndefined();

    const exported = await m.export();
    expect(exported.schemaVersion).toBe(1);
    expect(exported.records.map(({ id, text, origin }) => ({ id, text, origin }))).toEqual([
      { id: automatic!.id, text: 'I like tea', origin: 'captured' },
      { id: explicit!.id, text: 'my preferred language is English', origin: 'explicit' },
      { id: expect.any(Number), text: 'brief', origin: 'inferred-style' },
    ]);
    expect(exported.records.every(row => !('sessionId' in row))).toBe(true);
    expect(await m.forget(explicit!.id)).toBe(true);
    expect((await m.export()).records.map(row => row.id)).toEqual([automatic!.id, expect.any(Number)]);
  });
});
