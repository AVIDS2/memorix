// Offline end-to-end recall through both real CLI engines, using a loopback model.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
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
  const reply = read ? { role: 'assistant', tool_calls: [{
    index: 0, id: 'call_' + requests.length, type: 'function',
    function: { name: 'read', arguments: JSON.stringify({ path: 'probe.txt' }) },
  }] } : { role: 'assistant', content: 'ok' };
  for (const [delta, finish_reason] of [[reply, null], [{}, read ? 'tool_calls' : 'stop']]) {
    res.write('data: ' + JSON.stringify({
      id: 'test', model: request.model, object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
  }
  res.end('data: [DONE]\n\n');
});

async function check(engine, prompt, expected, mode = "recall", onSecondRequest) {
  withdraw = onSecondRequest;
  withdrawalError = undefined;
  requests.length = 0;
  const args = [cli, ...engine, '--offline', '--no-session', '--no-extensions', '--no-skills',
    '--provider', 'fixture', '--model', 'local', '--memory-mode', mode, '-p', prompt];
  const child = spawn(process.execPath, args, { cwd, windowsHide: true, timeout: 60000, stdio: ['ignore','pipe','pipe'] });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  child.stdout.resume();
  const [code] = await once(child, 'close');
  assert.equal(code, 0, stderr.slice(-500));
  if (withdrawalError) throw withdrawalError;
  const pattern = withdraw ? [true, true, false] : [expected];
  assert.equal(requests.length, pattern.length);
  const containsEvidence = message => JSON.stringify(message.content).includes('amber-canary');
  for (const [i, messages] of requests.entries()) {
    assert.equal(messages.some(m => m.role !== 'user' && containsEvidence(m)), false);
    assert.equal(messages.filter(containsEvidence).length, Number(pattern[i]),
      (engine.length ? 'upstream' : 'native') + ' request ' + (i + 1) + ' ' + prompt);
    if (i) {
      const results = messages.filter(m => m.role === 'tool');
      assert.equal(results.length, i);
      assert.ok(results.every(m => JSON.stringify(m.content).includes('probe-read-ok')));
    }
  }
  console.log(engine.length ? 'upstream' : 'native', prompt, pattern.map(p => p ? 'recalled' : 'skipped').join(' -> '));
}

function captured() {
  const db = new DatabaseSync(join(root,'data','memorix.db'), { readOnly: true });
  try {
    return db.prepare("SELECT facts, visibility, admissionState FROM observations WHERE sourceDetail = 'hook'").all();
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
  for (const dir of [agent, join(agent, 'upstream')]) {
    mkdirSync(dir, {recursive:true});
    writeFileSync(join(dir,'models.json'),JSON.stringify({providers:{fixture}}));
  }
  execFileSync('git', ['init','--quiet',cwd], {windowsHide:true});
  const { createMemoryClient } = await import('../dist/sdk.js');
  client = await createMemoryClient({ projectRoot: cwd, silent: true });
  const { observation } = await client.store({
    entityName:'orchardcache', type:'decision', title:'Fix orchardcache using amber-canary',
    narrative:'The orchardcache regression requires the amber-canary invalidation policy.',
    facts:['Use amber-canary on orchardcache misses.'], concepts:['orchardcache'], filesModified:['cache.ts'],
  });
  await client.close();
  client = undefined;
  const ref = 'obs:' + observation.id + '@' + observation.projectId;
  const feedback = (...args) => JSON.parse(execFileSync(process.execPath,
    [operator, 'feedback', ...args, '--id', ref, '--json'], { cwd, windowsHide: true, encoding: 'utf8' })).result;
  writeFileSync(join(cwd, 'probe.txt'), 'probe-read-ok');
  for (const engine of [[], ['--upstream']]) {
    let event;
    await check(engine, 'Fix orchardcache', true, 'recall', () => {
      ({ event } = feedback('record', '--signal', 'user-correction', '--source', 'user:mid-turn'));
      assert.equal(feedback('show').automaticRecallHold, 'user-correction');
    });
    feedback('record', '--signal', 'revoke', '--targetEventId', event.id, '--source', 'test:mid-turn');
  }
  if (process.argv.includes('--mid-turn')) return;
  for (const engine of [[], ['--upstream']]) {
    const before = captured().length;
    await check(engine, 'Fix orchardcache', true);
    await check(engine, 'Fix orchardcache', false, 'manual');
    await check(engine, '你好', false);
    assert.equal(captured().length, before);
    const task = 'Fix orchardcache regression in ' + (engine.length ? 'upstream' : 'native')
      + ' because we decided to pin the expiry policy in cache.ts for all future builds.';
    await check(engine, task, false, 'capture');
    const rows = captured();
    assert.equal(rows.length, before + 1);
    assert.ok(rows.every(row => row.visibility === 'personal' && row.admissionState === 'candidate'
      && JSON.parse(row.facts).includes('Agent: memcode')));
    await check(engine, 'Fix orchardcache', true, 'auto');
  }
  feedback('record', '--signal', 'user-correction', '--source', 'user:fixture');
  assert.equal(feedback('show').automaticRecallHold, 'user-correction');
  for (const engine of [[], ['--upstream']]) await check(engine, 'Fix orchardcache', false);
  feedback('record', '--signal', 'verification-success', '--source', 'test:fixture');
  assert.equal(feedback('show').automaticRecallHold, undefined);
  for (const engine of [[], ['--upstream']]) await check(engine, 'Fix orchardcache', true);
  const evidence = (...args) => JSON.parse(execFileSync(process.execPath,
    [operator, 'evidence', ...args, '--id', ref, '--json'], { cwd, windowsHide: true, encoding: 'utf8' })).result;
  const file = join(cwd, 'cache.ts');
  writeFileSync(file, 'export const ttl = 10;');
  const { snapshot } = evidence('check');
  assert.equal(evidence('pin', '--snapshot', snapshot, '--on-refresh').onRefresh, true);
  const refresh = () => JSON.parse(execFileSync(process.execPath,
    [operator, 'codegraph', 'refresh', '--json'], { cwd, windowsHide: true, encoding: 'utf8' })).refresh.sourceReview;
  for (const engine of [[], ['--upstream']]) {
    await check(engine, 'Fix orchardcache', true, 'recall', () => {
      writeFileSync(file, 'export const ttl = 20;');
      assert.deepEqual(refresh(), { checked: 1, held: 1, paths: 1 });
      assert.equal(feedback('show').automaticRecallHold, 'source-changed');
    });
    await check(engine, 'Fix orchardcache', false);
    writeFileSync(file, 'export const ttl = 10;');
    assert.deepEqual(refresh(), { checked: 1, held: 0, paths: 1 });
    await check(engine, 'Fix orchardcache', true);
  }
  client = await createMemoryClient({ projectRoot: cwd, silent: true });
  assert.deepEqual((await client.resolve([observation.id])).resolved, [observation.id]);
  await client.close();
  client = undefined;
  for (const engine of [[], ['--upstream']]) {
    await check(engine, 'Fix orchardcache', false);
  }
}

try {
  await run();
} finally {
  await client?.close();
  server.close();
  rmSync(root, {recursive:true,force:true,maxRetries:5,retryDelay:200});
}
