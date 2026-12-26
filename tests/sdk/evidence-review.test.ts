import { describe, expect, it, vi } from 'vitest';
import { readMemory, reviewMemory, type MemoryPassage } from '../../src/sdk.js';
import { checkEvidenceReview, type EvidenceLine } from '../../src/search/evidence-review.js';

const short: MemoryPassage = {
  id: 11, at: '2026-05-01', turns: [{ role: 'user', text: 'The appointment is on May 4.' }],
};

describe('evidence review', () => {
  it('runs draft then audit and returns only attributed evidence', async () => {
    const load = vi.fn(async () => [short]);
    const respond = vi.fn(async () => 'The appointment is on May 4.');
    const review = vi.fn(async () => JSON.stringify({ verdict: 'supported', answer: 'It is May 4.', lines: [1, 1] }));

    const result = await reviewMemory('When is the appointment?', load, respond, review);

    expect(result).toEqual({ verdict: 'supported', answer: 'It is May 4.', evidence: [
      { sourceId: 11, at: '2026-05-01', role: 'user', text: 'The appointment is on May 4.' },
    ], calls: 2 });
    expect(load).toHaveBeenCalledTimes(3);
    expect(review.mock.calls[0][0].messages[1].content).toContain('The appointment is on May 4.');
  });

  it('preserves the excerpt role under truncation instead of merging it into a user claim', async () => {
    const passage: MemoryPassage = { id: 99, turns: [
      { role: 'user', text: 'I have questions.' },
      { role: 'excerpt', text: 'Bluebird is the selected name.' },
      { role: 'assistant', text: 'Optional example. '.repeat(120) },
    ] };
    const result = await reviewMemory('What is the selected name?', async () => [passage], async () => 'Bluebird',
      async request => {
        const entries = JSON.parse(request.messages[1].content).records[0].entries;
        const ref = entries.find((entry: unknown[]) => entry[1] === 'excerpt');
        return JSON.stringify({ verdict: 'supported', answer: 'Bluebird', lines: [ref[0]] });
      }, { tokensPerSource: 32 });
    expect(result?.evidence).toEqual([{ sourceId: 99, at: 'undated', role: 'excerpt', text: 'Bluebird is the selected name.' }]);
  });

  it('keeps personal role selection stable when widening a read or review', async () => {
    const source: MemoryPassage = { id: 3, turns: [
      { role: 'user', text: 'I currently use metric units.' },
      { role: 'assistant', text: 'You could switch to imperial.' },
      { role: 'user', text: 'Other facts. '.repeat(80) },
    ] };
    const options = { mode: 'personal' as const, tokensPerSource: 32, retryTokensPerSource: 1024 };
    const drafts: string[] = [];
    const audits: string[] = [];
    const q = 'Which units do I use?';
    const load = async () => [source];
    await readMemory(q, load, async request => {
      drafts.push(request.messages[1].content);
      return 'Insufficient information';
    }, options);
    await reviewMemory(q, load, async () => 'metric', async request => {
      audits.push(request.messages[1].content);
      return '{"verdict":"insufficient"}';
    }, options);
    for (const calls of [drafts, audits]) {
      expect(calls).toHaveLength(2);
      expect(calls[1]).toContain('Other facts');
      expect(calls.join(' ')).not.toContain('imperial');
    }
  });

  it('returns insufficient or invalid results without inventing attribution', async () => {
    for (const raw of [
      JSON.stringify({ verdict: 'insufficient', lines: [999] }),
      JSON.stringify({ verdict: 'supported', answer: 'May 4', lines: [2] }),
      'not json',
    ]) {
      const result = await reviewMemory('When?', async () => [short], async () => 'May 4', async () => raw);
      expect(result?.evidence).toEqual([]);
      expect(result?.verdict).toBe(raw.includes('insufficient') ? 'insufficient' : 'invalid');
      expect(result?.calls).toBe(2);
    }
  });

  it('preserves negation, speaker, Chinese quotes and required subjects', () => {
    const audit = (question: string, text: string, answer: string, role: 'user' | 'assistant' = 'user') =>
      checkEvidenceReview(JSON.stringify({ verdict: 'supported', answer, lines: [1] }),
        [{ sourceId: 1, at: 'today', role, text }], { question, strictAttribution: true }).verdict;
    expect(audit('What did I buy?', 'I did not buy tea.', 'I buy tea.')).toBe('invalid');
    expect(audit('What did I buy?', 'I bought tea.', 'I bought tea.', 'assistant')).toBe('invalid');
    expect(audit('“甲”和“乙”用了什么？', '甲用水。乙用茶。', '甲用水。')).toBe('invalid');
    expect(audit('“甲”和“乙”用了什么？', '甲用水。乙用茶。', '甲用水。乙用茶。')).toBe('supported');
  });

  it('strictly attributes each claim across multiple sources and rejects irrelevant citations', () => {
    const lines: EvidenceLine[] = [
      { sourceId: 31, at: '2026-05-01', role: 'user', text: 'Alpha launched May 2.' },
      { sourceId: 32, at: '2026-05-03', role: 'user', text: 'Beta launched May 4.' },
      { sourceId: 33, at: '2026-05-05', role: 'user', text: 'A glass vase fell in the kitchen.' },
    ];
    const question = 'What did Alpha and Beta each launch?';
    const answer = 'Alpha launched May 2. Beta launched May 4.';

    expect(checkEvidenceReview(JSON.stringify({ verdict: 'supported', answer, lines: [1, 2] }), lines, {
      strictAttribution: true, question,
    })).toMatchObject({ verdict: 'supported', evidence: [lines[0], lines[1]] });
    expect(checkEvidenceReview(JSON.stringify({ verdict: 'supported', answer, lines: [1] }), lines, {
      strictAttribution: true, question,
    })).toMatchObject({ verdict: 'invalid', evidence: [] });

    const irrelevantCitation = JSON.stringify({ verdict: 'supported', answer: 'Alpha launched May 2.', lines: [1, 3] });
    expect(checkEvidenceReview(irrelevantCitation, lines, { strictAttribution: true, question })).toMatchObject({
      verdict: 'invalid', evidence: [],
    });
    // Existing callers keep the permissive response contract unless they opt in.
    expect(checkEvidenceReview(irrelevantCitation, lines).verdict).toBe('supported');
  });

  it('retries weak temporal reviews with expanded, chronological multi-session evidence', async () => {
    const sources: MemoryPassage[] = [
      { id: 22, at: '2026-06-10', partial: true, turns: [{ role: 'user', text: 'On June 10, the project moved to beta. ' + 'detail '.repeat(180) }] },
      { id: 21, at: '2026-06-02', partial: true, turns: [{ role: 'user', text: 'On June 2, the project was in alpha. ' + 'detail '.repeat(180) }] },
    ];
    const load = vi.fn(async () => sources);
    const review = vi.fn().mockResolvedValueOnce(JSON.stringify({ verdict: 'revised', answer: 'It was beta.', lines: [1] }))
      .mockResolvedValueOnce(JSON.stringify({ verdict: 'supported', answer: 'Alpha came first, then beta.', lines: [1, 2] }));

    const result = await reviewMemory('What happened first and latest?', load, async () => 'It was alpha.', review,
      { tokensPerSource: 32, retryTokensPerSource: 1024 });

    expect(result?.calls).toBe(3);
    expect(result?.verdict).toBe('supported');
    expect(result?.evidence.map(line => line.sourceId)).toEqual([21, 22]);
    const retry = JSON.parse(review.mock.calls[1][0].messages[1].content);
    expect(retry.records.map((record: { at: string }) => record.at)).toEqual(['2026-06-02', '2026-06-10']);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('rejects invalid retry budgets and discards results when authorized memory changes', async () => {
    await expect(reviewMemory('q', async () => [short], async () => 'draft', async () => '',
      { tokensPerSource: 32, retryTokensPerSource: 32 })).rejects.toThrow(RangeError);

    for (const changeAt of ['after-draft', 'after-review'] as const) {
      let calls = 0;
      const load = vi.fn(async () => {
        calls++;
        return calls === (changeAt === 'after-draft' ? 2 : 3)
          ? [{ ...short, turns: [{ role: 'user' as const, text: 'Withdrawn.' }] }]
          : [short];
      });
      const respond = vi.fn(async () => 'May 4.');
      const review = vi.fn(async () => JSON.stringify({ verdict: 'supported', answer: 'May 4.', lines: [1] }));
      expect(await reviewMemory('When?', load, respond, review)).toBeUndefined();
      expect(review).toHaveBeenCalledTimes(changeAt === 'after-draft' ? 0 : 1);
    }
  });

  it('drops a strict result if one of its cited sources is revoked during review', async () => {
    const sources: MemoryPassage[] = [
      { id: 41, at: '2026-05-01', turns: [{ role: 'user', text: 'Alpha launched May 2.' }] },
      { id: 42, at: '2026-05-03', turns: [{ role: 'user', text: 'Beta launched May 4.' }] },
    ];
    let available = sources;
    const result = await reviewMemory(
      'What did Alpha and Beta each launch?',
      async () => available,
      async () => 'Alpha launched May 2. Beta launched May 4.',
      async () => {
        available = [sources[0]];
        return JSON.stringify({ verdict: 'supported', answer: 'Alpha launched May 2. Beta launched May 4.', lines: [1, 2] });
      },
      { strictAttribution: true },
    );
    expect(result).toBeUndefined();
  });
});
