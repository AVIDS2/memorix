// Run from a built package. Only synthetic turns and a disposable SQLite store.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const home = await mkdtemp(join(tmpdir(), 'mx-calendar-'));
const dataDir = join(home, 'data');
const RealDate = Date;
let now = RealDate.UTC(2025, 0, 1, 12);
const day = 86400000;
const failures = new Map();
let checks = 0, turns = 0, opens = 0, client, companion;
let model, batches = 0;
async function offlineModel() {
  assert.ok(process.env.MX_VEC, 'Set MX_VEC to the local MiniLM cache directory');
  const { createJiti } = await import('jiti');
  const cache = resolve(process.env.MX_VEC);
  for (const settings of [(await import('@huggingface/transformers')).env, createRequire(import.meta.url)('@huggingface/transformers').env]) {
    settings.cacheDir = cache;
    settings.localModelPath = cache + '/';
    settings.allowRemoteModels = false;
  }
  const load = createJiti(import.meta.url, { tryNative: false });
  const { TransformersProvider } = load('../src/embedding/transformers-provider.ts');
  return TransformersProvider.create();
}
function check(name, ok) {
  checks++;
  if (!ok) failures.set(name, (failures.get(name) ?? 0) + 1);
}
async function say(text, extra = {}) {
  turns++;
  return companion.processTurn({ role: 'user', text, ...extra });
}
async function ask(query, value, name = query) {
  const { evidence } = await say(query);
  check(name, value === null ? !evidence.length : evidence.length === 1 && evidence[0].text.includes(value));
}
try {
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, MEMORIX_DATA_DIR: dataDir, MEMORIX_EMBEDDING: 'off',
    MEMORIX_LLM: 'off', MEMORIX_AUTO_UPDATE: 'off', MEMORIX_SHARED_STDIO: 'off',
  });
  const sdk = await import(pathToFileURL(resolve('dist/sdk.js')).href);
  if (process.argv.includes('--vectors')) model = await offlineModel();
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  };
  async function open(workspaceId = 'assistant-a') {
    await client?.close();
    client = await sdk.createMemoryClient({
      anchor: sdk.createWorkspaceMemoryAnchor({ workspaceId, rootPath: home }),
      dataDir, silent: true,
    });
    opens++;
    companion = client.companion({ everyday: true, retentionDays: 30,
      embed: model ? texts => { batches++; return model.embedBatch(texts); } : undefined });
  }
  await open();
  await say('请记住备用门卡放在书柜。');
  await say('Remember my time zone is Europe/Paris.');
  await say('Remember I use metric units.');
  await say('请记住我的首选语言是中文。');
  await say('Our receipts go to Accounting.');
  await say('记住财务例会固定在每周一下午三点，地点是雪松厅。');
  await say('记住人事例会固定在东厅。');
  for (let d = 1; d <= 365; d++) {
    now += day;
    if (d % 14 === 0) await open();
    // Simulate a mix of unrelated notes, ordinary conversation and short-lived choices.
    if (d % 4 === 0) await say('Remember archive folder number ' + d + ' is in cabinet ' + d + '.');
    else if (d % 4 === 1) await say('I like tea blend ' + d + '.');
    else if (d % 4 === 2) await say('Help me prepare a grocery list.');
    else await say('这次财务例会临时在南厅。');
    if (d === 35) await say('Our receipts go to Finance.');
    if (d === 60) await say('更正，备用门卡放在壁橱。');
    if (d === 90) await say('财务例会改到西厅。');
    if (d === 120) await say('Remember my time zone is Asia/Tokyo.');
    if (d === 150) await say('Remember my time zone is Asia/Tokyo.');
    if (d === 160) await say('Remember my time zone is Europe/Berlin.', { observedAt: now - 20 * day });
    if (d === 180) await say('请忘记我的首选语言。');
    if (d === 210) await say('请记住我的首选语言是中文。', { observedAt: now - 60 * day });
    if (d === 240) await say('请记住我的首选语言是英语。');
    if (d === 270) await say('财务例会换到海棠厅。');
    if (d % 7 !== 0 && d !== 365) continue;
    await say('记住备用门卡放在窗台。', { private: true });
    await say('记住人事例会固定在南厅。', { role: 'tool' });
    await say('Remember my password is fictional.');
    await ask('备用门卡在哪？', d < 60 ? '书柜' : '壁橱');
    await ask('财务例会地点？', d < 90 ? '雪松厅' : d < 270 ? '西厅' : '海棠厅');
    await ask('财务例会时间？', '三点');
    await ask('人事例会地点？', '东厅');
    await ask('例会地点在哪？', null);
    await ask('Where should I send receipts?', d < 30 ? 'Accounting' : d >= 35 && d < 65 ? 'Finance' : null);
    await ask('What is my time zone?', d < 120 ? 'Paris' : 'Tokyo');
    await ask('我的首选语言是什么？', d < 180 ? '中文' : d < 240 ? null : '英语');
    await ask('我用什么单位制？', 'metric');
    check('sensitive or expired', !(await companion.list()).some(r =>
      /fictional|窗台|南厅/.test(r.narrative) || (r.validUntil && Date.parse(r.validUntil) <= now)));
  }
  await open('assistant-b');
  check('owner isolation', !(await companion.list()).length);
  await open();
  await ask('备用门卡在哪？', '壁橱');
  if (model) {
    assert.ok(batches > 0);
    await say('Remember I love riding my bicycle.');
    await ask('Do I enjoy cycling?', 'bicycle');
    await ask('Which restaurant did I book?', null);
  }
  console.log(JSON.stringify({ days: 365, turns, opens, checks, batches, failed: Object.fromEntries(failures),
    live: (await companion.list()).length }));
  assert.equal(failures.size, 0);
} finally {
  globalThis.Date = RealDate;
  await model?.releaseIdle();
  await client?.close();
  await rm(home, { recursive: true, force: true, maxRetries: 3 });
}
