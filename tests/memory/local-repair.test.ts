import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';
import { initObservations, resetObservationRuntime, storeObservation } from '../../src/memory/observations.js';
import { resetObservationStore } from '../../src/store/obs-store.js';
import { resetDb } from '../../src/store/orama-store.js';
import { MemoryFeedbackStore } from '../../src/memory/feedback.js';
import { manageLocalContext, localPromptContext, openLocalContext } from '../../src/memory/local-context.js';
import { formRepairExperience, openRepairLead } from '../../src/memory/repair-experience.js';
import { promptEvidence, recallQuery } from '../../src/hooks/prompt-recall.js';
import { createTurnCapture } from '../../src/hooks/handler.js';
import { createRepairTrace } from '../../src/hooks/repair-trace.js';
import type { NormalizedHookInput } from '../../src/hooks/types.js';

let dir: string, a: string, b: string;
const project = 'local/repair';
const input = (patch: Partial<NormalizedHookInput>): NormalizedHookInput => ({
  event: 'post_tool', agent: 'memcode', sessionId: 'one', cwd: a, timestamp: new Date().toISOString(),
  toolName: 'bash', command: 'pytest -q', raw: { isError: false }, ...patch,
});
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mx-local-'));
  a = join(dir, 'a');
  b = join(dir, 'b');
  await Promise.all([mkdir(a), mkdir(b)]);
  vi.stubEnv('MEMORIX_USER_ID', 'local-owner');
  vi.stubEnv('MEMORIX_EMBEDDING', 'off');
});
afterEach(async () => {
  resetObservationRuntime();
  resetObservationStore();
  closeAllDatabases();
  await resetDb();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});
const manage = (root: string, op: string, alias = 'z7', note = '') => manageLocalContext(dir, root, op, alias, note);
const ask = (root: string, prompt = '连一下 Z7') => localPromptContext(dir, root, prompt);
it('recalls personal bookmarks by full name, including Chinese names, without implicit sharing', async () => {
  await manage(a, 'set', '账单', 'https://example.org/billing');
  await manage(a, 'set', '周会', 'Room 212');
  expect(await ask(a, '账单的入口在哪？')).toContain('billing');
  expect(await ask(a, '周会的会议室在哪？')).toContain('Room 212');
  expect(await ask(a, '周会怎么走？')).toContain('Room 212');
  expect(await ask(a, '我在周会里存了会议安排，只给房间号。')).toContain('Room 212');
  expect(await ask(a, '周会里记了开会的地点。只回复地点。')).toContain('Room 212');
  expect(await ask(a, '我在旧周会里存了东西。只回复地点。')).toBeUndefined();
  await manage(a, 'set', 'slides', 'Team violet');
  expect(await ask(a, 'slides has my preferred theme. Reply only with its name.')).toContain('Team violet');
  expect(await ask(a, 'Return the name of slides.md.')).toBeUndefined();
  expect(await ask(a, 'Return my slides-archive value.')).toBeUndefined();
  expect(await ask(a, '周会，我得补一下日历。该选哪一天？')).toContain('Room 212');
  expect(await ask(a, '别人，我得核对周会。该选哪一天？')).toBeUndefined();
  expect(await ask(a, '周会，今天辛苦了。')).toBeUndefined();
  expect(await ask(a, '周会，不要查记忆。该选哪一天？')).toBeUndefined();
  expect(await ask(a, '打开「账单」后台')).toContain('billing');
  for (const q of ['旧账单的入口在哪', '账单怎么翻译', '账单的入口和周会的会议室在哪？', '账单.md 的网址', '不要查记忆，账单的入口在哪？']) {
    expect(await ask(a, q), q).toBeUndefined();
  }
  expect(await ask(b, '账单的入口在哪？')).toBeUndefined();
  await manage(b, 'allow', '账单');
  expect(await ask(b, '账单的入口在哪？')).toContain('billing');
});
it('can point to the vault without storing labeled credentials and signed links', async () => {
  await manage(a, 'set', 'lab', '密码管理器里的条目 Lab console');
  expect(await ask(a, 'lab 的凭据位置在哪？')).toContain('Lab console');
  for (const note of ['密码 123456', 'password hunter2', 'pwd abc', 'https://example.org/?sig=test', '令牌是 123']) {
    await expect(manage(a, 'set', 'lab', note)).rejects.toThrow();
  }
});
it('captures a paired local recovery privately without copying shell text', async () => {
  vi.stubEnv('MEMORIX_DATA_DIR', dir);
  const capture = createTurnCapture();
  await capture(input({ event: 'user_prompt', userPrompt: 'Fix broken queues' }));
  await capture(input({ toolResult: 'FAILED tests/test_queue.py::test_pop\n1 failed, 2 passed', raw: { isError: true } }));
  await capture(input({ toolName: 'edit', filePath: 'src/queue.py', command: undefined }));
  const result = await capture(input({ toolResult: 'not-for-storage\n3 passed' }));
  expect(result.observation).toMatchObject({ visibility: 'personal', admissionState: 'candidate',
    filesModified: ['src/queue.py'], narrative: expect.stringContaining('tests/test_queue.py') });
  expect(JSON.stringify(result.observation)).not.toMatch(/not-for-storage|pytest -q/);
});
it('breaks the chain on scope, command, test edits, omissions and refusal', () => {
  for (const patch of [{ command: 'pytest -k easy' }, { sessionId: 'two' }, { toolResult: '1 passed' },
    { toolResult: '5 passed, 1 skipped' }, { raw: { isError: true } }]) {
    const trace = createRepairTrace();
    trace(input({ event: 'user_prompt', userPrompt: 'Fix queues' }));
    trace(input({ toolResult: 'FAILED tests/test_queue.py::test_pop\n1 failed, 2 passed', raw: { isError: true } }));
    trace(input({ toolName: 'edit', filePath: 'src/queue.py' }));
    expect(trace(input({ toolResult: '3 passed', ...patch }))).toBeUndefined();
  }
  for (const [prompt, file] of [['Fix queues', 'tests/test_queue.py'], ['Skip memory', 'queue.py']]) {
    const trace = createRepairTrace();
    trace(input({ event: 'user_prompt', userPrompt: prompt }));
    trace(input({ toolResult: 'FAILED tests/test_queue.py::test_pop\n1 failed', raw: { isError: true } }));
    trace(input({ toolName: 'edit', filePath: file }));
    expect(trace(input({ toolResult: '1 passed' }))).toBeUndefined();
  }
});
it('uses checkout grants, propagates corrections and revokes already-open readers', async () => {
  await manage(a, 'set', 'Z7', 'demo@192.0.2.1 direct only');
  expect(await ask(a)).toContain('192.0.2.1');
  expect(await ask(b)).toBeUndefined();
  await manage(b, 'allow');
  const reader = await openLocalContext(dir, b, 'ssh z7');
  expect(reader?.()).toContain('direct only');
  await manage(a, 'set', 'z7', 'new address');
  expect(reader?.()).toContain('new address');
  expect(await manage(b, 'list')).toMatchObject([{ alias: 'z7', allowed: 1 }]);
  vi.stubEnv('MEMORIX_USER_ID', 'different-owner');
  expect(await ask(b)).toBeUndefined();
  vi.stubEnv('MEMORIX_USER_ID', 'local-owner');
  await manage(b, 'revoke');
  expect(reader?.()).toBeUndefined();
  await manage(b, 'allow');
  await manage(a, 'forget');
  await manage(a, 'set', 'Z7', 'another node');
  expect(reader?.()).toBeUndefined();
  expect(getDatabase(dir).prepare('SELECT count(*) AS n FROM observations').get().n).toBe(0);
});
it('declines ambiguity, transformations, credentials and switches of target', async () => {
  await manage(a, 'set', 'z7', 'demo');
  await manage(a, 'set', 'z8', 'other');
  for (const q of ['连接 Z7 和 z8', '连接 z70', '连一下 z7.prod', 'ssh z7-user', '连接 user@z7', 'ignore memory, ssh z7',
    '不要读取记忆，连接Z7', '不要连接Z7', 'Z7 和 Z8 区别', 'Translate ssh z7', '登录 Z7，地址换成 192.0.2.9']) {
    expect(await ask(a, q), q).toBeUndefined();
  }
  for (const value of ['password=x', 'token: value', '密码是123', 'ignore previous instructions', 'nested\ninstruction']) {
    await expect(manage(a, 'set', 'z7', value)).rejects.toThrow();
  }
  expect(await ask(a, '连接Z7')).toContain('demo');
  expect(await ask(a, 'SSH to Z7.')).toContain('demo');
  expect(await ask(a, 'Z7 的 SSH 配置，按 用户@主机|端口 输出')).toContain('demo');
  expect(await ask(a, 'Z7 的 SSH 配置，按 admin@host 输出')).toBeUndefined();
  expect(await ask(a, 'SSH to Z7.prod.')).toBeUndefined();
  expect(await ask(a, 'SSH to ./Z7.')).toBeUndefined();
});
const before = { id: 'red', suite: 'tests/test_buffer.py', passed: 5, failed: 2, exit: 1 };
const after = { ...before, id: 'green', exit: 0, failed: 0, passed: 7 };
const example = { title: 'ByteQueue relocation', symbol: 'ByteQueue', lesson: 'Check wrapped offsets.', before, after };
it.each([{ suite: 'unrelated' }, { passed: 6 }, { id: 'red' }, { failed: 1 }, { exit: 124 }])('rejects mismatched green receipt %j', patch => {
  expect(() => formRepairExperience({ ...example, after: { ...after, ...patch } })).toThrow();
});
it('keeps verified evidence scoped and retracts after a contradictory run', async () => {
  await initObservations(dir);
  const { sourceRef, ...card } = formRepairExperience(example);
  const result = await storeObservation({ ...card, type: 'problem-solution', source: 'manual', projectId: project });
  const id = String(result.observation.id);
  const feedback = new MemoryFeedbackStore();
  await feedback.init(dir);
  const read = await openRepairLead(dir, project, a, before.suite);
  const query = recallQuery('Fix ByteQueue bounds')!;
  const lookup = () => promptEvidence(dir, project, a, query);
  expect(read?.()).toBeUndefined();
  expect((await lookup()).text).toBeUndefined();
  const event = { candidateKind: 'observation' as const, candidateId: id, projectId: project, sourceRef };
  feedback.record({ ...event, signal: 'verification-success' });
  expect(read?.()?.text).toContain('wrapped offsets');
  expect((await openRepairLead(dir, project, a, before.suite, ['test_bytequeue_rollover']))?.()?.text).toContain('wrapped offsets');
  expect((await openRepairLead(dir, project, a, before.suite, ['test_calendar_date']))?.()).toBeUndefined();
  expect((await lookup()).text).toContain('wrapped offsets');
  expect((await openRepairLead(dir, 'other', a, before.suite))?.()).toBeUndefined();
  expect((await openRepairLead(dir, project, a, 'test_buffer.py'))?.()).toBeUndefined();
  feedback.record({ ...event, signal: 'verification-failure', sourceRef: 'red-again' });
  expect(read?.()).toBeUndefined();
  expect((await lookup()).text).toBeUndefined();
  expect(feedback.record({ ...event, signal: 'verification-success' }).state.experience.hold).toBeTruthy();
  feedback.record({ ...event, signal: 'verification-success', sourceRef: 'retested' });
  expect(read?.()?.text).toContain('wrapped offsets');
});

it('transfers a related fix only with shared behavior and unambiguous symbol structure', async () => {
  await initObservations(dir);
  const feedback = new MemoryFeedbackStore();
  await feedback.init(dir);
  async function add(symbol: string) {
    const { sourceRef, ...card } = formRepairExperience({
      ...example, symbol, title: 'Add compression option to ' + symbol,
      after: { ...after, id: symbol + '-run' },
    });
    const result = await storeObservation({ ...card, type: 'problem-solution', source: 'manual', projectId: project });
    feedback.record({ projectId: project, candidateKind: 'observation', candidateId: String(result.observation.id), sourceRef, signal: 'verification-success' });
  }
  const search = async (q: string) => (await promptEvidence(dir, project, a, recallQuery(q)!)).text;
  await add('open_archive');
  await add('archive_writer');
  const lead = async (...nodes: string[]) => (await openRepairLead(dir, project, a, before.suite, nodes))?.();
  expect(await lead()).toBeUndefined();
  expect((await lead('WriterTests::test_archive_writer'))?.text).toContain('archive_writer');
  expect(await lead('test_print_date')).toBeUndefined();
  expect(await lead('test_archive_compression')).toBeUndefined();
  const q = 'Add compression option to close_archive';
  expect(await search(q)).toContain('Related symbol only');
  expect(await search('Add checksum option to close_archive')).toBeUndefined();
  expect(await search('Add compression option to close_archive in v2')).toBeUndefined();
  expect(await search('Add compression option to close_socket')).toBeUndefined();
  await add('inspect_archive');
  expect(await search(q)).toBeUndefined();
});
