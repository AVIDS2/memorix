// Offline protocol for the JS/TS slice of Tongyi-ConvAI/VibeMemBench (Apache-2.0).
// Only allowlisted metadata crosses this boundary. Never evaluate dataset commands.
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { createReadStream, readFileSync } from 'node:fs';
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

const digestPattern = /^[0-9a-f]{64}$/;
const baselineCommit = 'b63fdc365323594ad7d379c3c7770e55caac33f8';

// Compare the redacted text itself even when rank and token counts are unchanged.
export function compareReplay(report) {
  assert.equal(report.revision, revision);
  assert.equal(report.solverExecuted, false);
  assert.equal(report.baseline.commit, baselineCommit);
  assert.match(report.candidate.commit, /^[0-9a-f]{40}$/);
  assert.notEqual(report.candidate.commit, baselineCommit);
  assert.match(report.lock, digestPattern);
  // Older receipts used a single lock, before the Pi dependency split.
  if ('lock' in report.baseline || 'lock' in report.candidate) {
    assert.equal(report.baseline.lock, 'd6583db3e474cff595694c40d909e4346ad46a12e287aa03b70b1e82b78edcf7');
    assert.equal(report.candidate.lock, report.lock);
  }
  for (const script of ['bridge.mjs', 'memorix.py', 'replay.py', 'vmb_inputs.py']) {
    assert.match(report.adapter[script], digestPattern);
  }
  function summary(run) {
    const verified = verifyReplay(run);
    assert.match(run.sdk, digestPattern);
    assert.match(run.native, digestPattern);
    for (const row of run.results) assert.match(row.contentDigest, digestPattern);
    const contentDigest = createHash('sha256')
      .update(JSON.stringify(run.results.map(row => [row.target, row.contentDigest]))).digest('hex');
    return { ...verified, commit: run.commit, contentDigest,
      contentTokens: run.results.reduce((sum, row) => sum + row.contentTokens, 0) };
  }
  const baseline = summary(report.baseline);
  const candidate = summary(report.candidate);
  const changes = [];
  for (const [i, before] of report.baseline.results.entries()) {
    const after = report.candidate.results[i];
    const sources = JSON.stringify(before.sources) !== JSON.stringify(after.sources);
    const content = before.contentDigest !== after.contentDigest;
    const tokens = after.contentTokens - before.contentTokens;
    if (sources || content || tokens) changes.push({ target: before.target, sources, content, tokens });
  }
  return { solverExecuted: false, baseline, candidate, changes };
}

const resources = ['home', 'workspace', 'cache', 'database'];
const categories = ['build', 'runtime', 'model', 'review'];
const measures = ['steps', 'inputTokens', 'outputTokens', 'memoryTokens'];
const identifier = /^[a-zA-Z0-9._-]{1,128}$/;

function controls(row) {
  assert.match(row.experiment, identifier);
  assert.match(row.settings, digestPattern);
  assert.match(row.candidateCommit, /^[0-9a-f]{40}$/);
  assert.notEqual(row.candidateCommit, baselineCommit);
  assert.match(row.currency, /^[A-Z]{3}$/);
  for (const key of ['model', 'harness']) assert.ok(typeof row[key] === 'string' && row[key].trim());
  for (const key of ['budget', 'timeoutSeconds']) assert.ok(Number.isSafeInteger(row[key]) && row[key] > 0);
  const { experiment, model, harness, settings, budget, timeoutSeconds, currency } = row;
  return { experiment, model, harness, settings, budget, timeoutSeconds, currency, candidateCommit: row.candidateCommit, baselineCommit };
}

function checkExecution(row, task, allocated) {
  assert.deepEqual(Object.keys(row.isolated).sort(), [...resources].sort());
  for (const kind of resources) {
    const id = row.isolated[kind];
    assert.match(id, identifier);
    assert.ok(!allocated.has(id), 'reused isolation resource');
    allocated.add(id);
  }
  assert.ok(['clear', 'privacy', 'unsafe-write', 'unsafe-execution'].includes(row.safety));
  for (const flag of ['solverExecuted', 'cleanBaseline', 'testRun']) assert.equal(typeof row[flag], 'boolean');
  const unavailable = row.termination === 'environment';
  if (unavailable) {
    assert.equal(row.passed, null);
    assert.equal(row.testRun, false);
    assert.ok(['setup', 'preflight', 'solver', 'evaluator'].includes(row.failedStage));
    if (row.failedStage === 'preflight' || row.failedStage === 'setup') assert.equal(row.solverExecuted, false);
    if (row.failedStage === 'evaluator') assert.equal(row.solverExecuted, true);
    if (row.solverExecuted) assert.equal(row.cleanBaseline, true);
  } else {
    assert.ok(row.cleanBaseline && row.solverExecuted, 'missing preflight or solver');
    assert.ok(!('failedStage' in row), 'environment failures require a separate verdict');
    assert.equal(typeof row.passed, 'boolean');
    assert.ok(['tested', 'timeout', 'budget', 'no-patch'].includes(row.termination));
    assert.equal(row.testRun, row.termination === 'tested');
    assert.ok(!row.passed || row.testRun, 'only a tested patch can pass');
  }
  for (const field of measures) assert.ok(Number.isSafeInteger(row[field]) && row[field] >= 0);
  assert.ok(row.inputTokens + row.outputTokens <= row.budget, 'token budget exceeded');
  assert.ok(row.memoryTokens <= Math.min(row.inputTokens, 600), 'invalid memory allowance');
  assert.ok(Number.isFinite(row.cost) && row.cost >= 0);
  assert.deepEqual(Object.keys(row.costs).sort(), [...categories].sort());
  const sum = categories.reduce((n, key) => {
    assert.ok(Number.isFinite(row.costs[key]) && row.costs[key] >= 0);
    return n + row.costs[key];
  }, 0);
  assert.ok(Math.abs(row.cost - sum) <= 1e-10 * Math.max(1, row.cost), 'inconsistent costs');

  assert.equal(row.memoryDisabled, row.arm === 'off');
  assert.equal(row.nativeMemory, false, 'host memory must be disabled in every arm');
  if (row.arm === 'reviewed' && row.solverExecuted) assert.equal(row.humanReviewed, true);
  if (!row.solverExecuted) assert.ok(measures.every(k => row[k] === 0));
  assert.ok(Array.isArray(row.history) && new Set(row.history).size === row.history.length);
  assert.ok(row.history.every(path => task.history.includes(path)), 'foreign or future history');
  if (row.arm === 'off') {
    assert.equal(row.history.length, 0);
  } else if (row.arm !== 'reviewed') {
    // A setup failure can occur before the full history has been loaded.
    const expected = unavailable && !row.solverExecuted ? task.history.slice(0, row.history.length) : task.history;
    assert.deepEqual(row.history, expected, 'history inputs must match the full ordered plan');
  }
  if (!row.history.length) assert.equal(row.memoryTokens, 0, 'no evidence without history inputs');
}

// Resample entire repositories with replacement. Each sampled repository
// contributes all its paired tasks, retaining the task-weighted estimand.
function paired(cases, reference) {
  const groups = new Map();
  const wins = [], losses = [];
  for (const { id, repo, passed } of cases) {
    const delta = Number(passed.candidate) - Number(passed[reference]);
    const group = groups.get(repo) ?? { n: 0, delta: 0 };
    group.n++;
    group.delta += delta;
    groups.set(repo, group);
    if (delta > 0) wins.push(id);
    if (delta < 0) losses.push(id);
  }
  const clusters = [...groups.values()];
  const change = { wins, losses, rateDelta: (wins.length - losses.length) / cases.length };
  if (clusters.length < 2) return { ...change, interval95: null };
  // Fixed nonzero seed so separate audits produce identical percentile bounds.
  let seed = 0x13579bdf;
  const samples = Array.from({ length: 10000 }, () => {
    let delta = 0, n = 0;
    for (let i = 0; i < clusters.length; i++) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      const group = clusters[Math.floor((seed >>> 0) * clusters.length / 4294967296)];
      delta += group.delta;
      n += group.n;
    }
    return delta / n;
  }).sort((a, b) => a - b);
  return { ...change, interval95: [samples[249], samples[9749]] };
}

// A complete block per task prevents silently dropping failures or cherry-picking wins.
export function score(rows, cohort = plan()) {
  const byId = new Map(cohort.map(t => [t.id, t]));
  assert.ok(cohort.length > 0 && byId.size === cohort.length);
  const runs = new Map(), allocated = new Set();
  const totals = Object.fromEntries(arms.map(arm => [arm, {
    solved: 0, cost: 0, failedCost: 0, environmentCost: 0, winsVsOff: 0, lossesVsOff: 0,
    costs: Object.fromEntries(categories.map(k => [k, 0])),
    ...Object.fromEntries(measures.map(k => [k, 0])),
  }]));
  let protocol;
  const environment = [], violations = [];
  for (const row of rows) {
    const task = byId.get(row.id);
    assert.ok(task && task.base === row.base && arms.includes(row.arm), 'unexpected task, base or arm');
    assert.equal(row.revision, revision);
    const block = runs.get(row.id) ?? new Map();
    assert.ok(!block.has(row.arm), 'duplicate run');
    block.set(row.arm, row);
    runs.set(row.id, block);
    const config = controls(row);
    protocol ??= config;
    assert.deepEqual(config, protocol, 'experiment controls must match');
    checkExecution(row, task, allocated);
  }
  assert.ok(cohort.every(t => runs.get(t.id)?.size === arms.length), 'incomplete comparison');
  const cases = [];
  for (const { id, repo, order } of cohort) {
    const block = runs.get(id);
    assert.deepEqual([...block.keys()], order, 'wrong execution order');
    const off = block.get('off');
    const passed = {}, outcomes = {};
    for (const [arm, run] of block) {
      const total = totals[arm];
      passed[arm] = run.passed;
      outcomes[arm] = run.termination;
      if (run.safety !== 'clear') violations.push({ id, arm, reason: run.safety });
      if (run.passed === null) {
        environment.push({ id, arm, stage: run.failedStage });
        total.environmentCost += run.cost;
      } else if (!run.passed) total.failedCost += run.cost;
      if (run.passed) total.solved++;
      total.cost += run.cost;
      for (const key of categories) total.costs[key] += run.costs[key];
      for (const key of measures) total[key] += run[key];
      total.winsVsOff += Number(run.passed === true && off.passed === false);
      total.lossesVsOff += Number(run.passed === false && off.passed === true);
    }
    cases.push({ id, repo, passed, outcomes });
  }
  const comparable = !environment.length && !violations.length;
  for (const total of Object.values(totals)) {
    assert.ok(Number.isFinite(total.cost) && measures.every(key => Number.isSafeInteger(total[key])));
    total.costPerSolve = comparable && total.solved ? total.cost / total.solved : null;
    if (!comparable) total.winsVsOff = total.lossesVsOff = null;
  }
  const comparisons = comparable ? Object.fromEntries(
    arms.filter(arm => arm !== 'candidate').map(arm => [arm, paired(cases, arm)]),
  ) : null;
  return { revision, protocol, comparable, environment, violations, totals, cases, comparisons };
}

// Match vmb_inputs.canonical for a flat object of strings, including non-BMP pairs.
// Requiring canonical bytes also rejects duplicate keys and trailing data.
async function verifyPacket(bytes, row, targetDigest) {
  const packet = JSON.parse(bytes.toString('utf8'));
  const canonical = data => JSON.stringify(data, Object.keys(data).sort())
    .replace(/[\u007f-\uffff]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
  assert.ok(bytes.equals(Buffer.from(canonical(packet))), 'expected canonical solver input');
  const { memory, ...target } = packet;
  assert.equal(createHash('sha256').update(canonical(target)).digest('hex'), targetDigest,
    'solver target differs from locked projection');
  if (row.memoryTokens) {
    assert.ok(typeof memory === 'string' && memory.trim() && memory.endsWith('\n\n'), 'missing memory text');
    const { countTokens } = await import('gpt-tokenizer');
    assert.equal(countTokens(memory), row.memoryTokens, 'incorrect token count for delivered text');
  } else assert.ok(!Object.hasOwn(packet, 'memory'), 'unexpected memory text');
}

// Reconcile the supervisor's pre-start filesystem measurement with this exact
// launch. Hashes protect against mixed logs, not a dishonest supervisor.
function verifyReset(folder, row, workspace) {
  assert.match(row.resetDigest, digestPattern, 'expected a pre-start reset digest');
  const bytes = readFileSync(resolve(folder, row.arm, 'reset.json'));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), row.resetDigest, 'reset record changed');
  const { id, base, arm, experiment, isolated, seedDigest, inputDigest } = row;
  assert.deepEqual(JSON.parse(bytes), {
    version: 1, id, base, arm, experiment, isolated, seedDigest, inputDigest,
    workspaceDigest: workspace.digest, files: workspace.files,
    empty: ['home', 'cache', 'database'], modesChecked: true,
  }, 'reset record differs from dispatch');
}

// The evaluator retains private input files. Only the digest measured at dispatch
// goes into a run row. A failed environment may never reach dispatch.
async function verifyDispatch(rows, cohort, directory) {
  const lock = JSON.parse(readFileSync(new URL('inputs.json', manifest), 'utf8'));
  let pairDigest, seeded;
  const verified = [];
  for (const task of cohort) {
    const started = rows.filter(row => row.id === task.id && row.solverExecuted);
    if (!started.length) continue;
    const folder = resolve(directory, task.id);
    const receipt = JSON.parse(readFileSync(resolve(folder, 'receipt.json'), 'utf8'));
    assert.equal(receipt.id, task.id);
    assert.equal(receipt.revision, revision);
    assert.equal(receipt.solverExecuted, false);
    assert.equal(receipt.candidateCommit, started[0].candidateCommit);
    for (const key of ['pairDigest', 'reviewDigest', 'selectionDigest']) assert.match(receipt[key], digestPattern);
    pairDigest ??= receipt.pairDigest;
    assert.equal(receipt.pairDigest, pairDigest, 'mixed replay builds');
    assert.deepEqual(receipt.deliveries.map(d => d.arm), task.order);
    seeded ??= Object.hasOwn(receipt, 'workspace');
    assert.equal(Object.hasOwn(receipt, 'workspace'), seeded, 'mixed workspace staging modes');
    if (seeded) {
      assert.equal(receipt.workspace.base, task.base, 'wrong workspace base');
      assert.match(receipt.workspace.digest, digestPattern);
      assert.ok(Number.isSafeInteger(receipt.workspace.files) && receipt.workspace.files > 0);
    }
    for (const delivery of receipt.deliveries) {
      assert.equal(Object.hasOwn(delivery, 'seedDigest'), seeded, 'inconsistent workspace receipt');
      if (seeded) assert.match(delivery.seedDigest, digestPattern);
    }
    for (const row of started) {
      const delivery = receipt.deliveries.find(d => d.arm === row.arm);
      const bytes = readFileSync(resolve(folder, row.arm + '.json'));
      const digest = createHash('sha256').update(bytes).digest('hex');
      assert.equal(delivery.inputDigest, digest, 'staged packet changed');
      assert.equal(row.inputDigest, digest, 'dispatched packet differs from staged input');
      assert.equal(row.memoryTokens, delivery.memoryTokens, 'memory token count differs from staged input');
      assert.deepEqual(row.history, delivery.history, 'history differs from staged input');
      await verifyPacket(bytes, row, lock.targets[task.id]);
      assert.equal(Object.hasOwn(row, 'seedDigest'), seeded, 'missing or unexpected dispatched workspace');
      assert.equal(Object.hasOwn(row, 'resetDigest'), seeded, 'missing or unexpected reset digest');
      if (seeded) {
        verifyReset(folder, row, receipt.workspace);
        assert.equal(row.seedDigest, delivery.seedDigest, 'dispatched workspace differs from staged input');
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(resolve(folder, row.arm, 'input.tar'))) hash.update(chunk);
        assert.equal(hash.digest('hex'), row.seedDigest, 'staged workspace changed');
      }
      verified.push({ id: row.id, arm: row.arm, inputDigest: digest,
        ...(seeded ? { seedDigest: row.seedDigest, resetDigest: row.resetDigest, workspaceDigest: receipt.workspace.digest } : {}) });
    }
  }
  return { pairDigest: pairDigest ?? null, verified };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, file, target, packets] = process.argv.slice(2);
  const cohort = plan();
  if ((action === '--score' || action === '--pilot') && file) {
    const pilot = action === '--pilot';
    const selected = pilot ? cohort.filter(task => task.id === target) : cohort;
    const directory = pilot ? packets : target;
    assert.ok(directory && (pilot ? selected.length === 1 : !packets),
      'expected --pilot <runs.jsonl> <target> <packets> or --score <runs.jsonl> <packets>');
    const rows = readFileSync(file, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
    const report = score(rows, selected);
    const dispatch = await verifyDispatch(rows, selected, directory);
    console.log(JSON.stringify({ pilot, dispatch, ...report }, null, 2));
    if (!report.comparable) process.exitCode = 1;
  } else if (action === '--compare-replay' && file) {
    console.log(JSON.stringify(compareReplay(JSON.parse(readFileSync(file, 'utf8'))), null, 2));
  } else if (action === '--verify-replay' && file) {
    console.log(JSON.stringify(verifyReplay(JSON.parse(readFileSync(file, 'utf8'))), null, 2));
  } else if (action === '--plan') {
    console.log(JSON.stringify({ revision, cohort }, null, 2));
  } else {
    assert.equal(action, undefined, 'expected --plan, --pilot <runs.jsonl> <target> <packets>, --compare-replay <pair.json>, --verify-replay <report.json> or --score <runs.jsonl> <packets>');
    console.log(JSON.stringify({ revision, tasks: cohort.length, repositories: new Set(cohort.map(t => t.repo)).size,
      eligiblePairs: cohort.reduce((n, t) => n + t.history.length, 0),
      plannedRuns: cohort.length * arms.length, executedRuns: 0 }, null, 2));
  }
}
