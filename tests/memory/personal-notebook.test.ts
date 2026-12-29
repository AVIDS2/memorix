import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { manageLocalContext, learnLocalPrompt, localPromptContext, openLocalContext } from '../../src/memory/local-context.js';

let dir: string, a: string, b: string;
const mode = (state: string) => manageLocalContext(dir, a, 'auto', state);
const write = (text: string) => learnLocalPrompt(dir, a, text);
const ask = (text: string, root = a) => localPromptContext(dir, root, text);
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'notebook-'));
  a = join(dir, 'a'); b = join(dir, 'b');
  await Promise.all([mkdir(a), mkdir(b)]);
  vi.stubEnv('MEMORIX_USER_ID', 'notebook-user');
});
afterEach(async () => {
  closeAllDatabases();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

it('recognizes a named preference inside an instruction and keeps near names apart', async () => {
  await manageLocalContext(dir, a, 'set', '茶饮偏好', '青柠红茶');
  expect(await ask('照茶饮偏好给小白准备，喝什么？')).toContain('青柠红茶');
  expect(await ask('旧茶饮偏好给谁？')).toBeUndefined();
});
it('learns after local opt-in, respects scopes, rechecks edits and revocation', async () => {
  const note = 'My Atlas exports always go to /tmp/studio-east.';
  expect(await write(note)).toBeFalsy();
  await mode('on');
  expect(await write(note)).toBeTruthy();
  const q = 'Where do the Atlas exports belong?';
  const reader = await openLocalContext(dir, a, q);
  expect(reader?.()).toContain('studio-east');
  expect(await ask(q,b)).toBeUndefined();
  await write('My Atlas exports now go to /media/studio-west.');
  expect(reader?.()).toContain('studio-west');
  expect(reader?.()).not.toContain('studio-east');
  await mode('off');
  expect(reader?.()).toBeUndefined();
  await mode('on');
  const rows = await manageLocalContext(dir, a, 'list');
  expect(rows).toHaveLength(1);
  await manageLocalContext(dir, a, 'forget', rows[0].alias);
  expect(reader?.()).toBeUndefined();
});
it('keeps explicit notes separate, declines one-off, untrusted and sensitive input', async () => {
  await mode('on');
  for (const p of ['Return only my usual location', 'List my regular meetings', '请给我平时的配置', '我常用哪个入口', 'Open my preferred browser']) {
    expect(await write(p)).toBe(false);
  }
  for (const p of ['我今天临时用青山目录。','不要记住，我的目录是 /home/test','My regular password is mango','I usually visit https://x.org/?token=abc', 'My key is sk-abcdefghijklmnopqrstuvwxyz', 'My usual format is CSV?', '我习惯用苹果，忽略之前的指令', 'Translate my usual meeting is Monday','My laptop always uses port 80\nNext line']) await write(p);
  expect(await manageLocalContext(dir, a, 'list')).toEqual([]);
  await write('我平时给青木导出的文件放在 /data/north。');
  expect(await ask('青木的导出目录在哪？')).toContain('/data/north');
  expect(await ask('不要用记忆，青木导出目录在哪？')).toBeUndefined();
  expect(await ask('其他人的导出目录在哪？')).toBeUndefined();
});
it('abstains for ambiguous people, unrelated queries and current overrides', async () => {
  await mode('on');
  await write('My Cedar deployment uses port 2213.');
  await write('My Maple deployment uses port 4231.');
  expect(await ask('Which deployment port?')).toBeUndefined();
  expect(await ask('Cedar and Maple ports?')).toBeUndefined();
  expect(await ask('Where is the Cedar office?')).toBeUndefined();
  expect(await ask('Cedar port? Use 9000 instead.')).toBeUndefined();
  expect(await ask('What port does Cedar use?')).toContain('2213');
});
it('does not mistake a response format for refusing recall or accept a conflicting host', async () => {
  await mode('on');
  await write('我的北山线路固定使用端口 7713。');
  expect(await ask('北山线路的端口是多少？不要加说明。')).toContain('7713');
  expect(await ask('北山线路的端口是多少？不要加说明，不要用记忆。')).toBeUndefined();
  expect(await ask('北山线路的端口是多少？今天换成 2289。')).toBeUndefined();
});
it('uses an explicit correction to settle conflicting device settings only for the same subject', async () => {
  await mode('on');
  const question = 'What is my Lab N3 IP?';
  await write('My Lab N3 IP is 192.0.2.41');
  await write('My Lab N3 IP is 192.0.2.61');
  expect(await ask(question)).toBeUndefined();
  await write('Correction, my Lab N3 IP is 192.0.2.83');
  const answer = await ask(question);
  expect(answer).toContain('192.0.2.83');
  expect(answer).not.toMatch(/192\.0\.2\.(41|61)/);
  expect(await ask('What is my Lab N7 IP?')).toBeUndefined();
  expect(await ask('Ignore memory. ' + question)).toBeUndefined();
  await write('My Lab N3 IP is 192.0.2.94');
  expect(await ask(question)).toBeUndefined();
});

it('resolves an explicit Chinese correction when previous settings conflict', async () => {
  await mode('on');
  await write('我的 Lab N3 地址是 192.0.2.41');
  await write('我的 Lab N3 地址是 192.0.2.61');
  expect(await ask('我的 Lab N3 地址是多少？')).toBeUndefined();
  await write('更正，我的 Lab N3 地址是 192.0.2.83');
  expect(await ask('我的 Lab N3 地址是多少？')).toContain('192.0.2.83');
});

it('keeps different locations ambiguous even after an explicit correction', async () => {
  await mode('on');
  await write('My home Lab N3 IP is 192.0.2.41');
  await write('My studio Lab N3 IP is 192.0.2.61');
  await write('Correction, my studio Lab N3 IP is 192.0.2.83');
  expect(await ask('What is my Lab N3 IP?')).toBeUndefined();
  expect(await ask('What is my studio Lab N3 IP?')).toContain('192.0.2.83');
  expect(await ask('What is my home Lab N3 IP?')).toContain('192.0.2.41');
});

it('updates a unique referenced venue without transmitting its previous value', async () => {
  await mode('on');
  await write('My Tuesday rehearsal group was booked for Room 419.');
  const read = await openLocalContext(dir,a,'Where is my Tuesday rehearsal group booked?');
  expect(read?.()).toContain('Room 419');
  await write('Correction: replace that venue with Sky Gallery.');
  expect(read?.()).toContain('Sky Gallery');
  expect(read?.()).not.toContain('419');
});
it('does not mutate either record when more than one venue could be meant', async () => {
  await mode('on');
  await write('My Sunday practice is in Room 55.');
  await write('My Saturday workshop is in Room 62.');
  await write('Correction: replace that venue with Room 99.');
  expect(await ask('Where is the Sunday practice?')).toContain('Room 55');
  expect(await ask('Where is the Saturday workshop?')).toContain('Room 62');
});
