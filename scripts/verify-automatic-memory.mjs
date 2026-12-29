/** Real CLI/host payloads, a separate process per turn, no live user profile. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const cli = resolve(process.argv[2] ?? 'dist/cli');
const parent = realpathSync(tmpdir());
const home = mkdtempSync(join(parent, 'memorix-automatic-'));
const root = join(home, 'app'), sibling = join(home, 'sibling');
const env = {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, USERPROFILE: home, HOME: home,
  APPDATA: home, LOCALAPPDATA: home, TMP: home, TEMP: home, TMPDIR: home,
  MEMORIX_DATA_DIR: join(home, '.memorix', 'data'), MEMORIX_USER_ID: 'demo',
};
function run(cwd, entry, args, input = '') {
  const p = spawnSync(process.execPath, [join(cli, entry + '.js'), ...args], {
    cwd, input, encoding: 'utf8', windowsHide: true, env, timeout: 30000,
  });
  assert.equal(p.status, 0, String(p.error || p.stderr));
  return p.stdout.trim();
}
const memory = (...args) => run(root, 'index', ['memory', ...args]);
function prompt(text, agent = 'codex', cwd = root) {
  const event = agent === 'gemini-cli' ? 'BeforeAgent' : 'UserPromptSubmit';
  const input = JSON.stringify({ hook_event_name: event, session_id: crypto.randomUUID(), cwd, prompt: text });
  const result = JSON.parse(run(cwd, 'hook', ['--agent', agent], input) || '{}');
  return result.hookSpecificOutput?.additionalContext || '';
}
try {
  for (const cwd of [root, sibling]) mkdirSync(join(cwd, '.git'), { recursive: true });
  mkdirSync(join(home, '.memorix'));
  writeFileSync(join(home, '.memorix/config.toml'), '[memory]\ninject = "auto"\n');
  memory('local', 'auto', 'on');
  for (const agent of ['pi', 'omp']) {
    for (const [prompt, allowed] of [['continue', true], ['这次别用记忆', false]]) {
      const input = JSON.stringify({ hook_event_name: agent + '.before_agent_start', cwd: root, prompt });
      const output = JSON.parse(run(root, 'hook', ['--agent', agent], input) || '{}');
      assert.equal(output.memoryAllowed, allowed, agent + ' private turn signal');
    }
  }
  const q = 'Lab N3 的地址是什么？';
  assert.equal(prompt('Lab N3 的 IP 是 192.0.2.41'), '');
  assert.match(prompt(q), /192\.0\.2\.41/);
  const session_id = crypto.randomUUID();
  for (const [hook_event_name, data] of [
    ['PreCompact', { trigger: 'auto' }], ['SessionStart', { source: 'compact' }],
  ]) {
    const input = JSON.stringify({ hook_event_name, session_id, cwd: root, ...data });
    const result = run(root, 'index', ['hook', '--agent', 'codex'], input);
    assert.ok(!result.includes('192.0.2.41'), 'compaction should not repeat a private note');
  }
  assert.match(prompt(q), /192\.0\.2\.41/);
  console.log('codex compaction and resume · quiet until asked');
  assert.equal(prompt('更正，Lab N3 的地址改为 192.0.2.52', 'claude'), '');
  for (const host of ['codex', 'claude', 'qwen', 'codebuddy', 'gemini-cli']) {
    const note = prompt(q, host);
    assert.ok(note.includes('192.0.2.52') && !note.includes('192.0.2.41'), host + ' recall');
    console.log(host, 'corrected note delivered');
  }
  assert.equal(prompt(q, 'codex', sibling), '');
  for (const text of ['谢谢', '这次别用记忆，' + q, 'Lab N5 的地址是什么？', 'Lab N3 的端口是多少？',
    '记住我的密码是 test-example', '翻译一下这句话']) assert.equal(prompt(text), '');
  const status = JSON.parse(memory('privacy', '--json'));
  assert.equal(status.privateNotes, 1);
  assert.ok(!JSON.stringify(status).includes('192.0.2.'));
  memory('local', 'auto', 'off');
  assert.equal(prompt(q), '');
  console.log('PASS · isolated processes, correction, silence, privacy and revocation');
} finally {
  if (realpathSync(home) === home && dirname(home) === parent) {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}
