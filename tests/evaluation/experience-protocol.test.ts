import { describe, expect, it } from 'vitest';
import replay from '../fixtures/vibemem/retrieval.json';
import { arms, plan, revision, score, verifyReplay } from '../../scripts/benchmark-experience.mjs';

describe('paired engineering experience evaluation', () => {
  const cohort = plan();
  const sample = cohort[0];
  const runs = arms.map((arm: string) => ({
    id: sample.id, base: sample.base, revision, arm,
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
