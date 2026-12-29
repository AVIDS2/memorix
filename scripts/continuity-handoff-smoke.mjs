// Local transport test. No external model, credentials, hidden tests or project commands.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const base = 'b63fdc365323594ad7d379c3c7770e55caac33f8'; // AVIDS2/memorix v2.2.0
const repo = fileURLToPath(new URL('../', import.meta.url));
const cli = process.argv.includes('--installed')
  ? join(process.cwd(), 'node_modules', process.argv.includes('--split') ? '@memorix/runtime' : 'memorix', 'dist/cli/index.js')
  : join(repo, 'dist/cli/index.js');
const root = mkdtempSync(join(tmpdir(), 'memorix-handoff-'));
const cwd = join(root, 'checkout');
const env = { HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root,
  MEMORIX_DATA_DIR: join(root, 'data'), MEMORIX_EMBEDDING: 'off', MEMORIX_AUTO_UPDATE: 'off', GIT_CONFIG_NOSYSTEM: '1',
  NO_COLOR: '1', __MEMORIX_HEAP: '1' };
for (const key of ['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC']) {
  if (process.env[key]) env[key] = process.env[key];
}
const options = { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 45_000 };
const run = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args, '--json'], options));

// A stdio worker stops polling on EOF but retains its current lease until the
// isolated runner finishes. Never kill a graph writer just because stdin closed.
const graphDrains = [];
function graphJob(pid, id) {
  const file = join(env.MEMORIX_DATA_DIR, 'memorix.db');
  if (!existsSync(file)) return;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return id
      ? db.prepare('SELECT status, lease_owner, attempts, graph_stop_requested FROM maintenance_jobs WHERE id = ?').get(id)
      : db.prepare(`
        SELECT id FROM maintenance_jobs WHERE kind = 'codegraph-refresh' AND status = 'running'
          AND lease_owner LIKE ? AND lease_expires_at > ?
      `).get('memorix-' + pid + '-%', Date.now());
  } finally {
    db.close();
  }
}

async function withMcpClient(test, mode = 'lite', args = ['serve', '--cwd', cwd, '--mode', mode]) {
  const child = spawn(process.execPath, [cli, ...args], {
    ...options, timeout: 0, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  // Bound each round trip and shutdown independently. Time spent running
  // synchronous CLI probes between requests is already bounded by execFileSync.
  let expired, draining;
  let closingAt;
  const deadline = (stage, ms) => setTimeout(() => {
    expired = stage;
    child.kill();
  }, ms);
  let id = 0;
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  async function request(method, params) {
    const stage = [params.name ?? method, params.arguments?.action].filter(Boolean).join('/');
    const timer = deadline(stage, 45_000);
    try {
      send({ id: ++id, method, params });
      for (;;) {
        const { done, value } = await lines.next();
        assert.ok(!done, expired ? 'MCP timeout during ' + expired : 'MCP closed during ' + stage);
        const message = JSON.parse(value);
        if (message.id !== id) continue;
        assert.equal(message.error, undefined, message.error?.message);
        return message.result;
      }
    } finally {
      clearTimeout(timer);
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
      if (name === 'memorix_session_start') return response.structuredContent?.binding;
      if (name === 'memorix_project_context' && args.format === 'prompt') return text;
      return ['memorix_store', 'memorix_detail', 'memorix_context_pack', 'memorix_graph_context', 'memorix_search'].includes(name) ? text : JSON.parse(text);
    }, child.pid);
  } finally {
    closingAt = Date.now();
    child.stdin.end();
    draining = graphJob(child.pid);
    const timer = draining ? deadline('graph drain', 315_000) : deadline('shutdown', 15_000);
    try { await closed; } finally { clearTimeout(timer); }
  }
  // Preserve the original exception if the test itself failed.
  const [code, signal] = await closed;
  assert.equal(code, 0, 'MCP ' + mode + ' exit, signal=' + signal + ', timeout=' + (expired ?? 'none'));
  if (draining) {
    const job = graphJob(child.pid, draining.id);
    assert.equal(job?.lease_owner, null);
    assert.ok(['completed', 'pending'].includes(job.status), 'graph refresh did not finish or requeue');
    graphDrains.push({ status: job.status, elapsedMs: Date.now() - closingAt });
  }
}

async function claimReplay() {
  const title = 'HANDOFF_CLAIM_SENTINEL manifest validation';
  const task = 'manifest validation';
  await withMcpClient(call => call('memorix_store', {
    entityName: 'release policy', type: 'decision', title,
    narrative: 'Validate the manifest before running the release pipeline.',
    filesModified: ['package.json'],
    longTerm: { kind: 'procedural', scope: 'project', tags: ['manifest'] },
  }), 'full');
  const { id, projectId } = run('memory', 'recent').observations.find(item => item.title === title);
  const durable = () => run('memory', 'long-term', 'list', '--all').memories.filter(item => item.memory.title === title);
  const durableId = durable()[0].memory.id;
  assert.equal(run('memory', 'long-term', 'approve', '--id', durableId, '--reason', 'Checked temporary manifest').memory.state, 'approved');
  const { dataDir } = run('knowledge', 'status').workspace;
  const worker = join(repo, 'dist/maintenance-runner.js');
  const job = { id: 'derive', projectId, kind: 'claim-derive', payload: { observationId: id } };
  const input = JSON.stringify({ job, projectRoot: cwd, dataDir });
  for (let i = 0; i < 2; i++) {
    assert.match(execFileSync(process.execPath, [worker], { ...options, input }),
      /__MEMORIX_MAINTENANCE_RESULT__\{"action":"complete"/);
  }
  const list = () => run('knowledge', 'claims').claims.filter(item => item.objectValue === title);
  assert.equal(list().length, 1);
  const claimId = list()[0].id;
  const feedback = (...args) => run('feedback', 'record', '--id', String(id), '--source', 'handoff', ...args).result;
  await withMcpClient(async call => {
    const knowledge = (action, args = {}) => call('memorix_knowledge', { action, ...args });
    const context = () => call('memorix_project_context', { task, refresh: 'never', format: 'json' });
    const detail = async () => (await call('memorix_detail', {
      typedRefs: ['durable:' + durableId], purpose: 'Check the complete release procedure',
    })).durableMemory[0];
    assert.equal((await detail()).memory.id, durableId);
    assert.match(JSON.stringify((await context()).workset.alwaysOn), /HANDOFF_CLAIM_SENTINEL/);
    assert.match(JSON.stringify(await knowledge('status')), /HANDOFF_CLAIM_SENTINEL/);
    const pack = () => call('memorix_context_pack', { task, purpose: 'Check source withdrawal in the expanded context' });
    assert.match(await pack(), /HANDOFF_CLAIM_SENTINEL/);
    await knowledge('claim_review', { claimId, claimReviewState: 'approved', reviewDetail: 'Verified temporary fixture' });
    const [proposal] = (await knowledge('compile')).proposals;
    assert.match(readFileSync(proposal.proposalPath, 'utf8'), /HANDOFF_CLAIM_SENTINEL/);
    const { event } = feedback('--signal', 'user-correction');
    assert.equal(list().length, 0);
    assert.deepEqual(durable(), []);
    assert.match((await detail()).error, /not found/);
    for (const action of ['status', 'claim_list']) {
      assert.doesNotMatch(JSON.stringify(await knowledge(action)), /HANDOFF_CLAIM_SENTINEL/);
    }
    await assert.rejects(knowledge('claim_review', { claimId, claimReviewState: 'approved', reviewDetail: 'test' }), /not found/);
    assert.doesNotMatch(JSON.stringify(await context()), /HANDOFF_CLAIM_SENTINEL/);
    assert.doesNotMatch(await pack(), /HANDOFF_CLAIM_SENTINEL/);
    assert.doesNotMatch(JSON.stringify(run('codegraph', 'context-pack', '--task', task)), /HANDOFF_CLAIM_SENTINEL/);
    assert.deepEqual((await knowledge('status')).workspace.pendingProposals, []);
    await assert.rejects(knowledge('proposal_apply', { proposalId: proposal.id, allowManualOverwrite: true }), /evidence/i);
    assert.equal(existsSync(proposal.targetPath), false);
    feedback('--signal', 'revoke', '--targetEventId', event.id);
    assert.equal(list()[0].id, claimId);
    assert.equal(durable()[0].memory.id, durableId);
    assert.equal((await detail()).memory.state, 'approved');
    assert.equal((await knowledge('proposal_apply', { proposalId: proposal.id })).proposal.status, 'applied');
    assert.match(readFileSync(proposal.targetPath, 'utf8'), /HANDOFF_CLAIM_SENTINEL/);
    assert.match(JSON.stringify(await context()), /HANDOFF_CLAIM_SENTINEL/);
  }, 'full');
}

async function workflowReplay(conditions, privateId) {
  const task = 'Verify handoffmanifest';
  const workflowId = 'handoffmanifest';
  const directory = join(cwd, '.windsurf', 'workflows');
  mkdirSync(directory, { recursive: true });
  const source = join(directory, 'handoffmanifest.md');
  const body = [
    '---', 'id: handoffmanifest', 'title: Manifest validation', 'status: active',
    'triggers: [handoffmanifest]', 'allowedAgents: [codex]', '---',
    '## Check', '', 'Parse the manifest before signing off.',
  ].join('\n');
  writeFileSync(source, body, { flag: 'wx' });
  run('knowledge', 'init');
  run('knowledge', 'workflow', 'import');
  const command = (...args) => run('knowledge', 'workflow', ...args);
  const scope = ['--task', task, '--conditions', conditions, '--snapshot', base];
  const failure = command('run', '--id', workflowId, ...scope, '--outcome', 'failed', '--verdict', 'failed',
    '--failure', 'Wrong runtime. api_key=private-control-value');
  assert.doesNotMatch(JSON.stringify(failure), /private-control-value/);
  const select = () => command('select', ...scope).selections.find(row => row.workflow.id === workflowId);
  assert.equal(select().cautions.length, 1);
  const target = { task, conditions, startingSnapshotId: base };
  await withMcpClient(async call => {
    for (const action of ['sync', 'list']) {
      const report = await call('memorix_evidence', { action });
      assert.ok(report.cards.length > 0);
      assert.doesNotMatch(JSON.stringify(report), /PRIVATE_HANDOFF_SENTINEL/);
    }
    for (const action of ['get', 'events']) {
      await assert.rejects(call('memorix_evidence', { action, candidateId: String(privateId) }), /Evidence card not found/);
    }
    const selectMcp = async overrides => {
      const { selections } = await call('memorix_knowledge', { action: 'workflow_select', ...target, ...overrides });
      return selections.find(item => item.id === workflowId).cautions;
    };
    assert.deepEqual(await selectMcp({ conditions: 'different' }), []);
    assert.equal((await selectMcp({})).length, 1);
    await call('memorix_knowledge', { action: 'workflow_run', ...target, workflowId,
      outcome: 'passed', verificationVerdict: 'passed' });
    assert.deepEqual(await selectMcp({}), []);
    const preview = await call('memorix_knowledge', { action: 'workflow_preview', workflowId, agent: 'codex' });
    assert.equal(preview.review.recentRuns.length, 2);
    assert.equal(preview.review.exceptions[0].sourceRef, 'workflow-run:' + failure.result.id);
    assert.doesNotMatch(JSON.stringify(preview), /private-control-value/);
    assert.doesNotMatch(preview.content, /Wrong runtime/);
    assert.equal(existsSync(preview.targetPath), false);
  }, 'full');
  assert.deepEqual(select().cautions, []);
  const review = command('preview', '--id', workflowId, '--agent', 'codex').review;
  assert.equal(review.recentRuns.length, 2);
  assert.equal(review.exceptions.length, 1);
  assert.equal(readFileSync(source, 'utf8'), body);
}

async function checkGraphStop(switchProject) {
  const alternate = join(root, 'other');
  if (switchProject) {
    execFileSync('git', ['init', '--quiet', alternate], { ...options, cwd: root });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/AVIDS2/graph-switch-fixture.git'],
      { ...options, cwd: alternate });
    writeFileSync(join(alternate, 'other.ts'), 'export const other = true;');
  }
  const waitFor = async (read, timeout) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const result = read();
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('Timed out waiting for graph lease transition');
  };
  const counts = () => {
    const db = new DatabaseSync(join(env.MEMORIX_DATA_DIR, 'memorix.db'), { readOnly: true });
    try {
      const { files, snapshots } = db.prepare(`
        SELECT (SELECT COUNT(*) FROM code_files WHERE projectId = 'AVIDS2/memorix') AS files,
               (SELECT COUNT(*) FROM code_state_snapshots WHERE projectId = 'AVIDS2/memorix') AS snapshots
      `).get();
      return { files, snapshots };
    } finally { db.close(); }
  };
  let id;
  await withMcpClient(async (call, pid) => {
    await call('memorix_continuity', { action: 'list' });
    id = (await waitFor(() => graphJob(pid), 60_000)).id;
    // Leave time for the isolated process to enter the scan.
    await new Promise(resolve => setTimeout(resolve, 1_000));
    assert.equal(graphJob(pid, id).status, 'running');
    if (switchProject) {
      const binding = await call('memorix_session_start', { projectRoot: alternate, agent: 'codex' });
      assert.equal(binding?.projectId, 'AVIDS2/graph-switch-fixture');
      // Require the original job to yield while this transport is still open.
      await waitFor(() => graphJob(null, id).status === 'pending', 15_000);
      await call('memorix_continuity', { action: 'list' });
    }
  });
  const paused = graphJob(null, id);
  assert.equal(paused.status, 'pending');
  assert.equal(paused.attempts, 0);
  assert.equal(paused.lease_owner, null);
  assert.equal(paused.graph_stop_requested, 0);
  assert.deepEqual(counts(), { files: 0, snapshots: 0 });
  // Another real server must reclaim the same row without an explicit refresh.
  await withMcpClient(async (call, pid) => {
    await call('memorix_continuity', { action: 'list' });
    const next = await waitFor(() => graphJob(pid), 60_000);
    assert.equal(next.id, id);
    await waitFor(() => {
      const job = graphJob(pid, id);
      assert.ok(['running', 'completed'].includes(job.status), job.status);
      return job.status === 'completed';
    }, 315_000);
  });
  const done = graphJob(null, id);
  assert.equal(done.lease_owner, null);
  assert.equal(done.attempts, 1);
  const result = counts();
  assert.ok(result.files > 0 && result.snapshots === 1);
  console.log(JSON.stringify({ base, graphDrains, switchProject, resumed: true, ...result, model: null }));
}

async function checkUserPath() {
  execFileSync('git', ['init', '--quiet', cwd], { ...options, cwd: root });
  const query = '排查 Redis 超时';
  const lookup = (...args) => run('memory', 'transfer', '--query', query, ...args);
  const ids = ['billing', 'shipping'].map(name => String(run('memory', 'store', '--type', 'problem-solution',
    '--title', name + ' connection recovery', '--entity', name, '--text', 'Redis timeout in ' + name,
    '--concepts', 'Redis,timeout', '--facts', 'Cause: pool leases leaked,Step: Inspect ' + name +
      ' pool leases,Avoid: Raising the timeout alone,Verify: Run the saturation test').observation.id));
  assert.deepEqual(lookup().suggestions, []);
  await withMcpClient(async call => {
    for (const id of ids) await call('memorix_feedback', { action: 'record', candidateId: id,
      signal: 'verification-success', sourceRef: 'run:' + id });
    const result = lookup();
    if (process.argv.includes('--show-example')) console.log(result.formatted);
    assert.equal(result.phase, 'diagnose');
    assert.equal(result.suggestions[0]?.reportedCause, 'pool leases leaked');
    assert.deepEqual(result.suggestions[0].avoid, ['Raising the timeout alone']);
    assert.equal(await call('memorix_search', { query, transfer: true }), result.formatted);
    const small = lookup('--max-tokens', '16');
    assert.equal(small.reason, 'budget');
    assert.ok(small.tokens <= 16);
    assert.equal(await call('memorix_search', { query, transfer: true, maxTokens: 16 }), small.formatted);
    await call('memorix_feedback', { action: 'record', candidateId: ids[0],
      signal: 'verification-failure', sourceRef: 'run:failed' });
    assert.equal(lookup().reason, 'verification-failure');
  });
  const { outputPath, project } = run('transfer', 'export', '--out', 'snapshot.json');
  const other = join(root, 'other');
  execFileSync('git', ['init', '--quiet', other], { ...options, cwd: root });
  const clean = { ...options, cwd: other, env: { ...env, MEMORIX_DATA_DIR: join(root, 'restore') } };
  const restored = JSON.parse(execFileSync(process.execPath,
    [cli, 'transfer', 'import', '--file', outputPath, '--json'], clean));
  assert.equal(restored.result.observationsImported, 2);
  assert.equal(restored.sourceProjectId, project.id);
  assert.match(restored.scopeNotice, /original project/i);
  const recent = dir => execFileSync(process.execPath, [cli, 'memory', 'recent', '--json'], { ...clean, cwd: dir });
  assert.doesNotMatch(recent(other), /pool leases/);
  assert.match(recent(cwd), /billing/);
  console.log('User path: CLI write, MCP verify, bilingual reuse, budget, failure and isolated restore passed.');
}

async function checkTransfer() {
  execFileSync('git', ['init', '--quiet', cwd], { ...options, cwd: root });
  const query = 'Fix Redis timeout in checkout.ts';
  const ids = [];
  for (const name of ['billing', 'shipping']) {
    const { observation } = run('memory', 'store', '--type', 'problem-solution',
      '--title', name + ' connection recovery', '--entity', name, '--text', 'Redis timeout in ' + name,
      '--concepts', 'Redis,timeout', '--facts', 'Check pool leases before restarting ' + name);
    ids.push(String(observation.id));
    run('feedback', 'record', '--id', String(observation.id), '--signal', 'verification-success', '--source', 'run:' + name);
  }
  const database = new DatabaseSync(join(env.MEMORIX_DATA_DIR, 'memorix.db'));
  try {
    database.exec(`WITH RECURSIVE counter(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM counter WHERE i<10000)
      INSERT INTO observations(entityName,type,title,narrative,projectId,createdAt)
      SELECT 'other-'||i,'decision','irrelevant '||i,'other', (SELECT projectId FROM observations LIMIT 1),datetime('now') FROM counter`);
  } finally { database.close(); }
  const cliResult = () => run('memory', 'transfer', '--query', query);
  const first = cliResult();
  assert.equal(first.suggestions.length, 1);
  assert.equal(first.suggestions[0].method, 'Check pool leases before restarting <target>');
  assert.doesNotMatch(first.formatted, /billing|shipping/);
  await withMcpClient(async call => {
    const read = () => call('memorix_search', { transfer: true, query });
    assert.equal(await read(), first.formatted);
    const { event } = run('feedback', 'record', '--id', ids[0], '--signal', 'user-correction', '--source', 'review').result;
    assert.doesNotMatch(await read(), /pool leases/);
    await call('memorix_feedback', { action: 'record', candidateId: ids[0], signal: 'revoke',
      sourceRef: 'review:undo', targetEventId: event.id });
    assert.equal(cliResult().formatted, first.formatted);
    assert.equal(await read(), first.formatted);
  });
  const origin = join(root, 'owner-source');
  execFileSync('git', ['init', '--quiet', origin], { ...options, cwd: root });
  const personal = (...args) => JSON.parse(execFileSync(process.execPath,
    [cli, 'memory', 'long-term', ...args, '--json'], { ...options, cwd: origin }));
  const { memory } = personal('add', '--scope', 'user', '--portability', 'portable', '--kind', 'procedural',
    '--tags', 'SQLite,locking', '--applicability', 'SQLite locking', '--title', 'Operator review',
    '--text', 'Inspect open transactions before changing timeouts');
  const target = (...args) => run('memory', 'transfer', '--query', 'SQLite locking', ...args).suggestions;
  if (memory.state === 'candidate') personal('qualify', '--id', memory.id, '--reason', 'Operator checked the method');
  assert.deepEqual(target('--includePortable'), []);
  personal('approve', '--id', memory.id, '--reason', 'Operator approved cross-project use');
  assert.deepEqual(target(), []);
  assert.equal(target('--includePortable')[0]?.method, memory.content);
  personal('archive', '--id', memory.id, '--reason', 'Operator retired the method');
  assert.deepEqual(target('--includePortable'), []);
  console.log('Two projects: portable method visible only after approval and opt-in, withdrawn after archive.');
  console.log('Transfer: CLI and MCP agree across 10002 records, correction and undo.');
}

async function checkGraphPolicy() {
  execFileSync('git', ['init', '--quiet', cwd], { ...options, cwd: root });
  const query = 'orchardcache deployment';
  const { observation } = run('memory', 'store', '--type', 'decision', '--title', 'ORCHARD_SENTINEL ' + query,
    '--text', 'Check orchardcache deployment first.', '--entity', 'release', '--facts', 'Validate caches');
  const { id, projectId } = observation;
  run('evidence', 'sync');
  const db = new DatabaseSync(join(env.MEMORIX_DATA_DIR, 'memorix.db'));
  try {
    // Distinct entities keep startup consolidation from merging the synthetic rows.
    db.prepare(`WITH RECURSIVE counter(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM counter WHERE i<9999)
      INSERT INTO observations(entityName,type,title,narrative,projectId,createdAt)
      SELECT 'filler-'||i,'decision','unrelated '||i,'other deployment decision',?,datetime('now') FROM counter`).run(projectId);
    db.prepare(`INSERT INTO observations(entityName,type,title,narrative,projectId,createdAt,relatedEntities)
      VALUES ('sidecar','decision','NEIGHBOR_SENTINEL','Check logs',?,datetime('now'),'["release"]')`).run(projectId);
  } finally {
    db.close();
  }
  const feedback = signal => run('feedback', 'record', '--id', String(id), '--signal', signal, '--source', 'fixture');
  const measurements = [];
  for (const mode of ['whole', 'paged']) {
    const sample = JSON.parse(execFileSync(process.execPath,
      [join(repo, 'scripts/graph-context-measure.mjs'), mode, projectId, query], options));
    assert.deepEqual(sample.ids, [id, id + 10000]);
    measurements.push(sample);
  }
  await withMcpClient(async call => {
    for (const signal of [null, 'user-correction', 'verification-success']) {
      if (signal) feedback(signal);
      const held = signal === 'user-correction';
      const prompt = await call('memorix_graph_context', { query, limit: 1 });
      const { packet } = run('memory', 'graph-context', '--query', query, '--graphLimit', '1');
      assert.ok(packet.audit.summary.total <= 259);
      assert.ok(prompt.includes(packet.summary));
      assert.ok(prompt.includes(held ? 'of 10000 eligible' : 'of 10001 eligible'), JSON.stringify({
        signal, summary: packet.summary, ids: packet.memories.map(m => m.id), measurements,
      }));
      assert.deepEqual(packet.evidence.map(e => e.id), held ? [] : [id + 10000]);
      for (const text of [prompt, JSON.stringify(packet.memories)]) {
        assert.equal(text.includes('ORCHARD_SENTINEL'), !held);
        assert.equal(text.includes('NEIGHBOR_SENTINEL'), !held);
      }
    }
    const candidateId = String(id);
    const record = (signal, sourceRef, targetEventId) =>
      call('memorix_feedback', { action: 'record', candidateId, signal, sourceRef, targetEventId });
    const verdict = async () => (await call('memorix_evidence', { action: 'get', candidateId })).card.verification;
    assert.equal(await verdict(), 'verified');
    await record('verification-failure', 'test:failed');
    await record('strengthen', 'user:vote');
    await record('verification-success', 'test:failed');
    assert.equal(await verdict(), 'conflicted');
    assert.equal(run('feedback', 'show', '--id', candidateId).result.automaticRecallHold, 'verification-failure');
    const passed = await record('verification-success', 'test:rerun');
    assert.equal(await verdict(), 'verified');
    await record('revoke', 'user:undo', passed.event.id);
    assert.equal(await verdict(), 'conflicted');
    assert.equal((await call('memorix_graph_context', { query, limit: 1 })).includes('ORCHARD_SENTINEL'), false);
  });
  console.log(JSON.stringify({ rows: 10001, transports: ['CLI', 'MCP stdio'], correction: 'withheld',
    verification: 'restored', mcpUndo: 'held', neighbor: 'last page', measurements, model: null }));
}

function checkConsolidation() {
  execFileSync('git', ['init', '--quiet', cwd], { ...options, cwd: root });
  const { observation: { projectId } } = run('memory', 'store', '--type', 'decision',
    '--title', 'Project conventions', '--text', 'Keep numbered decisions.');
  const db = new DatabaseSync(join(env.MEMORIX_DATA_DIR, 'memorix.db'));
  try {
    const insert = db.prepare(`INSERT INTO observations(entityName,type,title,narrative,projectId,createdAt)
      VALUES ('retry','decision',?,'Set this retry limit for deployment',?,datetime('now'))`);
    const titles = Array.from({ length: 9 }, (_, index) => 'Retry limit ' + (index + 1));
    for (const title of titles) insert.run(title, projectId);
    const copies = [1, 2].map(() => insert.run('Default retry limit', projectId).lastInsertRowid);
    for (const threshold of ['1', '10000']) {
      const result = execFileSync(process.execPath, [join(repo, 'dist/maintenance-runner.js')], {
        ...options, env: { ...env, MEMORIX_ORAMA_HYDRATION_THRESHOLD: threshold },
        input: JSON.stringify({ job: { id: 'cleanup', projectId, kind: 'consolidation', payload: {} },
          projectRoot: cwd, dataDir: env.MEMORIX_DATA_DIR }),
      });
      assert.ok(result.includes('__MEMORIX_MAINTENANCE_RESULT__{"action":"complete"}'), result);
      const rows = db.prepare("SELECT id, title, status FROM observations WHERE entityName='retry' ORDER BY id").all();
      assert.deepEqual(rows.filter(row => row.status === 'active').map(row => row.title), [...titles, 'Default retry limit']);
      assert.deepEqual(rows.filter(row => row.title === 'Default retry limit').map(row => [row.id, row.status]),
        [[copies[0], 'resolved'], [copies[1], 'active']]);
    }
    console.log(JSON.stringify({ numberedDecisions: 9, copiesRetained: 2, copiesResolved: 1, passes: 2 }));
  } finally {
    db.close();
  }
}

async function checkLocalContinuity() {
  const sibling = join(root, 'second-checkout');
  for (const dir of [cwd, sibling]) execFileSync('git', ['init', '--quiet', dir], { ...options, cwd: root });
  const local = (dir, action, input = '') => execFileSync(process.execPath,
    [cli, 'memory', 'local', action, 'z7', '--json'], { ...options, cwd: dir, input });
  const open = (dir, test) => withMcpClient(call => test((task, format = 'prompt') =>
    call('memorix_project_context', { task, format, refresh: 'never' })),
    'micro', ['serve', '--cwd', dir, '--mode', 'micro']);
  const task = '连一下 Z7';
  local(cwd, 'set', 'SSH demo@192.0.2.55 direct only');
  await open(cwd, async ask => {
    assert.match(await ask(task), /192\.0\.2\.55 direct only/);
    assert.doesNotMatch(JSON.stringify(await ask(task, 'json')), /direct only/);
    assert.doesNotMatch(await ask('不要读记忆，连接 Z7'), /direct only/);
    assert.doesNotMatch(await ask('Fix Z7 parser tests'), /direct only/);
  });
  await open(sibling, async ask => {
    assert.doesNotMatch(await ask(task), /direct only/);
    local(sibling, 'allow');
    assert.match(await ask(task), /192\.0\.2\.55/);
    local(cwd, 'set', 'SSH demo@192.0.2.56 direct only');
    const live = await ask('SSH to Z7.');
    assert.match(live, /192\.0\.2\.56/);
    assert.doesNotMatch(live, /192\.0\.2\.55/);
    local(sibling, 'revoke');
    assert.doesNotMatch(await ask(task), /direct only/);
  });
  await open(cwd, async ask => {
    assert.match(await ask(task), /192\.0\.2\.56/);
    local(cwd, 'forget');
    assert.doesNotMatch(await ask(task), /direct only/);
    const bookmark = (...args) => execFileSync(process.execPath,
      [cli, 'memory', 'local', ...args, '账单', '--json'],
      { ...options, input: 'https://example.org/desk/39' });
    bookmark('set');
    assert.match(await ask('账单的入口在哪？'), /example\.org\/desk\/39/);
    assert.doesNotMatch(await ask('旧账单的入口在哪？'), /example\.org\/desk\/39/);
    bookmark('forget');
    assert.doesNotMatch(await ask('账单的入口在哪？'), /example\.org\/desk\/39/);
  });
  console.log('Local settings survived a restart, with live correction, grant, revocation and deletion.');
}

async function checkNamedSetting() {
  mkdirSync(cwd);
  execFileSync('git', ['init', '--quiet'], options);
  const topicKey = 'env/LAB_CACHE';
  const { observation } = run('memory', 'store', '--topic-key', topicKey, '--text', 'LAB_CACHE uses the scratch volume');
  const read = () => run('memory', 'detail', '--topic-key', topicKey).documents[0];
  assert.equal(read().observationId, observation.id);
  await withMcpClient(async call => {
    assert.match(await call('memorix_detail', { topicKey }), /scratch volume/);
    await call('memorix_store', { entityName: 'environment', title: 'Project cache', type: 'decision',
      topicKey, narrative: 'LAB_CACHE uses the secondary volume' });
    assert.match(await call('memorix_detail', { topicKey }), /secondary volume/);
  }, 'micro');
  const revised = read();
  assert.equal(revised.observationId, observation.id);
  assert.equal(revised.narrative, 'LAB_CACHE uses the secondary volume');
  assert.equal(revised.revisionCount, 2);
  run('memory', 'resolve', '--id', String(observation.id));
  const miss = spawnSync(process.execPath, [cli, 'memory', 'detail', '--topic-key', topicKey, '--json'], options);
  assert.equal(miss.status, 1);
  assert.match(miss.stdout + miss.stderr, /No readable active memory/);
  assert.doesNotMatch(miss.stdout + miss.stderr, /secondary volume/);
  console.log('Verified CLI and MCP topic lookup, in-place update and retirement across processes.');
}

function checkModelImport() {
  // Use a fresh user profile so the MCP handoff cannot provide any settings.
  const home = join(root, 'model-user');
  mkdirSync(home);
  const clean = { ...env, HOME: home, USERPROFILE: home };
  delete clean.MEMORIX_EMBEDDING;
  const fixture = {
    MEMORIX_LLM_MODEL: 'example', MEMORIX_LLM_BASE_URL: 'https://example.invalid/v1?token=private-query',
    MEMORIX_API_KEY: 'fixture-secret-one', MEMORIX_EMBEDDING: 'api',
    MEMORIX_EMBEDDING_MODEL: 'vector', MEMORIX_EMBEDDING_BASE_URL: 'https://example.invalid/v2',
    MEMORIX_EMBEDDING_API_KEY: 'fixture-secret-two',
  };
  function config(args, overrides, status = 0) {
    const result = spawnSync(process.execPath, [cli, 'config', ...args], {
      ...options, cwd: home, env: { ...clean, ...overrides },
    });
    assert.equal(result.status, status);
    assert.doesNotMatch(result.stdout + result.stderr, /fixture-secret|private-query/);
    return JSON.parse(result.stdout);
  }
  const preview = ['migrate', '--global', '--models'];
  const apply = [...preview, '--apply'];
  const file = join(home, '.memorix/config.toml');
  assert.equal(config(preview, fixture).pending.length, 7);
  assert.equal(existsSync(file), false);
  assert.equal(config(apply, fixture).written, true);
  const saved = readFileSync(file, 'utf8');
  assert.equal(config(apply, fixture).matching.length, 7);
  assert.deepEqual(config(apply, { ...fixture, MEMORIX_LLM_MODEL: 'changed', MEMORIX_AGENT_MODEL: 'new' }, 1).conflicts, ['memory.llm.model']);
  assert.equal(readFileSync(file, 'utf8'), saved);
  const report = config(['models', '--json'], {});
  for (const key of ['memory.llm.model', 'memory.llm.base_url', 'memory.llm.api_key', 'embedding.provider',
    'embedding.model', 'embedding.base_url', 'embedding.api_key']) {
    assert.equal(report.models.find(row => row.key === key)?.source, 'config.toml', key);
  }
  console.log('Model preview, import, conflict handling, redaction and fresh shell passed.');
}

// Exercise generated transports, without invoking external plugin managers
// or depending on an interactive login. Keep every host's user files separate.
async function checkAllHostTransports() {
  execFileSync('git', ['init', '--quiet', cwd], { ...options, cwd: root });
  const hosts = 'claude codex codebuddy copilot qwen cline devin cursor gemini-cli opencode openclaw hermes omp windsurf kiro antigravity trae dsh workbuddy pi grok'.split(' ');
  const topicKey = 'transport/orchid';
  let previous;
  for (const agent of hosts) {
    const profile = join(root, agent);
    // No host executables are on PATH in this transport check. Use an existing
    // policy so first-run setup doesn't require live plugin registration.
    mkdirSync(join(profile, '.memorix'), { recursive: true });
    writeFileSync(join(profile, '.memorix/config.toml'), '[memory]\ninject = "minimal"\n');
    const isolated = { ...env, HOME: profile, USERPROFILE: profile, XDG_CONFIG_HOME: join(profile, '.config'),
      APPDATA: profile, LOCALAPPDATA: profile, HERMES_HOME: join(profile, '.hermes'),
      PATH: process.platform === 'win32' ? join(env.SYSTEMROOT, 'System32') : '/usr/bin:/bin' };
    const cmd = (...args) => execFileSync(process.execPath, [cli, ...args], { ...options, env: isolated });
    cmd('setup', '--agent', agent, '--global', '--mcp', 'stdio', ...(agent === 'grok' ? ['--mcp-only'] : []));
    const report = JSON.parse(cmd('doctor', 'agents', '--agent', agent, '--scope', 'global', '--json'));
    const entry = report.agents.entries[0];
    assert.equal(entry.mcp.status, 'ok', agent + ': ' + entry.mcp.issues.join(', '));
    const server = entry.mcp.checks.find(c => c.server)?.server;
    const nodeEntry = agent === 'openclaw' && process.platform === 'win32';
    assert.equal(server?.command, nodeEntry ? process.execPath : 'memorix');
    const launch = nodeEntry ? server.args.slice(1) : server.args;
    if (nodeEntry) assert.equal(server.args[0], cli);
    assert.deepEqual(launch, ['serve', '--mode', agent === 'grok' ? 'micro' : 'lite']);
    await withMcpClient(async call => {
      if (previous) {
        assert.ok((await call('memorix_search', { query: 'Orchid handoff' })).includes('Orchid handoff'));
        assert.ok((await call('memorix_detail', { topicKey })).includes('Received from ' + previous));
      }
      await call('memorix_store', { entityName: 'Orchid', title: 'Orchid handoff', type: 'decision',
        topicKey, narrative: 'Received from ' + agent + ' in the shared checkout.' });
    }, launch[2], launch);
    console.log('PASS ' + agent + ' setup, doctor and MCP handoff');
    previous = agent;
  }
  await withMcpClient(async call => {
    assert.ok((await call('memorix_detail', { topicKey })).includes('Received from ' + previous));
  }, 'micro');
}

async function checkClientSettings() {
  execFileSync('git', ['init', '--quiet', cwd], { ...options, cwd: root });
  const command = (...args) => execFileSync(process.execPath, [cli, ...args], options);
  const topicKey = 'environment/cache';
  for (const [agent, file, global] of [
    ['workbuddy', join(root, '.workbuddy/mcp.json'), true],
    ['qwen', join(cwd, '.qwen/settings.json'), false],
    ['devin', join(cwd, '.devin/mcp_config.json'), false],
    ['cline', join(root, '.cline/data/settings/cline_mcp_settings.json'), true],
    ['copilot', join(cwd, '.mcp.json'), false],
    ['claude', join(cwd, '.mcp.json'), false],
    ['cursor', join(cwd, '.cursor/mcp.json'), false],
  ]) {
    const args = ['setup', '--agent', agent, '--mcp', 'stdio', ...(global ? ['--global'] : [])];
    command(...args);
    const text = readFileSync(file, 'utf8');
    command(...args);
    assert.equal(readFileSync(file, 'utf8'), text, agent + ' changed on repeated setup');
    const { memorix } = JSON.parse(text).mcpServers;
    assert.equal(memorix.command, 'memorix');
    assert.deepEqual(memorix.args, ['serve', '--mode', 'lite']);
    const { agents } = run('doctor', 'agents', '--agent', agent, '--scope', global ? 'global' : 'project');
    assert.equal(agents.entries[0]?.mcp.status, 'ok', agent + ' MCP doctor');
    if (agent === 'workbuddy') {
      assert.equal(agents.summary.ok, 1);
      assert.equal(existsSync(join(root, 'AGENTS.md')), false);
      await withMcpClient(async call => {
        await call('memorix_store', { entityName: 'environment', title: 'Shared cache', type: 'decision',
          topicKey, narrative: 'LAB_CACHE uses the secondary volume' });
      }, 'lite', memorix.args);
    } else if (agent === 'qwen') {
      assert.ok(JSON.parse(text).hooks);
      await withMcpClient(async call => {
        assert.match(await call('memorix_detail', { topicKey }), /secondary volume/);
      }, 'lite', memorix.args);
    }
    console.log(agent + ' CLI settings and repeat setup passed');
  }
  console.log('WorkBuddy to Qwen cross-process MCP handoff passed.');
  checkModelImport();
}

async function runHandoff() {
  if (process.argv.includes('--all-hosts')) return checkAllHostTransports();
  if (process.argv.includes('--clients')) return checkClientSettings();
  if (process.argv.includes('--local')) return checkLocalContinuity();
  if (process.argv.includes('--topic')) return checkNamedSetting();
  if (process.argv.includes('--user-path')) return checkUserPath();
  if (process.argv.includes('--transfer')) return checkTransfer();
  if (process.argv.includes('--consolidation')) return checkConsolidation();
  if (process.argv.includes('--graph-policy')) return checkGraphPolicy();
  const workOnly = process.argv.includes('--work');
  execFileSync('git', ['init', '--quiet', cwd], { ...options, cwd: root });
  if (workOnly) {
    // Exercise the real manifest even in shallow CI checkouts.
    writeFileSync(join(cwd, 'package.json'), readFileSync(join(repo, 'package.json')));
  } else {
    // Borrow only committed objects. Keep refs and changes in the temporary checkout.
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = execFileSync('git', [
      'rev-parse', '--path-format=absolute', '--git-path', 'objects',
    ], { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
    execFileSync('git', ['checkout', '--quiet', '--detach', base], options);
  }
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/AVIDS2/memorix.git'], options);
  if (process.argv.includes('--graph-switch')) return checkGraphStop(true);
  if (process.argv.includes('--graph-stop')) return checkGraphStop(false);
  const conditions = process.platform + '-' + process.arch + '-' + process.version + '-' + (workOnly ? 'local' : base);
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
    const expected = workOnly ? JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version : '2.2.0';
    assert.equal(JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).version, expected);
    const result = await call('memorix_continuity', { action: 'record', taskId, kind: 'verification',
      verificationId: 'syntax', verificationStatus: 'passed', conditions, sourceRef,
      content: 'JSON.parse validated the release manifest.' });
    assert.equal(result.event.supersedesId, first.event.id);
    assert.equal(result.ledger.events.length, 3);
    const after = await context(conditions, 'json');
    assert.doesNotMatch(JSON.stringify(after), /Wrong parser|PRIVATE_HANDOFF_SENTINEL/);
    assert.equal(after.continuity.verification[0].recoveredFrom, first.event.id);
  });

  const decision = ['continuity', 'record', '--task-id', taskId, '--kind', 'decision',
    '--source', sourceRef, '--content', 'LINKED_PARSER decision', '--idempotency-key', 'manifest-parser'];
  const parser = run(...decision).event;
  const closed = run('continuity', 'close', '--task-id', taskId, '--status', 'completed',
    '--evidence', sourceRef, '--conditions', conditions, '--content', 'LINKED_CLOSURE complete').event;
  assert.equal(closed.conditionHash, first.event.conditionHash);
  assert.ok(parser.sourceBinding && parser.sourceBinding === closed.sourceBinding);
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
  assert.doesNotMatch(JSON.stringify(changed), /JSON.parse|Wrong parser|LINKED_PARSER|LINKED_CLOSURE/);
  assert.equal(changed.continuity.status, 'open');
  assert.equal(changed.continuity.outcome.verification.pending, 1);
  writeFileSync(manifest, original);
  assert.equal(evidence('check').status, 'match');
  assert.equal(resume().continuity.outcome.verification.passed, 1);
  if (workOnly) {
    console.log('CLI → MCP → CLI work handoff recovered, invalidated on source change and restored.');
    return;
  }
  await withMcpClient(async call => {
    const inspect = (action = 'show') => call('memorix_continuity', { action, taskId });
    const context = (label = conditions) => call('memorix_project_context', { taskId, conditions: label,
      task: 'Check package manifest syntax', refresh: 'never', format: 'json' });
    const visible = await context();
    assert.deepEqual(visible.workset.continuity.decisions, ['LINKED_PARSER decision']);
    assert.deepEqual(visible.workset.continuity.outcomes, ['LINKED_CLOSURE complete']);
    const mismatched = await context('another-environment');
    assert.equal(mismatched.workset.continuity.status, 'open');
    assert.deepEqual(mismatched.workset.continuity.outcomes, []);
    const outcome = { action: 'close', taskId, status: 'completed', sourceRef, conditions,
      content: 'LINKED_MCP_CLOSURE complete', idempotencyKey: 'mcp-confirm' };
    const confirmed = await call('memorix_continuity', outcome);
    assert.equal(confirmed.event.sourceBinding, closed.sourceBinding);
    assert.equal(confirmed.event.conditionHash, first.event.conditionHash);
    const wrongRevision = run('resume', 'Check package manifest syntax', '--task-id', taskId,
      '--conditions', 'other-revision', '--refresh', 'never', '--brief-json');
    assert.equal(wrongRevision.continuity.status, 'open');
    assert.doesNotMatch(JSON.stringify(wrongRevision), /LINKED_MCP_CLOSURE|LINKED_CLOSURE|JSON.parse validated/);
    // Change the fixture row outside the live reader. Keep the evidence projection untouched.
    const db = new DatabaseSync(join(env.MEMORIX_DATA_DIR, 'memorix.db'));
    try {
      const update = db.prepare('UPDATE observations SET visibility = ? WHERE projectId = ? AND id = ?');
      assert.equal(update.run('personal', observation.projectId, observation.id).changes, 1);
      const retry = await call('memorix_continuity', outcome);
      assert.equal(retry.event.id, confirmed.event.id);
      const repeated = run(...decision);
      assert.equal(repeated.event.id, parser.id);
      for (const response of [retry, repeated, await inspect(), await inspect('list'), await context(), resume()]) {
        assert.doesNotMatch(JSON.stringify(response), /LINKED_|Wrong parser|JSON.parse validated/);
      }
      assert.equal(update.run('project', observation.projectId, observation.id).changes, 1);
      const restored = await context();
      assert.deepEqual(restored.workset.continuity.outcomes, [outcome.content]);
      assert.equal(restored.workset.continuity.outcome.state, 'validated');
    } finally {
      db.close();
    }
  });
  await workflowReplay(conditions, privateWrite.observation.id);
  await claimReplay();
  console.log(JSON.stringify({ base, graphDrains, claims: 'withdrawn-restored', durable: 'withdrawn-restored', workflow: 'reviewed', transports: ['CLI', 'MCP stdio', 'CLI'], model: null,
    nativeHostMemory: false, privateLeak: false, linkedEntries: 'withdrawn-restored', scopedClose: 'passed', duplicateEvents: 0, recovery: 'passed', sourceRollback: 'passed' }));
}

try {
  await runHandoff();
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
