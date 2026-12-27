// Offline end-to-end recall through the Memcode fork, using a loopback model.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'memorix-turn-'));
const cwd = join(root, 'workspace');
const agent = join(root, 'agent');
const cli = fileURLToPath(new URL('../dist/cli/memcode.js', import.meta.url));
const operator = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
Object.assign(process.env, {
  HOME: root, USERPROFILE: root, MEMORIX_DATA_DIR: join(root, 'data'),
  MEMCODE_CODING_AGENT_DIR: agent, MEMCODE_OFFLINE: '1', PI_OFFLINE: '1',
  MEMORIX_EMBEDDING: 'off', MEMORIX_MEMCODE_ENGINE: 'bundled',
});
const requests = [];
let handoff;
let lookupTool = 'memorix_graph_context';
let withdraw;
let withdrawalError;
const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const request = JSON.parse(body);
  requests.push(request.messages);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  // Execute two real Pi reads. Withdraw the observation from a separate CLI
  // after the first read, while the same turn and session are still active.
  const read = withdraw && requests.length <= 2;
  if (read && requests.length === 2) {
    try { withdraw(); } catch (error) { withdrawalError = error; }
  }
  const lookup = handoff && requests.length === 1;
  const reply = read || lookup ? { role: 'assistant', tool_calls: [{
    index: 0, id: 'call_' + requests.length, type: 'function',
    function: lookup
      ? { name: lookupTool, arguments: JSON.stringify(handoff) }
      : { name: 'read', arguments: JSON.stringify({ path: 'probe.txt' }) },
  }] } : { role: 'assistant', content: 'ok' };
  for (const [delta, finish_reason] of [[reply, null], [{}, read || lookup ? 'tool_calls' : 'stop']]) {
    res.write('data: ' + JSON.stringify({
      id: 'test', model: request.model, object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
  }
  res.end('data: [DONE]\n\n');
});

async function request(prompt, mode) {
  withdrawalError = undefined;
  requests.length = 0;
  const args = [cli, '--offline', '--no-session', '--no-extensions', '--no-skills',
    '--provider', 'fixture', '--model', 'local', '--memory-mode', mode, '-p', prompt];
  const child = spawn(process.execPath, args, { cwd, windowsHide: true, timeout: 60000, stdio: ['ignore','pipe','pipe'] });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  child.stdout.resume();
  const [code] = await once(child, 'close');
  assert.equal(code, 0, stderr.slice(-500));
  if (withdrawalError) throw withdrawalError;
}

async function check(prompt, expected, mode = "recall", onSecondRequest) {
  withdraw = onSecondRequest;
  await request(prompt, mode);
  const pattern = withdraw ? [true, true, false] : [expected];
  assert.equal(requests.length, pattern.length);
  const containsEvidence = message => JSON.stringify(message.content).includes('amber-canary');
  for (const [i, messages] of requests.entries()) {
    assert.equal(messages.some(m => m.role !== 'user' && containsEvidence(m)), false);
    assert.equal(messages.filter(containsEvidence).length, Number(pattern[i]),
      'native' + ' request ' + (i + 1) + ' ' + prompt);
    if (i) {
      const results = messages.filter(m => m.role === 'tool');
      assert.equal(results.length, i);
      assert.ok(results.every(m => JSON.stringify(m.content).includes('probe-read-ok')));
    }
  }
  console.log('native', prompt, pattern.map(p => p ? 'recalled' : 'skipped').join(' -> '));
}

async function checkLocalRepair() {
  const invoke = (args, input) => JSON.parse(execFileSync(process.execPath, [operator, ...args, '--json'],
    { cwd, input, windowsHide: true, encoding: 'utf8' }));
  const local = action => ['memory', 'local', action, 'z7'];
  invoke(local('set'), 'amber-canary at 192.0.2.55');
  await check('连一下 Z7', true);
  await check('连一下 Z7', false, 'manual');
  await check('Skip memory, connect Z7', false);
  writeFileSync(join(cwd, 'probe.txt'), 'probe-read-ok');
  await check('ssh z7', true, 'recall', () => invoke(local('revoke')));
  await check('ssh z7', false);
  invoke(['memory', 'local', 'set', '周会'], 'amber-canary / room 207');
  await check('周会的会议室在哪？', true, 'auto');
  await check('旧周会的会议室在哪？', false, 'auto');
  invoke(['memory', 'local', 'forget', '周会']);
  await check('周会的会议室在哪？', false, 'auto');
  invoke(['memory', 'local', 'auto', 'on']);
  await request('My Orion exports always go to /data/amber-canary.', 'auto');
  await check('Where do Orion exports go?', true, 'recall');
  await request('My Orion exports now go to /media/revised.', 'auto');
  await check('Where do Orion exports go?', false, 'recall');
  assert.match(JSON.stringify(requests[0]), /media\/revised/);
  invoke(['memory', 'local', 'auto', 'off']);
  await check('Where do Orion exports go?', false, 'recall');
  assert.doesNotMatch(JSON.stringify(requests[0]), /media\/revised/);
  const before = { id: 'r1', suite: 'tests/queue.spec.js', passed: 0, failed: 1, exit: 1 };
  const after = { ...before, id: 'r2', passed: 1, failed: 0, exit: 0 };
  const receipt = JSON.stringify({
    symbol: 'WrappedQueue', title: 'Queue rollover', lesson: 'Check amber-canary offsets.', before, after,
  });
  const { id } = invoke(['memory', 'learn'], receipt);
  assert.equal(invoke(['memory', 'learn'], receipt).experience.checks, 1);
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ private: true, scripts: { test: 'node fixture.cjs' } }));
  writeFileSync(join(cwd, 'fixture.cjs'), 'console.error("FAIL tests/queue.spec.js"); process.exitCode = 1;');
  lookupTool = 'bash';
  handoff = { command: 'npm test' };
  for (const expected of [true, false]) {
    await request('Reproduce the test failure', 'recall');
    assert.equal(requests.length, 2);
    const tools = JSON.stringify(requests[1].filter(m => m.role === 'tool'));
    assert.match(tools, /FAIL tests\/queue.spec.js/);
    assert.equal(tools.includes('amber-canary'), expected);
    if (expected) invoke(['feedback', 'record', '--id', id, '--signal', 'verification-failure', '--source', 'r3']);
  }
  assert.equal(invoke(['memory', 'learn'], receipt).experience.hold, 'verification-failure');
  const pytest = 'tests/test_structures.py';
  invoke(['memory', 'learn'], JSON.stringify({ ...JSON.parse(receipt),
    before: { ...before, id: 'py-red', suite: pytest }, after: { ...after, id: 'py-green', suite: pytest } }));
  for (const [name, expected] of [['test_date_format', false], ['test_wrapped_queue', true]]) {
    const line = 'FAILED ' + pytest + '::' + name;
    writeFileSync(join(cwd, 'fixture.cjs'), 'console.error(' + JSON.stringify(line) + '); process.exitCode = 1;');
    await request('Reproduce the test failure', 'recall');
    assert.equal(requests.length, 2);
    const tools = JSON.stringify(requests[1].filter(m => m.role === 'tool'));
    assert.ok(tools.includes(line));
    assert.equal(tools.includes('amber-canary'), expected);
  }
  console.log('Native failed-suite recall and withdrawal passed.');
}

async function checkTransfer(client) {
  const ids = [];
  const record = (id, signal, source) => JSON.parse(execFileSync(process.execPath, [operator, 'feedback', 'record',
    '--id', String(id), '--signal', signal, '--source', source, '--json'], { cwd, windowsHide: true, encoding: 'utf8' }));
  for (const name of ['billing', 'shipping']) {
    const { observation } = await client.store({ type: 'problem-solution', entityName: name,
      title: name + ' pool recovery', narrative: 'Redis timeout in ' + name, concepts: ['Redis', 'timeout'],
      facts: ['Cause: pool exhaustion', 'Step: Check amber-canary before restarting ' + name,
        'Avoid: Increasing timeouts alone', 'Verify: Recheck pool usage'], filesModified: [name + '.ts'] });
    ids.push(observation.id);
  }
  await client.close();
  for (const id of ids) record(id, 'verification-success', 'test:run-' + id);
  writeFileSync(join(cwd, 'probe.txt'), 'probe-read-ok');
  const query = 'Fix Redis timeout in checkout.ts';
  const prompt = 'Reuse past fixes. ' + query;
  await check(prompt, true);
  const first = JSON.stringify(requests[0]);
  assert.match(first, /pool exhaustion/);
  assert.match(first, /Increasing timeouts alone/);
  assert.match(first, /Recheck pool usage/);
  assert.match(first, /Check amber-canary before restarting <target>/);
  assert.doesNotMatch(first, /billing|shipping/);
  await check('复用经验修复 Redis timeout on Windows', false);
  await check(prompt, false, 'manual');
  lookupTool = 'memorix_search';
  handoff = { query, transfer: true };
  await request('Check for previous methods', 'manual');
  const reply = JSON.stringify(requests[1].find(message => message.role === 'tool').content);
  assert.match(reply, /Check amber-canary before restarting <target>/);
  assert.doesNotMatch(reply, /billing|shipping/);
  handoff = undefined;
  await check(prompt, true, 'recall', () => record(ids[0], 'user-correction', 'user:review'));
  await check(prompt, false);
  assert.equal(captured().length, 0);
  console.log('Memcode transfer: shared method only, mismatched conditions withheld, revoked mid-turn.');
}

async function checkExperience(ref, feedback) {
  const child = spawn(process.execPath, [cli, '--offline', '--mode', 'rpc', '--memory-mode', 'manual',
    '--no-session', '--no-extensions', '--no-skills', '--provider', 'fixture', '--model', 'local'],
    { cwd, windowsHide: true, timeout: 90000, stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const responses = lines[Symbol.asyncIterator]();
  let serial = 0;
  async function review(command, expected) {
    const id = String(++serial);
    child.stdin.write(JSON.stringify({ id, type: 'prompt', message: '/memory review ' + ref + ' ' + command }) + '\n');
    let notified = false;
    let acknowledged = false;
    while (!notified || !acknowledged) {
      const { value, done } = await responses.next();
      assert.ok(!done, 'RPC stopped during ' + command);
      const event = JSON.parse(value);
      if (event.method === 'notify') {
        if (event.notifyType === 'error') assert.fail(event.message);
        if (event.message?.includes('Memory #')) {
          assert.match(event.message, expected);
          notified = true;
        }
      }
      if (event.id === id) {
        assert.equal(event.success, true, event.error);
        acknowledged = true;
      }
    }
  }
  try {
    await review('pass test:a', /verified .*distinct checks: 1/);
    await review('pass test:a', /Ignored repeat reports: 1/);
    await review('pass test:b', /reinforced .*distinct checks: 2/);
    assert.equal(feedback('show').weight, 1.5);
    await review('fail test:c', /Recall paused: verification-failure/);
    await review('pass test:a', /Recall paused: verification-failure/);
    await check('Fix orchardcache', false);
    await review('pass test:d', /verified .*distinct checks: 1/);
    const recovered = feedback('show');
    assert.equal(recovered.weight, 1.25);
    await check('Fix orchardcache', true);
    await review('undo ' + recovered.audit.at(-1).id, /Recall paused: verification-failure/);
    await check('Fix orchardcache', false);
    assert.equal(captured().length, 0);
    console.log('Memcode review: duplicate ignored, reinforced, held, rechecked, undone; no automatic writes');
  } finally {
    child.stdin.end();
    await closed;
    lines.close();
  }
  assert.equal(child.exitCode, 0);
}

async function checkGraph(feedback) {
  for (const signal of ['user-correction', 'verification-success']) {
    feedback('record', '--signal', signal, '--source', 'test:graph');
    {
      for (const name of ['memorix_graph_context', 'memorix_search']) {
        lookupTool = name;
        handoff = { query: name === 'memorix_search' ? '我们有哪些记忆' : 'orchardcache' };
        await request('Check the memory overview', 'manual');
        assert.equal(requests.length, 2);
        const tools = requests[1].filter(m => m.role === 'tool');
        assert.equal(tools.length, 1);
        const text = JSON.stringify(tools[0].content);
        assert.match(text, /Memory Context Packet/);
        assert.equal(text.includes('amber-canary'), signal === 'verification-success', name);
      }
    }
  }
  assert.equal(captured().length, 0);
  console.log(JSON.stringify({ engine: 'memcode', model: 'loopback', graphReads: 4,
    correction: 'withheld', verified: 'restored', captures: 0 }));
}

// A separate CLI writes the verification. The only handoff to Pi is its task ID
// and conditions. The loopback provider asks for one explicit, read-only tool call.
async function checkHandoff(ref) {
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [operator, ...args, '--json'],
    { cwd, windowsHide: true, encoding: 'utf8', timeout: 45000 }));
  const before = captured();
  const { taskId } = run('continuity', 'start', '--task', 'Verify orchardcache');
  const file = join(cwd, 'cache.ts');
  writeFileSync(file, 'export const ttl = 1;');
  const evidence = action => run('evidence', action, '--id', ref).result;
  run('evidence', 'pin', '--id', ref, '--snapshot', evidence('check').snapshot);
  const conditions = 'windows-node24-fixture';
  const record = (status, text) => run('continuity', 'record', '--task-id', taskId,
    '--kind', 'verification', '--verification-id', 'ttl', '--conditions', conditions,
    '--source', ref, '--verification-status', status, '--content', text);
  const first = record('failed', 'TTL_FAILURE_SENTINEL');
  const read = async (label, status, check) => {
    handoff = { query: 'Resume the TTL check', taskId, conditions: label };
    await request('Read the supplied handoff', 'manual');
    assert.equal(requests.length, 2);
    assert.doesNotMatch(JSON.stringify(requests[0]), /TTL_[A-Z]+_SENTINEL|amber-canary/);
    const tools = requests[1].filter(m => m.role === 'tool');
    assert.equal(tools.length, 1);
    const content = tools[0].content;
    const text = typeof content === 'string' ? content : content.map(part => part.text).join('\n');
    assert.doesNotMatch(text, /amber-canary|eventKey|sourceBinding/);
    const [, summary, latest] = text.split('\n');
    const task = JSON.parse(summary);
    assert.equal(task.status, status);
    assert.deepEqual(task.verification, {
      passed: 0, failed: 0, pending: 0, attempted: 0, skipped: 0, environmentBlocked: 0, [check]: 1,
    });
    const report = JSON.parse(latest);
    assert.equal(report.status, check);
    assert.equal(report.recoveredFrom, check === 'passed' ? first.event.id : undefined);
    return text;
  };
  {
    const other = await read('another-environment', 'open', 'pending');
    assert.doesNotMatch(other, /TTL_FAILURE_SENTINEL/);
    assert.match(await read(conditions, 'open', 'failed'), /TTL_FAILURE_SENTINEL/);
  }
  record('passed', 'TTL_PASS_SENTINEL');
  run('continuity', 'close', '--task-id', taskId, '--conditions', conditions, '--status', 'completed',
    '--source', ref, '--content', 'TTL_CLOSE_SENTINEL');
  {
    const recovered = await read(conditions, 'completed', 'passed');
    assert.match(recovered, /TTL_PASS_SENTINEL/);
    assert.match(recovered, /TTL_CLOSE_SENTINEL/);
    assert.doesNotMatch(recovered, /TTL_FAILURE_SENTINEL/);
  }
  writeFileSync(file, 'export const ttl = 2;');
  assert.equal(evidence('check').status, 'changed');
  {
    const expired = await read(conditions, 'open', 'pending');
    assert.doesNotMatch(expired, /TTL_[A-Z]+_SENTINEL/);
  }
  assert.equal(run('continuity', 'show', '--task-id', taskId).ledger.events.length, 4);
  assert.deepEqual(captured(), before);
  console.log(JSON.stringify({ engine: 'memcode', model: 'loopback', handoffReads: 4,
    mismatched: 'pending', recovery: 'passed', changed: 'pending', extraEvents: 0, extraCaptures: 0 }));
}

function captured() {
  const db = new DatabaseSync(join(root,'data','memorix.db'), { readOnly: true });
  try {
    return db.prepare("SELECT facts, visibility, admissionState, admissionReason FROM observations WHERE sourceDetail = 'hook'").all();
  } finally {
    db.close();
  }
}

let client;
async function run() {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const fixture = {
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    api: 'openai-completions', apiKey: 'local', models: [{ id: 'local' }],
  };
  {
    const dir = agent;
    mkdirSync(dir, {recursive:true});
    writeFileSync(join(dir,'models.json'),JSON.stringify({providers:{fixture}}));
  }
  execFileSync('git', ['init','--quiet',cwd], {windowsHide:true});
  if (process.argv.includes('--local-repair')) return checkLocalRepair();
  const { createMemoryClient } = await import('../dist/sdk.js');
  client = await createMemoryClient({ projectRoot: cwd, silent: true });
  if (process.argv.includes('--transfer')) {
    const fixtureClient = client;
    client = undefined;
    return checkTransfer(fixtureClient);
  }
  const { observation } = await client.store({
    entityName:'orchardcache', type:'decision', title:'Fix orchardcache using amber-canary',
    narrative:'The orchardcache regression requires the amber-canary invalidation policy.',
    facts:['Use amber-canary on orchardcache misses.'], concepts:['orchardcache'], filesModified:['cache.ts'],
  });
  await client.close();
  client = undefined;
  const ref = 'obs:' + observation.id + '@' + observation.projectId;
  if (process.argv.includes('--topic')) {
    const topicKey = 'env/LAB_CACHE';
    const run = (...args) => JSON.parse(execFileSync(process.execPath, [operator, 'memory', ...args, '--json'],
      { cwd, windowsHide: true, encoding: 'utf8', timeout: 45000 }));
    const initial = run('store', '--topic-key', topicKey, '--text', 'Use scratch volume LAB_ONE').observation;
    const ask = async (name, args) => {
      lookupTool = name;
      handoff = args;
      await request('Inspect the named project setting', 'manual');
      assert.equal(requests.length, 2);
      assert.doesNotMatch(JSON.stringify(requests[0]), /LAB_ONE|LAB_TWO/);
      const tools = requests[1].filter(m => m.role === 'tool');
      assert.equal(tools.length, 1);
      return JSON.stringify(tools[0].content);
    };
    assert.match(await ask('memorix_detail', { topicKey }), /LAB_ONE/);
    assert.match(await ask('memorix_store', {
      entityName: 'environment', type: 'decision', topicKey,
      title: 'Cache volume', narrative: 'Use scratch volume LAB_TWO',
    }), /Updated observation/);
    const next = run('detail', '--topic-key', topicKey).documents[0];
    assert.equal(next.observationId, initial.id);
    assert.equal(next.revisionCount, 2);
    assert.equal(next.narrative, 'Use scratch volume LAB_TWO');
    run('resolve', '--id', String(initial.id));
    assert.match(await ask('memorix_detail', { topicKey }), /No readable active memory/);
    console.log('Verified manual topic lookup, update and retirement across CLI and Memcode.');
    return;
  }
  if (process.argv.includes('--handoff')) return checkHandoff(ref);
  const feedback = (...args) => JSON.parse(execFileSync(process.execPath,
    [operator, 'feedback', ...args, '--id', ref, '--json'], { cwd, windowsHide: true, encoding: 'utf8' })).result;
  if (process.argv.includes('--experience')) return checkExperience(ref, feedback);
  if (process.argv.includes('--graph')) return checkGraph(feedback);
  if (process.argv.includes('--formation')) {
    const src = join(cwd, 'cache.ts');
    writeFileSync(src, 'export function verifyOrchardCache() { return true; }');
    {
      const label = 'native';
      await check('Should we remove verifyOrchardCache from cache.ts in ' + label + ' because it might be slow?', false, 'capture');
      await check('We decided to keep verifyOrchardCache in cache.ts for ' + label + ' because it validates the cache.', false, 'capture');
    }
    execFileSync(process.execPath, [operator, 'codegraph', 'refresh', '--json'], { cwd, windowsHide: true });
    const result = execFileSync(process.execPath, [fileURLToPath(new URL('../dist/maintenance-runner.js', import.meta.url))], {
      cwd, windowsHide: true, encoding: 'utf8', input: JSON.stringify({
        job: { id: 'formation', projectId: observation.projectId, kind: 'observation-qualify', payload: {} },
        projectRoot: cwd, dataDir: join(root, 'data'),
      }),
    });
    assert.ok(result.includes('__MEMORIX_MAINTENANCE_RESULT__{"action":"complete"}'), result);
    const rows = captured();
    assert.equal(rows.length, 2);
    const db = new DatabaseSync(join(root, 'data', 'memorix.db'), { readOnly: true });
    try {
      // A missing binding would make this a trivial pass even on the old policy.
      const { matched } = db.prepare(`SELECT COUNT(DISTINCT o.id) AS matched FROM observations o
        JOIN observation_code_refs r ON r.projectId = o.projectId AND r.observationId = o.id
        WHERE o.sourceDetail = 'hook' AND r.status = 'current'`).get();
      assert.equal(matched, rows.length);
    } finally {
      db.close();
    }
    assert.equal(rows.filter(row => row.admissionReason.includes('proposal')).length, 1);
    assert.equal(rows.filter(row => row.admissionReason.includes('user-stated decision')).length, 1);
    assert.ok(rows.every(row => row.visibility === 'personal' && row.admissionState === 'candidate'));
    console.log(JSON.stringify({ engine: 'memcode', model: 'loopback', proposals: 1, decisions: 1,
      privateAfterScan: rows.length }));
    return;
  }
  writeFileSync(join(cwd, 'probe.txt'), 'probe-read-ok');
  {
    let event;
    await check('Fix orchardcache', true, 'recall', () => {
      ({ event } = feedback('record', '--signal', 'user-correction', '--source', 'user:mid-turn'));
      assert.equal(feedback('show').automaticRecallHold, 'user-correction');
    });
    feedback('record', '--signal', 'revoke', '--targetEventId', event.id, '--source', 'test:mid-turn');
  }
  if (process.argv.includes('--mid-turn')) return;
  {
    const before = captured().length;
    await check('Fix orchardcache', true);
    await check('Fix lunarqueue regression', false);
    await check('Fix orchardcache in billing.ts', false);
    await check('Fix orchardcache in cache.ts', true);
    await check('Fix orchardcache', false, 'manual');
    await check('你好', false);
    assert.equal(captured().length, before);
    const task = 'Fix orchardcache regression in ' + 'native'
      + ' because we decided to pin the expiry policy in cache.ts for all future builds.';
    await check(task, false, 'capture');
    const rows = captured();
    assert.equal(rows.length, before + 1);
    assert.ok(rows.every(row => row.visibility === 'personal' && row.admissionState === 'candidate'
      && JSON.parse(row.facts).includes('Agent: memcode')));
    await check('Fix orchardcache', true, 'auto');
  }
  feedback('record', '--signal', 'user-correction', '--source', 'user:fixture');
  assert.equal(feedback('show').automaticRecallHold, 'user-correction');
  await check('Fix orchardcache', false);
  feedback('record', '--signal', 'verification-success', '--source', 'test:fixture');
  assert.equal(feedback('show').automaticRecallHold, undefined);
  await check('Fix orchardcache', true);
  const evidence = (...args) => JSON.parse(execFileSync(process.execPath,
    [operator, 'evidence', ...args, '--id', ref, '--json'], { cwd, windowsHide: true, encoding: 'utf8' })).result;
  const file = join(cwd, 'cache.ts');
  writeFileSync(file, 'export const ttl = 10;');
  const { snapshot } = evidence('check');
  assert.equal(evidence('pin', '--snapshot', snapshot, '--on-refresh').onRefresh, true);
  const refresh = () => JSON.parse(execFileSync(process.execPath,
    [operator, 'codegraph', 'refresh', '--json'], { cwd, windowsHide: true, encoding: 'utf8' })).refresh.sourceReview;
  {
    await check('Fix orchardcache', true, 'recall', () => {
      writeFileSync(file, 'export const ttl = 20;');
      assert.deepEqual(refresh(), { checked: 1, held: 1, paths: 1 });
      assert.equal(feedback('show').automaticRecallHold, 'source-changed');
    });
    await check('Fix orchardcache', false);
    writeFileSync(file, 'export const ttl = 10;');
    assert.deepEqual(refresh(), { checked: 1, held: 0, paths: 1 });
    await check('Fix orchardcache', true);
  }
  client = await createMemoryClient({ projectRoot: cwd, silent: true });
  assert.deepEqual((await client.resolve([observation.id])).resolved, [observation.id]);
  await client.close();
  client = undefined;
  {
    await check('Fix orchardcache', false);
  }
}

try {
  await run();
} finally {
  await client?.close();
  server.close();
  rmSync(root, {recursive:true,force:true,maxRetries:5,retryDelay:200});
}
