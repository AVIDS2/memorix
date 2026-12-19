import { describe, expect, it } from 'vitest';
import { arms, plan, revision, score } from '../../scripts/benchmark-experience.mjs';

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
