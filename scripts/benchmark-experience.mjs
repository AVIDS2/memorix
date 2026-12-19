// Offline protocol for the JS/TS slice of Tongyi-ConvAI/VibeMemBench (Apache-2.0).
// Only allowlisted metadata crosses this boundary. Never evaluate dataset commands.
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const revision = '11164976b4f920cdb0d0cd570ca572e49acea1e8';
const manifest = new URL('../tests/fixtures/vibemem/js-ts.json', import.meta.url);
const tasks = JSON.parse(readFileSync(manifest, 'utf8'));
export const arms = ['off', 'v2.2.0', 'reviewed', 'candidate'];

export function plan(tasksToRun = tasks) {
  const seen = new Set();
  const cohort = tasksToRun.map(({ id, repo, language, base, eligible }, index) => {
    assert.match(repo, /^[\w.-]+\/[\w.-]+$/);
    const slug = repo.replace('/', '__');
    const number = Number(id.split('-').at(-1));
    assert.ok(Number.isSafeInteger(number) && number > 0);
    assert.equal(id, slug.toLowerCase() + '-' + number);
    assert.ok(!seen.has(id), 'duplicate target');
    seen.add(id);
    assert.match(base, /^[a-f0-9]{40}$/);
    assert.ok(['js', 'ts'].includes(language));
    assert.ok(eligible.length && new Set(eligible).size === eligible.length);
    const history = [...eligible].sort().map(n => {
      assert.ok(Number.isSafeInteger(n) && n > 0 && n < number, 'history must precede target');
      const past = slug.toLowerCase() + '-' + n;
      return 'history/' + language + '/' + slug + '/' + past + '/' + past + '.traj.json';
    });
    const order = arms.map((_, i) => arms[(index + i) % arms.length]);
    return { id, repo, language, base, history, order };
  });
  if (tasksToRun === tasks) {
    const lock = JSON.parse(readFileSync(new URL('inputs.json', manifest), 'utf8'));
    assert.equal(lock.revision, revision);
    assert.deepEqual(Object.keys(lock.targets).sort(), cohort.map(t => t.id).sort());
    const paths = new Set(cohort.flatMap(t => t.history.map(path => path.slice('history/'.length))));
    assert.deepEqual(Object.keys(lock.history).sort(), [...paths].sort());
    for (const hash of [lock.parquet, ...Object.values(lock.targets), ...Object.values(lock.history)]) {
      assert.match(hash, /^[a-f0-9]{64}$/);
    }
  }
  return cohort;
}

// A retrieval receipt can establish input coverage and delivery bounds, never a solve.
export function verifyReplay(report) {
  const cohort = plan();
  assert.equal(report.revision, revision);
  assert.equal(report.solverExecuted, false);
  assert.equal(report.failed, 0);
  assert.equal(report.results.length, cohort.length);
  const cases = [];
  for (const [i, task] of cohort.entries()) {
    const row = report.results[i];
    assert.equal(row.target, task.id, 'missing, repeated or reordered target');
    assert.equal(row.revision, revision);
    assert.equal(row.solverExecuted, false);
    assert.ok(!('error' in row) && !('passed' in row));
    assert.equal(row.histories, task.history.length);
    assert.equal(row.stored, row.histories, 'incomplete ingestion');
    const allowed = new Set(task.history.map(path => path.split('/').at(-2)));
    assert.ok(Array.isArray(row.sources) && row.sources.length <= 5
      && row.sources.length === new Set(row.sources).size
      && row.sources.every(id => allowed.has(id)), 'unexpected or duplicate source');
    assert.ok(Number.isSafeInteger(row.contentTokens) && row.contentTokens >= 0 && row.contentTokens <= 600);
    assert.equal(row.contentTokens === 0, row.sources.length === 0);
    for (const value of [row.buildSeconds, row.searchSeconds]) assert.ok(Number.isFinite(value) && value >= 0);
    cases.push([row.target, row.sources, row.contentTokens]);
  }
  return {
    revision, solverExecuted: false, targets: cohort.length,
    stored: report.results.reduce((n, row) => n + row.stored, 0),
    retrieved: report.results.reduce((n, row) => n + row.sources.length, 0),
    empty: report.results.filter(row => !row.sources.length).map(row => row.target),
    maxContentTokens: Math.max(...report.results.map(row => row.contentTokens)),
    deliveryDigest: createHash('sha256').update(JSON.stringify(cases)).digest('hex'),
  };
}

// A complete block per task prevents silently dropping failures or cherry-picking wins.
export function score(rows, cohort = plan()) {
  const byId = new Map(cohort.map(t => [t.id, t]));
  const runs = new Map();
  const totals = Object.fromEntries(arms.map(arm => [arm, {
    solved: 0, cost: 0, steps: 0, winsVsOff: 0, lossesVsOff: 0,
  }]));
  let protocol;
  for (const row of rows) {
    const task = byId.get(row.id);
    assert.ok(task && task.base === row.base && arms.includes(row.arm), 'unexpected task, base or arm');
    assert.equal(row.revision, revision);
    assert.ok(typeof row.model === 'string' && row.model.trim());
    assert.ok(typeof row.harness === 'string' && row.harness.trim());
    assert.ok(Number.isSafeInteger(row.budget) && row.budget > 0);
    const config = [row.model, row.harness, row.budget];
    protocol ??= config;
    assert.deepEqual(config, protocol, 'model, harness and budget must match');
    assert.equal(typeof row.passed, 'boolean');
    assert.ok(Number.isFinite(row.cost) && row.cost >= 0);
    assert.ok(Number.isSafeInteger(row.steps) && row.steps >= 0);
    assert.ok(Array.isArray(row.history) && new Set(row.history).size === row.history.length);
    assert.ok(row.history.every(path => task.history.includes(path)), 'foreign or future history');
    if (row.arm === 'off') {
      assert.equal(row.history.length, 0);
      assert.equal(row.memoryDisabled, true, 'off requires disabled tools, hooks and native memory');
    }
    if (row.arm !== 'off') assert.equal(row.memoryDisabled, false, 'active arms require memory');
    const key = row.id + '/' + row.arm;
    assert.ok(!runs.has(key), 'duplicate run');
    runs.set(key, row);
  }
  assert.equal(runs.size, cohort.length * arms.length, 'incomplete comparison');
  const cases = [];
  for (const { id, history } of cohort) {
    const off = runs.get(id + '/off');
    const passed = {};
    const baseline = runs.get(id + '/v2.2.0');
    const candidate = runs.get(id + '/candidate');
    for (const run of [baseline, candidate]) {
      assert.deepEqual(run.history, history, 'history inputs must match the full ordered plan');
    }
    for (const arm of arms) {
      const run = runs.get(id + '/' + arm);
      const total = totals[arm];
      passed[arm] = run.passed;
      total.solved += Number(run.passed);
      total.cost += run.cost;
      total.steps += run.steps;
      total.winsVsOff += Number(run.passed && !off.passed);
      total.lossesVsOff += Number(!run.passed && off.passed);
    }
    cases.push({ id, passed });
  }
  for (const total of Object.values(totals)) total.costPerSolve = total.solved ? total.cost / total.solved : null;
  return { revision, protocol, totals, cases };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, file] = process.argv.slice(2);
  const cohort = plan();
  if (action === '--score' && file) {
    const rows = readFileSync(file, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
    console.log(JSON.stringify(score(rows, cohort), null, 2));
  } else if (action === '--verify-replay' && file) {
    console.log(JSON.stringify(verifyReplay(JSON.parse(readFileSync(file, 'utf8'))), null, 2));
  } else if (action === '--plan') {
    console.log(JSON.stringify({ revision, cohort }, null, 2));
  } else {
    assert.equal(action, undefined, 'expected --plan, --verify-replay <report.json> or --score <runs.jsonl>');
    console.log(JSON.stringify({ revision, tasks: cohort.length, repositories: new Set(cohort.map(t => t.repo)).size,
      eligiblePairs: cohort.reduce((n, t) => n + t.history.length, 0),
      plannedRuns: cohort.length * arms.length, executedRuns: 0 }, null, 2));
  }
}
