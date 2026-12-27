// Consumer-level regression. All prompts are fictional. No model or service required.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.MEMORIX_EMBEDDING = 'off';
process.env.MEMORIX_LLM = 'off';
const { createMemoryClient, createWorkspaceMemoryAnchor } = await import('memorix/sdk');

const root = await mkdtemp(join(tmpdir(), 'memorix-everyday-'));
const open = workspaceId => createMemoryClient({
  anchor: createWorkspaceMemoryAnchor({ workspaceId, rootPath: root }),
  dataDir: root, silent: true,
});
const trials = [];
async function visit(owner, fn) {
  const c = await open(owner);
  try {
    const m = c.companion({ everyday: true });
    const say = text => m.onTurn({ role: 'user', text });
    const check = async (prompt, ...expected) => {
      const evidence = (await say(prompt)).map(r => r.text);
      const ok = evidence.length === expected.length && expected.every(v => evidence.some(s => s.includes(v)));
      trials.push({ prompt, evidence, ok });
    };
    await fn(say, check, m);
  } finally { await c.close(); }
}
try {
  await visit('office', async say => {
    await say('我们产品周会固定在松竹厅。');
    await say('产品周会时间是每周二上午十点。');
    await say('销售周会固定在海棠厅。');
    await say('我的周报格式是先写风险再写进度。');
    await say('Our invoices go to the finance desk.');
  });
  await visit('office', async (say, check) => {
    await check('帮我起草产品周会通知，写清时间和地点。','松竹厅','每周二');
    await check('销售周会在哪开？','海棠厅');
    await check('请帮我写周报。','先写风险');
    await check('Where should I send invoices?', 'finance desk');
    await say('更正，产品周会改到云杉厅。');
    await say('这次产品周会临时在楼下。');
    await check('帮我整理一份读书清单。');
    await check('周会在哪里？');
  });
  await visit('personal', async (say, check) => {
    await check('产品周会地点在哪？');
    await say('我家备用钥匙放在玄关抽屉。');
    await say('我坐飞机喜欢靠窗。');
    await say('我喝咖啡习惯不加糖。');
    await say('My library card is kept in the blue wallet.');
    await say('我这次坐飞机想坐中间。');
  });
  await visit('personal', async (say, check) => {
    await check('帮我选个飞机座位。','靠窗');
    await check('点咖啡有什么要求？','不加糖');
    await check('Where is my library card?', 'blue wallet');
    await say('备用钥匙现在放在书房木盒。');
    await check('备用钥匙放哪了？','书房木盒');
    await check('今天只聊电影。');
    await say('忘掉备用钥匙的位置。');
  });
  await visit('office', async (_, check) => {
    await check('产品周会地点在哪？','云杉厅');
    await check('产品周会是几点？','每周二');
    await check('销售周会地点呢？','海棠厅');
  });
  await visit('personal', async (_, check) => {
    await check('我的备用钥匙在哪？');
  });
  console.log(JSON.stringify(trials));
  const failed = trials.filter(t => !t.ok);
  console.error(trials.length - failed.length, '/', trials.length, 'exact evidence sets');
  if (failed.length) process.exitCode = 1;
} finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }); }
