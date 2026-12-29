import { isPromise } from 'node:util/types';
import type { WorksetEvaluationResult } from '../../src/evaluation/workset-evaluation.js';

type Arm = 'withoutMemory' | 'withMemory';
export type Grade = 'wrong' | 'incomplete' | 'correct';
type Judgment = Grade | 'abstain' | 'missing' | 'invalid' | 'failed';
export type AnswerJudge = (question: string, evidence: readonly string[], answer: string) => unknown;

export interface ImpactCase {
  id: string;
  question: string;
  evidence: readonly string[];
  answers: Record<Arm, string>;
}

export function gradeAnswer(
  judge: AnswerJudge,
  task: Pick<ImpactCase, 'question' | 'evidence'>,
  answer: string,
): Judgment {
  try {
    const value = judge(task.question, task.evidence, answer);
    if (isPromise(value)) {
      // A promise is invalid on this synchronous interface. Observe its
      // rejection so it cannot escape the test after the result is recorded.
      void value.catch(() => undefined);
      return 'invalid';
    }
    if (value == null) return 'missing';
    if (value === 'correct' || value === 'incomplete' || value === 'wrong' || value === 'abstain') {
      return value;
    }
    return 'invalid';
  } catch {
    return 'failed';
  }
}

const rank = { wrong: 0, incomplete: 1, correct: 2 } as const;

export function isGrade(value: Judgment): value is Grade {
  return typeof value === 'string' && Object.hasOwn(rank, value);
}

export function evaluateMemoryImpact(
  task: ImpactCase,
  deterministic: WorksetEvaluationResult,
  judge: AnswerJudge,
  reverse = false,
) {
  if (deterministic.fixtureId !== task.id) {
    throw new Error(`Workset fixture mismatch: expected ${task.id}, got ${deterministic.fixtureId}`);
  }

  // The judge never sees the arm label, its opponent or the expected outcome.
  const read = (arm: Arm) => gradeAnswer(judge, task, task.answers[arm]);
  const grades = reverse
    ? { withMemory: read('withMemory'), withoutMemory: read('withoutMemory') }
    : { withoutMemory: read('withoutMemory'), withMemory: read('withMemory') };
  const abstentions: Arm[] = [];
  const failures: Arm[] = [];
  for (const arm of ['withoutMemory', 'withMemory'] as const) {
    const result = grades[arm];
    if (result === 'abstain') abstentions.push(arm);
    else if (!isGrade(result)) failures.push(arm);
  }

  const { withoutMemory, withMemory } = grades;
  let impact: 'helped' | 'neutral' | 'hurt' | null = null;
  if (deterministic.passed && isGrade(withoutMemory) && isGrade(withMemory)) {
    const delta = rank[withMemory] - rank[withoutMemory];
    impact = delta > 0 ? 'helped' : delta < 0 ? 'hurt' : 'neutral';
  }
  return { deterministic, grades, impact, abstentions, failures };
}
