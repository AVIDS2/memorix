// Offline protocol for the JS/TS slice of Tongyi-ConvAI/VibeMemBench (Apache-2.0).
// Only allowlisted metadata crosses this boundary. Never evaluate dataset commands.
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
  return tasksToRun.map(({ id, repo, language, base, eligible }, index) => {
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
    const history = eligible.map(n => {
      assert.ok(Number.isSafeInteger(n) && n > 0 && n < number, 'history must precede target');
      const past = slug.toLowerCase() + '-' + n;
      return 'history/' + language + '/' + slug + '/' + past + '/' + past + '.traj.json';
    });
    const order = arms.map((_, i) => arms[(index + i) % arms.length]);
    return { id, repo, language, base, history, order };
  });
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
  for (const { id } of cohort) {
    const off = runs.get(id + '/off');
    const passed = {};
    const baseline = runs.get(id + '/v2.2.0');
    const candidate = runs.get(id + '/candidate');
    assert.deepEqual([...candidate.history].sort(), [...baseline.history].sort(), 'history inputs must match');
    assert.ok(candidate.history.length > 0, 'missing historical input');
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
  } else if (action === '--plan') {
    console.log(JSON.stringify({ revision, cohort }, null, 2));
  } else {
    assert.equal(action, undefined, 'expected --plan or --score <runs.jsonl>');
    console.log(JSON.stringify({ revision, tasks: cohort.length, repositories: new Set(cohort.map(t => t.repo)).size,
      eligiblePairs: cohort.reduce((n, t) => n + t.history.length, 0),
      plannedRuns: cohort.length * arms.length, executedRuns: 0 }, null, 2));
  }
}
