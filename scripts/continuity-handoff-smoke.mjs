// Local transport test. No external model, credentials, hidden tests or project commands.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const base = 'b63fdc365323594ad7d379c3c7770e55caac33f8'; // AVIDS2/memorix v2.2.0
const repo = fileURLToPath(new URL('../', import.meta.url));
const cli = join(repo, 'dist/cli/index.js');
const root = mkdtempSync(join(tmpdir(), 'memorix-handoff-'));
const cwd = join(root, 'checkout');
const env = { HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root,
  MEMORIX_DATA_DIR: join(root, 'data'), MEMORIX_EMBEDDING: 'off', GIT_CONFIG_NOSYSTEM: '1',
  NO_COLOR: '1', __MEMORIX_HEAP: '1' };
for (const key of ['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC']) {
  if (process.env[key]) env[key] = process.env[key];
}
const options = { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 45_000 };
const run = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args, '--json'], options));

async function withMcpClient(test) {
  const child = spawn(process.execPath, [cli, 'serve', '--cwd', cwd, '--mode', 'lite'], {
    ...options, timeout: 90_000, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  let id = 0;
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  async function request(method, params) {
    send({ id: ++id, method, params });
    for (;;) {
      const { done, value } = await lines.next();
      assert.ok(!done, 'MCP closed before response');
      const message = JSON.parse(value);
      if (message.id !== id) continue;
      assert.equal(message.error, undefined, message.error?.message);
      return message.result;
    }
  }
  try {
    await request('initialize', { protocolVersion: '2025-11-25', capabilities: {},
      clientInfo: { name: 'handoff-reader', version: '1' } });
    send({ method: 'notifications/initialized' });
    await test(async (name, args) => {
      const response = await request('tools/call', { name, arguments: args });
      const text = response.content[0].text;
      assert.ok(!response.isError, text);
      return JSON.parse(text);
    });
  } finally {
    child.stdin.end();
    assert.equal((await closed)[0], 0);
  }
}

try {
  // Borrow only committed objects. Keep refs, configuration and changes in the temporary checkout.
  env.GIT_ALTERNATE_OBJECT_DIRECTORIES = execFileSync('git', [
    'rev-parse', '--path-format=absolute', '--git-path', 'objects',
  ], { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  execFileSync('git', ['init', '--quiet', cwd], { ...options, cwd: root });
  execFileSync('git', ['checkout', '--quiet', '--detach', base], options);
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/AVIDS2/memorix.git'], options);
  const conditions = process.platform + '-' + process.arch + '-' + process.version + '-' + base;
  run('identity', 'join', '--agent-type', 'codex');
  const privateWrite = run('memory', 'store', '--text', 'PRIVATE_HANDOFF_SENTINEL package validation', '--visibility', 'personal');
  assert.equal(privateWrite.observation.visibility, 'personal');
  const { observation } = run('memory', 'store', '--text', 'Validate the package manifest as JSON.', '--files', 'package.json');
  const sourceRef = 'obs:' + observation.id + '@' + observation.projectId;
  const evidence = (...args) => run('evidence', ...args, '--id', sourceRef).result;
  evidence('pin', '--snapshot', evidence('check').snapshot);
  const { taskId } = run('continuity', 'start', '--task', 'Check package manifest syntax');
  const failed = spawnSync(process.execPath, ['--check', 'package.json'], options);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /SyntaxError/);
  const record = ['continuity', 'record', '--task-id', taskId, '--kind', 'verification',
    '--verification-id', 'syntax', '--source', sourceRef, '--conditions', conditions,
    '--verification-status', 'failed', '--content', 'Wrong parser. Node syntax check rejected JSON.'];
  const first = run(...record);
  assert.equal(run(...record).event.id, first.event.id);
  run('identity', 'clear');

  await withMcpClient(async call => {
    const context = (label, format = 'receipt') => call('memorix_project_context', {
      task: 'Check package manifest syntax', taskId, conditions: label, refresh: 'never', format,
    });
    const other = await context('another-environment');
    assert.doesNotMatch(JSON.stringify(other), /Wrong parser|PRIVATE_HANDOFF_SENTINEL/);
    assert.equal(other.continuity.outcome.verification.pending, 1);
    const diagnostic = await context('another-environment', 'json');
    assert.deepEqual(diagnostic.workset.continuity.events, []);
    assert.doesNotMatch(JSON.stringify(diagnostic), /Wrong parser|PRIVATE_HANDOFF_SENTINEL/);
    const duplicate = await call('memorix_continuity', { action: 'record', taskId, kind: 'verification',
      verificationId: 'syntax', verificationStatus: 'failed', conditions, sourceRef,
      actor: 'handoff-reader', content: 'Wrong parser. Node syntax check rejected JSON.' });
    assert.equal(duplicate.event.id, first.event.id);
    assert.equal(duplicate.ledger.events.length, 2);
    const current = await context(conditions);
    assert.match(current.brief, /Wrong parser/);
    assert.doesNotMatch(JSON.stringify(current), /PRIVATE_HANDOFF_SENTINEL/);
    assert.equal(current.continuity.outcome.verification.failed, 1);
    // Only parse the public manifest, never install or run anything from that checkout.
    assert.equal(JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).version, '2.2.0');
    const result = await call('memorix_continuity', { action: 'record', taskId, kind: 'verification',
      verificationId: 'syntax', verificationStatus: 'passed', conditions, sourceRef,
      content: 'JSON.parse validated the release manifest.' });
    assert.equal(result.event.supersedesId, first.event.id);
    assert.equal(result.ledger.events.length, 3);
    const after = await context(conditions, 'json');
    assert.doesNotMatch(JSON.stringify(after), /Wrong parser|PRIVATE_HANDOFF_SENTINEL/);
    assert.equal(after.continuity.verification[0].recoveredFrom, first.event.id);
  });

  const resume = () => run('resume', 'Check package manifest syntax', '--task-id', taskId,
    '--conditions', conditions, '--refresh', 'never', '--brief-json');
  const recovered = resume();
  assert.match(recovered.brief, /passed after failure.*JSON.parse/);
  assert.doesNotMatch(JSON.stringify(recovered), /Wrong parser|PRIVATE_HANDOFF_SENTINEL/);
  const manifest = join(cwd, 'package.json');
  const original = readFileSync(manifest);
  appendFileSync(manifest, '\n');
  assert.equal(evidence('check').status, 'changed');
  const changed = resume();
  assert.doesNotMatch(changed.brief, /JSON.parse|Wrong parser/);
  assert.equal(changed.continuity.outcome.verification.pending, 1);
  writeFileSync(manifest, original);
  assert.equal(evidence('check').status, 'match');
  assert.equal(resume().continuity.outcome.verification.passed, 1);
  console.log(JSON.stringify({ base, transports: ['CLI', 'MCP stdio', 'CLI'], model: null,
    nativeHostMemory: false, privateLeak: false, duplicateEvents: 0, recovery: 'passed', sourceRollback: 'passed' }));
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
