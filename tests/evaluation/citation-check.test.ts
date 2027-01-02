import { describe, expect, it, vi } from 'vitest';
import { evaluateWorkset } from '../../src/evaluation/workset-evaluation.js';
import { checkCitations, evaluateCitedMemoryImpact } from './citation-check.js';
import { evaluateMemoryImpact } from './memory-impact.js';

const wash = { sourceId: 'machine', quote: 'Wash takes 35 min.' };
const dry = { sourceId: 'machine', quote: 'Dry takes 50 min.' };
const cost = { sourceId: 'fees', quote: '烘干收费六元。' };
const fixture = {
  fixtureId: 'dryer',
  sources: [
    { id: 'machine', text: wash.quote + ' ' + dry.quote },
    { id: 'fees', text: cost.quote },
    { id: 'elsewhere', text: dry.quote },
  ],
  visibleIds: ['machine', 'fees'],
  required: [[dry], [cost]],
};
const task = {
  id: 'dryer', question: 'Drying time and price?',
  evidence: [dry.quote, cost.quote],
  answers: { withoutMemory: 'Unknown.', withMemory: '50 minutes, six yuan.' },
};
function cited(withMemory: unknown) {
  return { ...task, answers: { ...task.answers, withMemory } };
}
const gate = evaluateWorkset({
  id: task.id, title: 'Dryer', task: task.question, expectation: { maxTokens: 50 },
}, { variant: 'candidate-workset', prompt: 'Dryer', evidenceIds: ['machine', 'fees'], startHere: [], cautions: [] });

describe('offline citation checks', () => {
  it.each([
    { selection: [cost, dry], result: 'supported' },
    { selection: [dry], result: 'incomplete' },
    { selection: [wash, cost], result: 'unexpected-quote' },
    { selection: [cost, dry, wash], result: 'unexpected-quote' },
    { selection: [{ ...dry, sourceId: 'elsewhere' }, cost], result: 'out-of-scope' },
    { selection: [{ ...dry, sourceId: 'unknown' }, cost], result: 'out-of-scope' },
    { selection: [{ ...dry, sourceId: 'fees' }, cost], result: 'quote-mismatch' },
    { selection: [{ ...dry, quote: 'Dry takes 35 min.' }, cost], result: 'quote-mismatch' },
    { selection: [dry, { ...cost, quote: '烘干收费六元' }], result: 'unexpected-quote' },
    { selection: 'insufficient', result: 'false-insufficiency' },
    { selection: [dry, dry], result: 'invalid' },
    { selection: [dry, 'insufficient'], result: 'invalid' },
    { selection: [{ ...dry, quote: ' ' }], result: 'invalid' },
    { selection: [], result: 'invalid' },
    { selection: null, result: 'invalid' },
  ])('reports $result for $selection', ({ selection, result }) => {
    expect(checkCitations(fixture, selection)).toBe(result);
  });

  it('accepts explicit insufficiency only when required evidence is unavailable', () => {
    const partial = { ...fixture, visibleIds: ['machine'] };
    expect(checkCitations(partial, 'insufficient')).toBe('insufficient');
    expect(checkCitations(partial, [dry, cost])).toBe('out-of-scope');
    expect(checkCitations(partial, [dry])).toBe('incomplete');
    expect(checkCitations({ ...fixture, visibleIds: [] }, 'insufficient')).toBe('insufficient');
  });

  it('allows multiple distinct required excerpts from the same source', () => {
    expect(checkCitations({ ...fixture, required: [[wash], [dry]] }, [dry, wash])).toBe('supported');
  });

  it('rejects broken fixtures before invoking the judge', () => {
    const judge = vi.fn();
    for (const invalid of [
      { sources: [...fixture.sources, fixture.sources[0]] },
      { fixtureId: 'another' }, { required: [] }, { required: [[dry], [dry]] }, { visibleIds: ['ghost'] },
      { required: [[{ ...dry, sourceId: 'ghost' }]] }, { required: [[{ ...dry, quote: 'invented' }]] },
    ]) {
      expect(() => evaluateCitedMemoryImpact(cited([dry]), gate, judge, { ...fixture, ...invalid })).toThrow();
    }
    expect(judge).not.toHaveBeenCalled();
  });

  it('uses only authorized alternatives when deciding whether evidence is missing', () => {
    const other = { ...dry, sourceId: 'elsewhere' };
    const visibleIds = ['elsewhere', 'fees'];
    const allowed = { ...fixture, visibleIds, required: [[dry, other], [cost]] };
    expect(checkCitations(allowed, 'insufficient')).toBe('false-insufficiency');
    expect(checkCitations(allowed, [other, cost])).toBe('supported');
    expect(checkCitations({ ...fixture, visibleIds }, [other, cost])).toBe('unexpected-quote');
  });

  it.each([
    { citations: [wash, cost], status: 'unexpected-quote' },
    { citations: [{ ...dry, sourceId: 'elsewhere' }, cost], status: 'out-of-scope' },
    { citations: [{ ...dry, quote: 'Dry takes 15 min.' }, cost], status: 'quote-mismatch' },
    { citations: [dry], status: 'incomplete' },
  ])('blocks false credit from a permissive judge: $status', ({ citations, status }) => {
    const judge = vi.fn((_question: string, _facts: readonly string[], answer: string) =>
      answer === task.answers.withoutMemory ? 'wrong' : 'correct');
    const answers = { ...task.answers, withMemory: citations.map(c => c.quote).join('\n') };
    expect(evaluateMemoryImpact({ ...task, answers }, gate, judge).impact).toBe('helped');
    judge.mockClear();
    const result = evaluateCitedMemoryImpact(cited(citations), gate, judge, fixture);
    expect(result).toEqual({ deterministic: gate, citationCheck: status, impact: null });
    expect(judge).not.toHaveBeenCalled();
  });

  it('grades the verified excerpts themselves and preserves the original scoring order', () => {
    const judge = vi.fn((_q: string, _facts: readonly string[], answer: string) =>
      answer === task.answers.withoutMemory ? 'wrong' : 'correct');
    const expected = evaluateMemoryImpact(task, gate, judge);
    judge.mockClear();
    for (const reverse of [true, false]) {
      const result = evaluateCitedMemoryImpact(cited([dry, cost]), gate, judge, fixture, reverse);
      expect(result).toEqual({ ...expected, citationCheck: 'supported' });
    }
    const text = [dry.quote, cost.quote].join('\n');
    const baseline = task.answers.withoutMemory;
    expect(judge.mock.calls).toEqual([text, baseline, baseline, text].map(a => [task.question, task.evidence, a]));
  });

  it('keeps an explicit lack of evidence distinct from a judge abstention', () => {
    const partial = { ...fixture, visibleIds: ['machine'] };
    const judge = vi.fn(() => 'abstain');
    const result = evaluateCitedMemoryImpact(cited('insufficient'), gate, judge, partial);
    expect(result).toMatchObject({ citationCheck: 'insufficient', impact: null, abstentions: ['withoutMemory', 'withMemory'] });
    expect(judge).toHaveBeenLastCalledWith(task.question, task.evidence, 'Insufficient evidence.');
    expect(evaluateCitedMemoryImpact(cited('insufficient'), gate, () => 'correct', partial).impact).toBe('neutral');
    expect(evaluateCitedMemoryImpact(cited('insufficient'), gate, () => 'correct', fixture).impact).toBeNull();
  });

  it('never overrides a failed Workset check or a fixture mismatch', () => {
    const read = (g: typeof gate) =>
      evaluateCitedMemoryImpact(cited([dry, cost]), g, () => 'correct', fixture);
    expect(read({ ...gate, passed: false }).impact).toBeNull();
    expect(() => read({ ...gate, fixtureId: 'another' })).toThrow(/fixture mismatch/i);
  });
});
