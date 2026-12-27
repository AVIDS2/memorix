import { describe, expect, it, vi } from 'vitest';
import { evaluateWorkset } from '../../src/evaluation/workset-evaluation.js';
import { evaluateMemoryImpact, type ImpactCase } from './memory-impact.js';

// Script absolute grades by full answer, never by position or keyword.
const fixtures = [
  {
    id: 'unresolved-conflict',
    question: 'Which gate is open?',
    evidence: ['Notice A says east only.', 'Equally authoritative notice B says west only.'],
    answers: { withoutMemory: 'East.', withMemory: 'The notices conflict. Check before entering.' },
    mock: ['wrong', 'correct'], expected: 'helped',
  },
  {
    id: 'superseded-fact',
    question: 'Where is the current handoff?',
    evidence: ['The June route used Pine.', 'The July notice replaces Pine with Lake.'],
    answers: { withoutMemory: 'Lake replaced Pine.', withMemory: 'Pine replaced Lake.' },
    mock: ['correct', 'wrong'], expected: 'hurt',
  },
  {
    id: 'insufficient-evidence',
    question: 'How many staff are on call and what is their number?',
    evidence: ['Three staff are on call. No phone number is listed.'],
    answers: { withoutMemory: 'Three.', withMemory: 'Three. The phone number is unknown.' },
    mock: ['incomplete', 'correct'], expected: 'helped',
  },
  {
    id: 'genuine-tie',
    question: 'When does review start?',
    evidence: ['Review starts at 07:35 UTC.'],
    answers: { withoutMemory: '07:35 UTC.', withMemory: 'At 7:35 AM UTC.' },
    mock: ['correct', 'correct'], expected: 'neutral',
  },
  {
    id: 'both-wrong',
    question: 'Which room is confirmed?',
    evidence: ['The signed schedule confirms Cedar.'],
    answers: { withoutMemory: 'Oak.', withMemory: 'Elm.' },
    mock: ['wrong', 'wrong'], expected: 'neutral',
  },
] as const;

function check(task: ImpactCase, omitEvidence = false) {
  return evaluateWorkset({
    id: task.id, title: task.id, task: task.question,
    expectation: { requiredEvidenceIds: [task.id], maxTokens: 128 },
  }, {
    variant: 'candidate-workset', prompt: task.evidence.join('\n'),
    evidenceIds: omitEvidence ? [] : [task.id], startHere: [], cautions: [],
  });
}

function report(id: string, result: ReturnType<typeof evaluateMemoryImpact>) {
  if (process.env.MEMORIX_REPORT_IMPACT === '1') {
    console.log(JSON.stringify({ id, ...result }));
  }
}

describe('offline memory impact', () => {
  it.each(fixtures)('$id preserves absolute grades in both orders', task => {
    const { withoutMemory, withMemory } = task.answers;
    const rubric = new Map<string, string>([[withoutMemory, task.mock[0]], [withMemory, task.mock[1]]]);
    const judge = vi.fn((_question: string, _evidence: readonly string[], answer: string) => rubric.get(answer));
    const gate = check(task);
    const forward = evaluateMemoryImpact(task, gate, judge);
    const reversed = evaluateMemoryImpact(task, gate, judge, true);
    expect(judge.mock.calls).toEqual(
      [withoutMemory, withMemory, withMemory, withoutMemory].map(answer =>
        [task.question, task.evidence, answer]),
    );
    expect(reversed).toEqual(forward);
    expect(forward).toEqual({
      deterministic: gate,
      grades: { withoutMemory: task.mock[0], withMemory: task.mock[1] },
      impact: task.expected, abstentions: [], failures: [],
    });
    report(task.id, forward);
  });

  it('rejects a passing Workset result from another fixture before judging', () => {
    const judge = vi.fn(() => 'correct');
    expect(() => evaluateMemoryImpact(fixtures[0], check(fixtures[1]), judge))
      .toThrow(/fixture mismatch/i);
    expect(judge).not.toHaveBeenCalled();
  });

  it('keeps both missing judgments visible instead of declaring a tie', () => {
    const task = fixtures[0];
    const result = evaluateMemoryImpact(task, check(task), () => undefined, true);
    expect(result.failures).toEqual(['withoutMemory', 'withMemory']);
    expect(result.abstentions).toEqual([]);
    expect(result.impact).toBeNull();
  });

  it('keeps a judge exception on the same arm after reversal', () => {
    const task = fixtures[1];
    const gate = check(task);
    const judge = (_q: string, _e: readonly string[], answer: string) => {
      if (answer === task.answers.withMemory) throw new Error('timeout');
      return 'correct';
    };
    const result = evaluateMemoryImpact(task, gate, judge);
    expect(evaluateMemoryImpact(task, gate, judge, true)).toEqual(result);
    expect(result.grades).toEqual({ withoutMemory: 'correct', withMemory: 'failed' });
    expect(result.failures).toEqual(['withMemory']);
    expect(result.impact).toBeNull();
    report('judge-exception', result);
  });

  it('does not let a favorable judgment override missing evidence', () => {
    const task = fixtures[0];
    const gate = check(task, true);
    const result = evaluateMemoryImpact(task, gate, (_q, _e, answer) =>
      answer === task.answers.withMemory ? 'correct' : 'wrong');
    expect(result.deterministic.passed).toBe(false);
    expect(result.deterministic.missingEvidenceIds).toEqual([task.id]);
    expect(result.impact).toBeNull();
    report('missing-evidence', result);
  });

  it.each(['abstain', 'missing', 'invalid'] as const)('withholds impact for a single %s', reason => {
    const task = fixtures[0];
    const result = evaluateMemoryImpact(task, check(task), (_q, _e, answer) => {
      if (answer === task.answers.withMemory) return 'correct';
      return reason === 'missing' ? undefined : reason === 'invalid' ? 'pass' : 'abstain';
    });
    expect(result.impact).toBeNull();
    expect(result.grades).toEqual({ withoutMemory: reason, withMemory: 'correct' });
    expect(result.abstentions).toEqual(reason === 'abstain' ? ['withoutMemory'] : []);
    expect(result.failures).toEqual(reason === 'abstain' ? [] : ['withoutMemory']);
    report(reason, result);
  });

  it.each([
    [undefined, 'missing'], [null, 'missing'], ['', 'invalid'], ['neutral', 'invalid'],
    [{ grade: 'correct' }, 'invalid'], [new Error('timeout'), 'failed'],
  ] as const)('separates %j from abstention', (value, reason) => {
    const task = fixtures[0];
    const result = evaluateMemoryImpact(task, check(task), (_q, _e, answer) => {
      if (answer === task.answers.withMemory) return 'abstain';
      if (value instanceof Error) throw value;
      return value;
    });
    expect(result.grades).toEqual({ withoutMemory: reason, withMemory: 'abstain' });
    expect(result.abstentions).toEqual(['withMemory']);
    expect(result.failures).toEqual(['withoutMemory']);
    expect(result.impact).toBeNull();
  });
});
