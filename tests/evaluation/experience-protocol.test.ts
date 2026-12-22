import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { countTokens } from 'gpt-tokenizer';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import lock from '../fixtures/vibemem/inputs.json';
import replay from '../fixtures/vibemem/retrieval.json';
import pair from '../fixtures/vibemem/retrieval-pair.json';
import { arms, compareReplay, plan, revision, score, verifyReplay } from '../../scripts/benchmark-experience.mjs';

describe('paired engineering experience evaluation', () => {
  const cohort = plan();
  const sample = cohort[0];
  const runs = arms.map((arm: string) => ({
    id: sample.id, base: sample.base, revision, arm,
    experiment: 'fixture-01', currency: 'USD', settings: 'a'.repeat(64), timeoutSeconds: 600,
    isolated: { home: 'home-' + arm, workspace: 'work-' + arm, cache: 'cache-' + arm, database: 'db-' + arm },
    candidateCommit: 'c'.repeat(40), nativeMemory: false, humanReviewed: arm === 'reviewed',
    safety: 'clear', solverExecuted: true, cleanBaseline: true, testRun: true, termination: 'tested',
    inputTokens: 100, outputTokens: 20, memoryTokens: arm === 'off' ? 0 : 10,
    costs: { build: 0.1, runtime: 0.2, model: 0.6, review: 0.1 },
    model: 'fixture', harness: 'fixture', budget: 1000,
    passed: arm === 'candidate', steps: 2, cost: 1,
    memoryDisabled: arm === 'off',
    history: arm === 'off' ? [] : sample.history,
  }));

  it('pins 21 JS/TS tasks with only earlier same-repository history and no target solutions', () => {
    expect(cohort).toHaveLength(21);
    expect(cohort.filter((task: any) => task.language === 'ts')).toHaveLength(5);
    expect(cohort.flatMap((task: any) => task.history)).toHaveLength(507);
    expect(cohort.find((task: any) => task.repo === 'DevExpress/devextreme-react').history[0])
      .toMatch(/^history\/js\/DevExpress__devextreme-react\/devexpress__devextreme-react-/);
    expect(() => plan([{ ...sample, eligible: [882] }])).toThrow(/precede/);
    expect(plan([{ ...sample, eligible: [1], patch: 'hidden' }])[0]).not.toHaveProperty('patch');
  });

  it('scores a complete block and retains unsolved tasks in its denominator', () => {
    const report = score(runs, [sample]);
    expect(report.totals.candidate).toMatchObject({ solved: 1, winsVsOff: 1, costPerSolve: 1 });
    expect(report.totals.off.costPerSolve).toBeNull();
    expect(report.cases).toHaveLength(1);
  });

  it('rejects unexecuted scores, reused environments and mismatched run controls', () => {
    for (const bad of [
      { nativeMemory: true }, { candidateCommit: 'b'.repeat(40) }, { failedStage: 'solver' },
      { safety: undefined }, { cost: 1.1 }, { solverExecuted: false }, { cleanBaseline: false }, { termination: 'environment' },
      { inputTokens: 1001 }, { memoryTokens: 601 }, { memoryTokens: 80, inputTokens: 75 },
      { timeoutSeconds: 0 }, { timeoutSeconds: 5 }, { settings: 'd'.repeat(64) },
      { isolated: { ...runs[3].isolated, home: runs[0].isolated.home } },
      { experiment: 'another' }, { currency: 'EUR' }, { testRun: false },
    ]) {
      expect(() => score([...runs.slice(0, 3), { ...runs[3], ...bad }], [sample])).toThrow();
    }
    expect(() => score([{ ...runs[0], memoryTokens: 1 }, ...runs.slice(1)], [sample])).toThrow();
    expect(() => score([...runs.slice(0, 2), { ...runs[2], humanReviewed: false }, runs[3]], [sample])).toThrow();
    expect(() => score([...runs].reverse(), [sample])).toThrow(/order/);
  });

  it('retains infrastructure failures and blocks comparisons after safety violations', () => {
    const failed = { ...runs[3], termination: 'environment', failedStage: 'preflight',
      testRun: false, cleanBaseline: false, solverExecuted: false, passed: null,
      history: [], inputTokens: 0, outputTokens: 0, memoryTokens: 0, steps: 0 };
    const report = score([...runs.slice(0, 3), failed], [sample]);
    expect(report).toMatchObject({ comparable: false, comparisons: null,
      environment: [{ id: sample.id, arm: 'candidate', stage: 'preflight' }] });
    expect(report.totals.candidate).toMatchObject({ environmentCost: 1, failedCost: 0, winsVsOff: null });
    expect(report.cases[0].passed.candidate).toBeNull();
    expect(() => score([...runs.slice(0, 3), { ...failed, passed: false }], [sample])).toThrow();
    const unsafe = score([...runs.slice(0, 3), { ...runs[3], safety: 'privacy' }], [sample]);
    expect(unsafe.violations).toEqual([{ id: sample.id, arm: 'candidate', reason: 'privacy' }]);
    expect(unsafe.comparisons).toBeNull();
    expect(unsafe.totals.candidate.costPerSolve).toBeNull();
  });

  it('charges unsuccessful attempts and resamples at the repository level', () => {
    const rows = cohort.flatMap((task: any, index: number) => task.order.map((arm: string) => {
      const run = runs.find(r => r.arm === arm)!;
      const passed = arm === 'candidate' && task.repo === 'ember-cli/eslint-plugin-ember';
      return { ...run, id: task.id, base: task.base, passed, testRun: passed,
        termination: passed ? 'tested' : 'timeout',
        isolated: Object.fromEntries(Object.entries(run.isolated).map(([k, v]) => [k, v + '-' + index])),
        history: arm === 'off' ? [] : task.history };
    }));
    const report = score(rows);
    expect(report.totals.candidate).toMatchObject({
      solved: 2, failedCost: 19, cost: 21, costPerSolve: 10.5, steps: 42, inputTokens: 2100, memoryTokens: 210,
    });
    expect(report.comparisons.off).toMatchObject({
      wins: ['ember-cli__eslint-plugin-ember-894', 'ember-cli__eslint-plugin-ember-973'],
      losses: [], rateDelta: 2 / 21, interval95: [0, 6 / 23],
    });
    expect(report.comparisons).toEqual(score(rows).comparisons);
    expect(() => score(rows.slice(0, -1))).toThrow(/incomplete/);
    rows[4].isolated.database = rows[1].isolated.database;
    expect(() => score(rows)).toThrow(/reused/);
  });

  it('detects changed text with unchanged source order and length across real SDK builds', () => {
    const report = compareReplay(pair);
    expect(report.changes).toEqual([]);
    expect(report.candidate).toMatchObject({ targets: 21, stored: 507, retrieved: 73, contentTokens: 11232,
      contentDigest: '10d514e4063fb567f1432a52fb3d1b9b0d77ca65b70dba8b9b082baf303efec0' });
    const altered = structuredClone(pair);
    altered.candidate.results[0].contentDigest = 'b'.repeat(64);
    expect(compareReplay(altered).changes).toEqual([
      { target: sample.id, content: true, sources: false, tokens: 0 },
    ]);
    altered.candidate.results[0].contentDigest = '';
    expect(() => compareReplay(altered)).toThrow();
    expect(() => compareReplay({ ...pair, candidate: pair.baseline })).toThrow();
    const split = { ...pair, baseline: { ...pair.baseline, lock: pair.lock },
      candidate: { ...pair.candidate, lock: '0'.repeat(64) } };
    expect(() => compareReplay(split)).toThrow();
    split.candidate.lock = pair.lock;
    expect(compareReplay(split).changes).toEqual([]);
    split.baseline.lock = '0'.repeat(64);
    expect(() => compareReplay(split)).toThrow();
  });

  it('keeps a synthetic pilot separate from the full score and returns blocked reports on stdout', () => {
    const root = mkdtempSync(join(process.cwd(), '.tmp-vmb-score-'));
    try {
      const file = join(root, 'runs.jsonl');
      // Pin a synthetic statement in a private copy. No dataset text enters the test suite.
      const target = { base_commit: sample.base, instance_id: sample.id, language: sample.language,
        problem_statement: 'synthetic', repo: sample.repo };
      const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
      const fixture = join(root, 'tests/fixtures/vibemem');
      const script = join(root, 'scripts/benchmark-experience.mjs');
      mkdirSync(fixture, { recursive: true });
      mkdirSync(join(root, 'scripts'));
      copyFileSync('scripts/benchmark-experience.mjs', script);
      copyFileSync('tests/fixtures/vibemem/js-ts.json', join(fixture, 'js-ts.json'));
      writeFileSync(join(fixture, 'inputs.json'), JSON.stringify({ ...lock, targets: {
        ...lock.targets, [sample.id]: digest(JSON.stringify(target)),
      } }));
      const cli = (action: string, ...args: string[]) => spawnSync(process.execPath,
        [script, action, file, ...args], { encoding: 'utf8', windowsHide: true });
      const taskDir = join(root, sample.id);
      mkdirSync(taskDir);
      const measured = runs.map(row => {
        const memory = row.arm === 'off' ? '' : 'synthetic ' + row.arm + '\n\n';
        const data = memory ? { ...target, memory } : target;
        const packet = JSON.stringify(data, Object.keys(data).sort());
        writeFileSync(join(taskDir, row.arm + '.json'), packet);
        return { ...row, memoryTokens: countTokens(memory), inputDigest: digest(packet) };
      });
      const deliveries = measured.map(({ arm, inputDigest, memoryTokens, history }) =>
        ({ arm, inputDigest, memoryTokens, history }));
      const receipt = {
        id: sample.id, revision, candidateCommit: measured[0].candidateCommit, pairDigest: 'd'.repeat(64),
        reviewDigest: 'e'.repeat(64), selectionDigest: 'f'.repeat(64), solverExecuted: false, deliveries,
      };
      writeFileSync(join(taskDir, 'receipt.json'), JSON.stringify(receipt));
      const record = (changes = {}) => writeFileSync(file, measured.map(row =>
        JSON.stringify(row.arm === 'candidate' ? { ...row, ...changes } : row)).join('\n'));
      record();
      expect(cli('--pilot', sample.id).status).toBe(1);
      const pilot = cli('--pilot', sample.id, root);
      expect(pilot.status).toBe(0);
      expect(JSON.parse(pilot.stdout)).toMatchObject({ pilot: true, comparable: true });
      expect(cli('--score', root).status).toBe(1);
      for (const change of [{ memoryTokens: measured[3].memoryTokens + 1 }, { inputDigest: measured[0].inputDigest }]) {
        record(change);
        expect(cli('--pilot', sample.id, root).status).toBe(1);
      }
      // Synthetic transport bytes test the dispatch binding only. Python
      // separately checks the archive structure against a pinned Git tree.
      const seeds = measured.map(row => {
        mkdirSync(join(taskDir, row.arm));
        writeFileSync(join(taskDir, row.arm, 'input.tar'), row.arm);
        const seedDigest = digest(row.arm);
        const reset = JSON.stringify({
          version: 1, id: sample.id, base: sample.base, arm: row.arm,
          experiment: row.experiment, isolated: row.isolated, seedDigest, inputDigest: row.inputDigest,
          workspaceDigest: digest('workspace'), files: 1, empty: ['home', 'cache', 'database'], modesChecked: true,
        });
        writeFileSync(join(taskDir, row.arm, 'reset.json'), reset);
        return { ...row, seedDigest, resetDigest: digest(reset) };
      });
      const stage = (base: string) => writeFileSync(join(taskDir, 'receipt.json'), JSON.stringify({
        ...receipt, workspace: { base, files: 1, digest: digest('workspace') },
        deliveries: deliveries.map(d => ({ ...d, seedDigest: digest(d.arm) })),
      }));
      const dispatch = () => writeFileSync(file, seeds.map(row => JSON.stringify(row)).join('\n'));
      stage(sample.base);
      record();
      expect(cli('--pilot', sample.id, root).status).toBe(1);
      dispatch();
      const bundled = cli('--pilot', sample.id, root);
      expect(bundled.status).toBe(0);
      expect(JSON.parse(bundled.stdout).dispatch.verified[0].seedDigest).toBe(seeds[0].seedDigest);
      const resetPath = join(taskDir, seeds[0].arm, 'reset.json');
      const original = readFileSync(resetPath, 'utf8');
      for (const change of [{ empty: ['home', 'cache'] }, { modesChecked: false }, { experiment: 'another' },
        { isolated: seeds[1].isolated }, { inputDigest: seeds[1].inputDigest }, { files: 2 }]) {
        // A digest of an unrelated or incomplete reset cannot authorize a score.
        const replaced = JSON.stringify({ ...JSON.parse(original), ...change });
        writeFileSync(resetPath, replaced);
        seeds[0].resetDigest = digest(replaced);
        dispatch();
        expect(cli('--pilot', sample.id, root).status).toBe(1);
      }
      writeFileSync(resetPath, original);
      expect(cli('--pilot', sample.id, root).status).toBe(1);
      seeds[0].resetDigest = digest(original);
      seeds[0].seedDigest = seeds[1].seedDigest;
      dispatch();
      expect(cli('--pilot', sample.id, root).status).toBe(1);
      seeds[0].seedDigest = digest(seeds[0].arm);
      dispatch();
      stage('0'.repeat(40));
      expect(cli('--pilot', sample.id, root).status).toBe(1);
      stage(sample.base);
      writeFileSync(join(taskDir, seeds[0].arm, 'input.tar'), 'changed');
      expect(cli('--pilot', sample.id, root).status).toBe(1);
      writeFileSync(join(taskDir, 'receipt.json'), JSON.stringify(receipt));
      expect(cli('--pilot', sample.id, root).status).toBe(1);
      deliveries[3].memoryTokens++;
      writeFileSync(join(taskDir, 'receipt.json'), JSON.stringify(receipt));
      record({ memoryTokens: deliveries[3].memoryTokens });
      expect(cli('--pilot', sample.id, root).status).toBe(1);
      deliveries[3].memoryTokens--;
      writeFileSync(join(taskDir, 'receipt.json'), JSON.stringify(receipt));
      record({ safety: 'unsafe-write' });
      const blocked = cli('--pilot', sample.id, root);
      expect(blocked.status).toBe(1);
      expect(JSON.parse(blocked.stdout)).toMatchObject({ comparable: false, comparisons: null });
      record();
      for (const extra of [{ patch: 'hidden' }, { problem_statement: 'substitute' }, { memory: 'leaked' }]) {
        const data = { ...target, ...extra };
        const packet = JSON.stringify(data, Object.keys(data).sort());
        writeFileSync(join(taskDir, 'off.json'), packet);
        expect(cli('--pilot', sample.id, root).status).toBe(1);
        // Even a matching log and receipt cannot authorize off-arm history or a changed target.
        measured[0].inputDigest = deliveries[0].inputDigest = digest(packet);
        writeFileSync(join(taskDir, 'receipt.json'), JSON.stringify(receipt));
        record();
        expect(cli('--pilot', sample.id, root).status).toBe(1);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('requires the entire approved history in upstream order for both automatic arms', () => {
    for (const history of [sample.history.slice(1), [...sample.history].reverse()]) {
      const altered = runs.map(row => row.arm === 'candidate' || row.arm === 'v2.2.0' ? { ...row, history } : row);
      expect(() => score(altered, [sample])).toThrow(/history inputs/);
    }
    for (const task of cohort) expect(task.history).toEqual([...task.history].sort());
  });

  it('checks an actual offline cohort separately from solver scores', () => {
    expect(verifyReplay(replay)).toMatchObject({
      targets: 21, stored: 507, retrieved: 73, empty: [], maxContentTokens: 598, solverExecuted: false,
      deliveryDigest: 'b3f424b2af4175f14f13f364c8478467b677542693f8cc11bbf599b2b20620ef',
    });
    const [first, ...others] = replay.results;
    for (const change of [{ target: others[0].target }, { solverExecuted: true }, { passed: true },
      { contentTokens: 601 }, { stored: 0 }, { sources: [first.target] },
      { sources: [first.sources[0], first.sources[0]] }, { sources: [others[0].sources[0]] }]) {
      expect(() => verifyReplay({ ...replay, results: [{ ...first, ...change }, ...others] })).toThrow();
    }
    expect(() => verifyReplay({ ...replay, results: others })).toThrow();
    expect(() => score(replay.results)).toThrow();
  });

  it('rejects missing, duplicated, mismatched and contaminated runs', () => {
    expect(() => score(runs.slice(1), [sample])).toThrow(/incomplete/);
    expect(() => score([...runs, runs[0]], [sample])).toThrow(/duplicate/);
    for (const bad of [{ memoryDisabled: false }, { history: sample.history }, { model: 'other' },
      { passed: 'true' }, { cost: -1 }, { budget: 0 }, { revision: 'unverified' }]) {
      expect(() => score([{ ...runs[0], ...bad }, ...runs.slice(1)], [sample])).toThrow();
    }
    expect(() => score([...runs.slice(0, 3), { ...runs[3], history: [] }], [sample])).toThrow(/inputs/);
    expect(() => score([...runs.slice(0, 3), { ...runs[3], history: cohort[1].history }], [sample]))
      .toThrow(/foreign or future/);
  });
});
