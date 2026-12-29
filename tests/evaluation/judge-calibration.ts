import { gradeAnswer, isGrade, type AnswerJudge, type Grade } from './memory-impact.js';

export interface CalibrationCase {
  id: string;
  question: string;
  reference: string;
  // Fixture-authorized facts, independent of the retrieval result under test.
  trustedFacts: readonly string[];
  answer: string;
  expected: Grade;
}

function classify(actual: ReturnType<typeof gradeAnswer>, expected: Grade) {
  if (!isGrade(actual)) return 'ungraded';
  if (actual === expected) return 'match';
  if (actual === 'correct') return 'false-accept';
  if (expected === 'correct') return 'false-reject';
  return 'grade-mismatch';
}

export function calibrateJudge(cases: readonly CalibrationCase[], judge: AnswerJudge) {
  const ids = new Set<string>();
  for (const c of cases) {
    if (!c.id.trim() || ids.has(c.id)) throw new Error(`Empty or duplicate calibration id: ${c.id}`);
    ids.add(c.id);
    if (!isGrade(c.expected)) throw new Error(`Invalid expected grade: ${c.id}`);
    if (!c.reference.trim() || !c.trustedFacts.length || c.trustedFacts.some(f => !f.trim())) {
      throw new Error(`Missing reference or trusted fact: ${c.id}`);
    }
  }

  return cases.map(({ id, question, reference, trustedFacts, answer, expected }) => {
    const check = (evidence: string[]) => {
      const actual = gradeAnswer(judge, { question, evidence }, answer);
      return { actual, outcome: classify(actual, expected) };
    };
    return {
      id, expected,
      referenceOnly: check([reference]),
      withFacts: check([reference, ...trustedFacts]),
    };
  });
}
