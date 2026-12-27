import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compactSearch } from '../../src/compact/engine.js';
import { MemoryFeedbackStore } from '../../src/memory/feedback.js';
import { initObservations, resetObservationRuntime, storeObservation } from '../../src/memory/observations.js';
import { resetObservationStore } from '../../src/store/obs-store.js';
import { countIndexedDocuments, resetDb } from '../../src/store/orama-store.js';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';

const projectId = 'org/recall';
const search = (query: string, limit = 5, maxTokens = 600) =>
  compactSearch({ projectId, query, automaticRecall: true, limit, maxTokens });
const ids = async (query: string) => (await search(query)).entries.map(hit => hit.id);

describe.each(['eager', 'lazy'])('automatic recall (%s)', mode => {
  let dir: string;
  let feedback: MemoryFeedbackStore;
  async function reset() {
    resetObservationRuntime();
    resetObservationStore();
    closeAllDatabases();
    await resetDb();
  }
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'memorix-accuracy-'));
    vi.stubEnv('MEMORIX_DATA_DIR', dir);
    vi.stubEnv('MEMORIX_EMBEDDING', 'off');
    vi.stubEnv('MEMORIX_ORAMA_HYDRATION_THRESHOLD', '10000');
    await reset();
    await initObservations(dir);
  });
  afterEach(async () => {
    await reset();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });
  it('recovers an explicit mixed-language note when operational probes fill the lexical page', async () => {
    const query = 'Codex prompt recall';
    const { observation } = await storeObservation({ projectId, type: 'session-request', entityName: 'integration',
      title: '自动记忆与自主调用验收（Codex prompt recall）', narrative: '中文记录。' });
    for (let i = 0; i < 51; i++) {
      await storeObservation({ projectId, type: 'probe', entityName: 'test' + i,
        title: query + ' ' + i, narrative: query + ' verification record ' + i, topicKey: 'probe/' + i });
    }
    await ready();
    const result = await compactSearch({ query, projectId, limit: 3 });
    expect(result.entries.map(row => row.id)).toEqual([observation.id]);
    const probes = await compactSearch({ query, projectId, type: 'probe', limit: 3 });
    expect(probes.entries).toHaveLength(3);
    expect(probes.entries.every(row => row.type === 'probe')).toBe(true);
  });
  async function ready() {
    if (mode === 'lazy') {
      vi.stubEnv('MEMORIX_ORAMA_HYDRATION_THRESHOLD', '1');
      await reset();
      await initObservations(dir);
      expect(await countIndexedDocuments()).toBe(0);
    }
    feedback = new MemoryFeedbackStore();
    await feedback.init(dir);
  }
  async function add(entityName: string, title: string, narrative: string, filesModified: string[] = []) {
    const { observation } = await storeObservation({
      projectId, entityName, type: 'decision', title, narrative, filesModified,
    });
    return observation.id;
  }

  it('keeps ambiguous commits searchable without pushing them into an automatic slot', async () => {
    const commit = async (title: string) => (await storeObservation({
      projectId, entityName: 'ledger', source: 'git', type: 'bugfix', title,
      narrative: title, concepts: ['load_index'], filesModified: ['src/data.py'],
    })).observation.id;
    const valid = await commit('Restore load_index missing keys');
    await commit('Document load_index ordering');
    await ready();
    const query = 'load_index';
    const both = await compactSearch({ projectId, query });
    expect(both.entries).toHaveLength(2);
    const tied = await search(query, 1);
    expect(tied.receipt).toMatchObject({ selectedCount: 0, omittedByRelevance: 2 });
    expect(await ids('Fix load_index missing keys')).toEqual([valid]);
    expect(await ids('Skip memory and fix load_index missing keys')).toEqual([]);
    expect(await ids('Fix src/data.py')).toEqual([]);
  });

  it('fills a single slot after correction, even with a tight token budget', async () => {
    await add('old', 'Orchardcache migration', 'Orchardcache migration used the legacy queue.');
    await add('new', 'Orchardcache migration queue', 'Activate the replacement worker.');
    await ready();
    const query = 'orchardcache migration';
    const ranked = await ids(query);
    expect(ranked).toHaveLength(2);
    feedback.record({ projectId, candidateKind: 'observation', candidateId: String(ranked[0]),
      sourceRef: 'test', signal: 'user-correction' });
    const answer = await search(query, 1, 45);
    expect(answer.entries.map(hit => hit.id)).toEqual([ranked[1]]);
    expect(answer.receipt).toMatchObject({ candidateCount: 2, selectedCount: 1, omittedByFeedback: 1 });
    expect((await compactSearch({ projectId, query })).entries).toHaveLength(2);
  });

  it('does not confuse sibling paths or error codes with the same descriptive words', async () => {
    const id = await add('billing', 'Fix payment retry TS2322', 'Worker retry configuration.', ['src/billing/retry.ts']);
    await ready();
    expect.soft(await ids('Fix payment retry TS2345')).toEqual([]);
    expect.soft(await ids('Fix payment retry in src/email/retry.ts')).toEqual([]);
    expect.soft(await ids('Fix payment retry TS2322')).toEqual([id]);
    expect.soft(await ids('Fix payment retry in src/billing/retry.ts')).toEqual([id]);
  });

  it('abstains from generic overlap, broad browsing and unrelated Chinese prompts', async () => {
    const id = await add('cache', 'Fix orchardcache regression', '修复订单缓存失效问题');
    await ready();
    expect.soft(await ids('Fix lunarqueue regression')).toEqual([]);
    expect.soft(await ids('我们有哪些记忆')).toEqual([]);
    expect.soft(await ids('修复头像上传问题')).toEqual([]);
    expect.soft(await ids('修复订单缓存失效问题')).toEqual([id]);
    expect.soft(await ids('Fix orchardcache regression')).toEqual([id]);
    expect((await compactSearch({ projectId, query: '我们有哪些记忆' })).entries).toHaveLength(1);
  });

  it('distinguishes limits, status codes, versions and issue numbers', async () => {
    const id = await add('worker', 'Retry limit 3 for HTTP 429', 'Queue worker version v1.2.3. See issue #41.');
    await ready();
    for (const query of ['Retry limit 5', 'Fix HTTP 401', 'Queue worker v1.2.4', 'Fix issue #42']) {
      expect.soft(await ids(query), query).toEqual([]);
    }
    for (const query of ['Retry limit 3', 'Fix HTTP 429', 'Queue worker 1.2.3', 'Fix issue #41']) {
      expect.soft(await ids(query), query).toEqual([id]);
    }
  });

  it('does not treat a shared number as a topic or a list length as a hard constraint', async () => {
    const id = await add('worker', 'Fix orchardcache regression', 'Use the existing retry queue.');
    await add('gateway', 'Fix gateway timeout', 'Use 3 backups during the migration.');
    await ready();
    expect.soft(await ids('Fix orchardcache regression in 3 steps')).toEqual([id]);
    expect.soft(await ids('Fix lunarqueue timeout code TS1234')).toEqual([]);
    expect.soft(await ids('Fix lunarqueue regression 3')).toEqual([]);
  });

  it('checks paths next to Han characters and accepts Windows separators', async () => {
    const id = await add('worker', '支付失败重试', '调整支付等待间隔', ['src/billing/retry.ts']);
    await ready();
    expect.soft(await ids('修复src/email/retry.ts的支付失败重试')).toEqual([]);
    expect.soft(await ids('修复src\\billing\\retry.ts的支付失败重试')).toEqual([id]);
  });

  it('distinguishes a rejected match from limit and budget cuts', async () => {
    await add('a', 'Update mercurycache invalidation', 'Use local cache.');
    await add('b', 'Update mercurycache handshake', 'Check the response body.');
    await add('c', 'Update mercurycache credentials', 'Validate headers before saving.');
    await ready();
    const limited = await search('mercurycache', 1);
    expect(limited.receipt).toMatchObject({ selectedCount: 1, omittedByLimit: 2, omittedByTokenBudget: 0 });
    const budget = await search('mercurycache', 3, 1);
    expect(budget.receipt).toMatchObject({ selectedCount: 1, omittedByLimit: 0, omittedByTokenBudget: 2 });
    const unrelated = await search('Update mercurycache in wrong.ts');
    expect(unrelated.receipt).toMatchObject({ selectedCount: 0, omittedByRelevance: 3, omittedByFeedback: 0 });
  });

  it('rechecks canonical visibility and admission when a projection is stale', async () => {
    const id = await add('wal', 'Orchardcache invalidation', 'Validate journal ordering.');
    await ready();
    const db = getDatabase(dir);
    for (const [visibility, admission] of [['personal', 'qualified'], ['project', 'candidate']]) {
      db.prepare('UPDATE observations SET visibility=?, admissionState=? WHERE id=?').run(visibility, admission, id);
      expect.soft(await ids('orchardcache invalidation')).toEqual([]);
    }
  });
});
