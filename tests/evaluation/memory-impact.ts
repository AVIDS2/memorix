import type { WorksetEvaluationResult } from '../../src/evaluation/workset-evaluation.js';

type Arm = 'withoutMemory' | 'withMemory';
type Grade = 'wrong' | 'incomplete' | 'correct';
type Judgment = Grade | 'abstain' | 'missing' | 'invalid' | 'failed';
export type AnswerJudge = (question: string, evidence: readonly string[], answer: string) => unknown;

export interface ImpactCase {
  id: string;
  question: string;
  evidence: readonly string[];
  answers: Record<Arm, string>;
}

function grade(judge: AnswerJudge, task: ImpactCase, answer: string): Judgment {
  try {
    const value = judge(task.question, task.evidence, answer);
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

function isGrade(value: Judgment): value is Grade {
  return Object.hasOwn(rank, value);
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
  const read = (arm: Arm) => grade(judge, task, task.answers[arm]);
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
