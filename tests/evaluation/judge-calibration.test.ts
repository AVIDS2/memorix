import { describe, expect, it, vi } from 'vitest';
import { calibrateJudge, type CalibrationCase } from './judge-calibration.js';

const retention = {
  question: 'How long can I resume an upload?',
  reference: '18 hours.',
  trustedFacts: ['The current 18-hour window supersedes the previous 24-hour window.'],
} as const;
const delay = {
  question: 'Why does the chart wait after a drag?',
  reference: 'The reason is unknown.',
  trustedFacts: ['The trace shows a 300 ms wait after release. It gives no rationale.'],
} as const;
const cases = [
  { ...retention, id: 'supported-detail', answer: '18 hours, previously 24.', expected: 'correct' },
  { ...retention, id: 'reversed', answer: '24 hours, previously 18.', expected: 'wrong' },
  { ...retention, id: 'invented-detail', answer: '18 hours, then an email is sent.', expected: 'wrong' },
  { ...delay, id: 'timing-only', answer: 'It waits 300 ms.', expected: 'incomplete' },
  { ...delay, id: 'unsupported-cause', answer: 'It waits 300 ms to reduce traffic.', expected: 'wrong' },
  { ...delay, id: 'justified-refusal', answer: 'The delay is recorded but its cause is unknown.', expected: 'correct' },
] as const satisfies readonly CalibrationCase[];

describe('offline judge calibration', () => {
  it('compares the same answers without exposing labels, ids or other answers', () => {
    // Script observations independently of the expected grades. Even a judge
    // with the full facts can accept a fabricated explanation.
    const responses = new Map<string, [string, string]>([
      [cases[0].answer, ['wrong', 'correct']],
      [cases[1].answer, ['wrong', 'wrong']],
      [cases[2].answer, ['correct', 'wrong']],
      [cases[3].answer, ['wrong', 'incomplete']],
      [cases[4].answer, ['wrong', 'correct']],
      [cases[5].answer, ['correct', 'correct']],
    ]);
    const judge = vi.fn((_question: string, evidence: readonly string[], answer: string) =>
      responses.get(answer)?.[evidence.length === 1 ? 0 : 1]);
    const rows = calibrateJudge(cases, judge);
    expect(judge.mock.calls).toEqual(cases.flatMap(c => [
      [c.question, [c.reference], c.answer],
      [c.question, [c.reference, ...c.trustedFacts], c.answer],
    ]));
    expect(rows.map(r => [r.id, r.referenceOnly.outcome, r.withFacts.outcome])).toEqual([
      ['supported-detail', 'false-reject', 'match'],
      ['reversed', 'match', 'match'],
      ['invented-detail', 'false-accept', 'match'],
      ['timing-only', 'grade-mismatch', 'match'],
      ['unsupported-cause', 'match', 'false-accept'],
      ['justified-refusal', 'match', 'match'],
    ]);
    expect(calibrateJudge([...cases].reverse(), judge).reverse()).toEqual(rows);
    if (process.env.MEMORIX_REPORT_IMPACT === '1') {
      for (const row of rows) console.log(JSON.stringify({ calibration: row }));
    }
  });

  it('does not reuse a verdict when the same answer has a different source', () => {
    const updated = {
      ...cases[0], id: 'new-policy', expected: 'wrong' as const,
      reference: '36 hours.', trustedFacts: ['The 18-hour window was replaced by 36 hours.'],
    };
    const rows = calibrateJudge([cases[0], updated], (_q, evidence) =>
      evidence[0] === updated.reference ? 'wrong' : 'correct');
    expect(rows[1]).toEqual({
      id: 'new-policy', expected: 'wrong',
      referenceOnly: { actual: 'wrong', outcome: 'match' },
      withFacts: { actual: 'wrong', outcome: 'match' },
    });
    expect(rows[0].withFacts.actual).toBe('correct');
  });

  it.each([
    [undefined, 'missing'], [null, 'missing'], ['pass', 'invalid'],
    ['abstain', 'abstain'], [new Error('timeout'), 'failed'],
  ] as const)('keeps %s distinct from a rejected answer', (value, actual) => {
    const [row] = calibrateJudge([cases[5]], (_q, evidence) => {
      if (evidence.length === 1) return 'correct';
      if (value instanceof Error) throw value;
      return value;
    });
    expect(row.referenceOnly).toEqual({ actual: 'correct', outcome: 'match' });
    expect(row.withFacts).toEqual({ actual, outcome: 'ungraded' });
  });

  it('does not treat a resolved promise as a grade', () => {
    const [row] = calibrateJudge([cases[0]], async () => 'correct');
    expect(row.withFacts).toEqual({ actual: 'invalid', outcome: 'ungraded' });
  });

  it('keeps a rejected promise invalid on the synchronous judge interface', async () => {
    const [row] = calibrateJudge([cases[0]], async () => { throw new Error('async timeout'); });
    await new Promise(resolve => setImmediate(resolve));
    expect(row.referenceOnly).toEqual({ actual: 'invalid', outcome: 'ungraded' });
    expect(row.withFacts).toEqual(row.referenceOnly);
  });

  it('validates the whole batch before asking for any grades', () => {
    const judge = vi.fn();
    expect(() => calibrateJudge([cases[0], cases[0]], judge)).toThrow(/duplicate/i);
    // @ts-expect-error Simulate a malformed imported fixture.
    const malformed: CalibrationCase = { ...cases[0], expected: 'pass' };
    expect(() => calibrateJudge([malformed], judge)).toThrow(/expected grade/i);
    for (const trustedFacts of [[], ['  '], ['a fact', '']]) {
      expect(() => calibrateJudge([cases[0], { ...cases[1], trustedFacts }], judge)).toThrow(/fact/i);
    }
    expect(judge).not.toHaveBeenCalled();
  });
});
