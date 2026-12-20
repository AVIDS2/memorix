// Exercise a resident reader across external CLI checks in a disposable large store.
import assert from 'node:assert/strict';
import { execFileSync, fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const operator = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));

async function run(root) {
  const cwd = join(root, 'workspace');
  const dataDir = join(root, 'data');
  const options = { cwd, encoding: 'utf8', windowsHide: true, timeout: 60_000 };
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [operator, ...args, '--json'], options));
  const file = join(cwd, 'cache.ts');
  const retryFile = join(cwd, 'retry.ts');
  execFileSync('git', ['init', '--quiet', cwd], { windowsHide: true });
  writeFileSync(file, 'export const ttl = 1;');
  writeFileSync(retryFile, 'export const retries = 1;');
  const { observation } = cli('memory', 'store', '--text', 'cachemonochrome recovery',
    '--title', 'cachemonochrome restore', '--files', 'cache.ts', '--type', 'gotcha', '--concepts', 'recovery,interval', '--topicKey', 'fixture/ttl/read');
  cli('memory', 'store', '--text', 'Persist the recovery interval in seconds.',
    '--title', 'Retry after the configured interval', '--files', 'retry.ts',
    '--type', 'problem-solution', '--concepts', 'recovery,interval', '--topicKey', 'fixture/ttl/retry');
  const { projectId, id } = observation;
  const database = join(dataDir, 'memorix.db');
  const db = new DatabaseSync(database);
  try {
    assert.equal(db.prepare('SELECT count(*) n FROM observations').get().n, 2);
    // Simulate the pre-review schema in this new fixture only.
    db.exec('DROP INDEX idx_durable_observation_source');
    db.exec("DELETE FROM schema_migrations WHERE id='1.18-durable-observation-receipts'");
    db.exec('DROP INDEX idx_source_policy_project');
    db.exec("DELETE FROM schema_migrations WHERE id='1.17-source-refresh'");
    db.exec('DROP INDEX idx_evidence_card_events_kind');
    db.exec("DELETE FROM schema_migrations WHERE id='1.14-source-check-lookup'");
    db.prepare(`WITH RECURSIVE counter(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM counter WHERE i<9999)
      INSERT INTO observations(entityName,type,title,narrative,projectId,createdAt)
      SELECT 'filler','decision','unrelated '||i,'unrelated',?,datetime('now') FROM counter`).run(projectId);
    assert.equal(db.prepare('SELECT count(*) n FROM observations').get().n, 10_001);
  } finally {
    db.close();
  }

  const evidence = (action, ...args) => cli('evidence', action, '--id', String(id), ...args).result;
  const { snapshot } = evidence('check');
  assert.equal(evidence('pin', '--snapshot', snapshot, '--on-refresh').onRefresh, true);
  const refresh = () => cli('codegraph', 'refresh').refresh.sourceReview;
  const { modules } = await import('../dist/native-memory.js');
  const runtime = await modules['memory/observations.js']();
  const { compactSearch } = await modules['compact/engine.js']();
  await runtime.initObservations(dataDir);
  // Exercise the same project-scoped lookup used by Memcode on tool iterations.
  // One pinned observation and four ordinary rows, with no index hydration.
  const { MemoryFeedbackStore } = await modules['memory/feedback.js']();
  const feedback = new MemoryFeedbackStore();
  await feedback.init(dataDir);
  const selected = Array.from({ length: 5 }, (_, i) => String(id + i));
  const checkSelected = () => selected.filter(key => feedback.currentProjectObservation(projectId, key, cwd));
  assert.deepEqual(checkSelected(), selected);
  const samples = [];
  for (let i = 0; i < 100; i++) {
    const start = performance.now();
    const live = checkSelected();
    samples.push(performance.now() - start);
    assert.deepEqual(live, selected);
  }
  samples.sort((a, b) => a - b);
  const lookupMs = { ids: selected.length, samples: samples.length, median: samples[49], p95: samples[94] };
  const recall = async (expected) => {
    const { entries } = await compactSearch({
      query: 'cachemonochrome', automaticRecall: true, recallRoot: cwd, projectId, limit: 5,
    });
    assert.deepEqual(entries.map(e => e.id), expected);
    assert.deepEqual(checkSelected(), expected.length ? selected : selected.slice(1));
    assert.equal(runtime.getObservationCount(), 0);
  };
  await recall([id]);
  writeFileSync(file, 'export const ttl = 2;');
  assert.deepEqual(refresh(), { checked: 1, held: 1, paths: 1 });
  await recall([]);
  assert.equal(evidence('check').status, 'changed');
  writeFileSync(file, 'export const ttl = 1;');
  assert.deepEqual(refresh(), { checked: 1, held: 0, paths: 1 });
  await recall([id]);
  assert.equal(evidence('check').status, 'match');
  const worker = fileURLToPath(new URL('../dist/maintenance-runner.js', import.meta.url));
  const maintain = () => {
    const job = { id: 'source-scan', projectId, kind: 'codegraph-refresh', payload: { source: 'hook-file-mutation' } };
    const input = JSON.stringify({ job, projectRoot: cwd, dataDir });
    const output = execFileSync(process.execPath, [worker], { ...options, input });
    assert.match(output, /__MEMORIX_MAINTENANCE_RESULT__\{"action":"complete"/);
  };
  writeFileSync(file, 'export const ttl = 3;');
  maintain();
  await recall([]);
  // cache.ts was first bound during a change. retry.ts was bound at its baseline.
  writeFileSync(retryFile, 'export const retries = 22;');
  maintain();
  writeFileSync(retryFile, 'export const retries = 1;');
  writeFileSync(file, 'export const ttl = 1;');
  maintain();
  await recall([id]);
  // Two independent maintenance processes race on the same bounded page.
  const reflect = async name => {
    const job = { id: name, projectId, kind: 'sleep-reflection', payload: { limit: 2, useLLM: false } };
    const proc = spawn(process.execPath, [worker], { ...options, stdio: ['pipe', 'pipe', 'inherit'] });
    const closed = once(proc, 'close');
    let output = '';
    proc.stdout.on('data', chunk => { output += chunk; });
    proc.stdin.end(JSON.stringify({ job, projectRoot: cwd, dataDir }));
    assert.equal((await closed)[0], 0);
    assert.match(output, /__MEMORIX_MAINTENANCE_RESULT__\{"action":"reschedule"/);
  };
  await Promise.all([reflect('one'), reflect('two')]);
  const summaries = () => cli('memory', 'long-term', 'list', '--all').memories;
  const [summary] = summaries();
  assert.equal(summary?.memory.state, 'candidate');
  assert.equal(summary.evidence.length, 2);
  cli('memory', 'long-term', 'qualify', '--id', summary.memory.id, '--reason', 'Checked both inputs');
  writeFileSync(file, 'export const ttl = 4;');
  maintain();
  await reflect('held');
  assert.deepEqual(summaries(), []);
  writeFileSync(file, 'export const ttl = 1;');
  maintain();
  await reflect('restored');
  assert.deepEqual(summaries().map(entry => entry.memory.id), [summary.memory.id]);
  assert.equal(runtime.getObservationCount(), 0);
  const reader = new DatabaseSync(database, { readOnly: true });
  try {
    const bindings = reader.prepare(`SELECT path, capturedFileHash, contentHash FROM observation_code_refs r
      JOIN code_files f ON f.id = r.fileId WHERE r.status='stale' ORDER BY path`).all();
    assert.deepEqual(bindings.map(row => row.path), ['cache.ts', 'retry.ts']);
    assert.notEqual(bindings[0].capturedFileHash, bindings[0].contentHash);
    assert.equal(bindings[1].capturedFileHash, bindings[1].contentHash);
    assert.equal(reader.prepare('SELECT count(*) n FROM long_term_memories').get().n, 1);
    const source = reader.prepare(`EXPLAIN QUERY PLAN SELECT memoryId FROM long_term_memory_evidence
      WHERE kind='observation' AND referenceId=?`).all('obs:' + projectId + ':' + id);
    assert.match(source[0].detail, /idx_durable_observation_source/);
    const plan = reader.prepare(`EXPLAIN QUERY PLAN SELECT id, detail FROM evidence_card_events
      WHERE card_id = ? AND project_id = ? AND kind = ? ORDER BY rowid DESC LIMIT 1`)
      .all('test', projectId, 'source-check:' + 'a'.repeat(64));
    assert.match(plan[0].detail, /idx_evidence_card_events_kind/);
    const policies = reader.prepare(`EXPLAIN QUERY PLAN SELECT DISTINCT card_id FROM evidence_card_events
      WHERE project_id = ? AND kind = 'source-policy' AND card_id > ? ORDER BY card_id LIMIT 64`)
      .all(projectId, '');
    assert.match(policies[0].detail, /idx_source_policy_project/);
    console.log(JSON.stringify({ count: 10001, hydrated: 0, lookupMs, reflections: 1, source: source[0].detail, states: ['recalled', 'held', 'recalled', 'held', 'recalled'], plan: plan[0].detail, policies: policies[0].detail }));
  } finally {
    reader.close();
  }
}

// Windows releases the runtime's cached database handles when the reader exits.
if (process.send) {
  const [root] = await once(process, 'message');
  process.disconnect();
  await run(root);
} else {
  const root = mkdtempSync(join(tmpdir(), 'memorix-review-'));
  try {
    const env = { HOME: root, USERPROFILE: root, TMP: root, TEMP: root, TMPDIR: root,
      MEMORIX_DATA_DIR: join(root, 'data'), MEMORIX_PROJECT_ROOT: join(root, 'workspace'),
      MEMORIX_EMBEDDING: 'off', MEMORIX_ORAMA_HYDRATION_THRESHOLD: '10000', __MEMORIX_HEAP: '1' };
    for (const key of ['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const child = fork(fileURLToPath(import.meta.url), [], {
      windowsHide: true, timeout: 240_000, execArgv: ['--max-old-space-size=128'],
      env,
    });
    const closed = once(child, 'close');
    child.send(root);
    assert.equal((await closed)[0], 0);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  }
}
