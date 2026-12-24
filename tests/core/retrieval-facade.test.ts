import { describe, expect, it } from 'vitest';
import { createRetrievalFacade } from '../../src/core/retrieval-facade.js';
import { applyRetrievalFeedback } from '../../src/core/retrieval-policy.js';

describe('feedback on already ranked results', () => {
  const execution = {
    entries: [0.7, 4, 0.6].map((score, index) => ({
      id: index + 1, score, title: 'example', time: '', type: 'decision' as const, icon: '', tokens: 1,
    })),
    receipt: {
      version: '1' as const, mode: 'vector', candidateCount: 3, selectedCount: 3,
      omittedCount: 0, omittedByTokenBudget: 0, fallbackUsed: false, elapsedMs: 1,
    },
    views: {},
  };

  it('preserves vector order across unmatched or uniform feedback, even with a higher lexical score', () => {
    const state = { weight: 1, status: 'active' };
    for (const states of [new Map(), new Map([['99', state]]), new Map([['1', state], ['2', state], ['3', state]])]) {
      const result = applyRetrievalFeedback(execution, states, 'active');
      expect(result.entries.map(entry => entry.id)).toEqual([1, 2, 3]);
    }
  });

  it('still filters archived rows, updates the receipt and promotes meaningful feedback', () => {
    const states = new Map([['2', { status: 'archived', weight: 0 }], ['3', { status: 'active', weight: 2 }]]);
    const result = applyRetrievalFeedback(execution, states, 'active');
    expect(result.entries.map(entry => entry.id)).toEqual([3, 1]);
    expect(result.entries[0].feedbackWeight).toBe(2);
    expect(result.receipt).toMatchObject({ selectedCount: 2, omittedByFeedback: 1 });
    expect(applyRetrievalFeedback(execution, states, 'all').entries).toHaveLength(3);
  });
});

describe('retrieval facade', () => {
  it('keeps concurrent receipts attached to their own request', async () => {
    const pending = new Map<string, (value: any) => void>();
    const facade = createRetrievalFacade((plan) => new Promise((resolve) => {
      pending.set(plan.query, resolve);
    }));

    const first = facade.search({ query: 'first', projectId: 'org/repo' });
    const second = facade.search({ query: 'second', projectId: 'org/repo' });
    const receipt = (mode: string) => ({
      version: '1' as const,
      mode,
      candidateCount: 1,
      selectedCount: 1,
      omittedCount: 0,
      omittedByTokenBudget: 0,
      fallbackUsed: mode === 'fallback',
      elapsedMs: 1,
    });
    pending.get('second')!({ entries: [], receipt: receipt('fallback'), views: {} });
    pending.get('first')!({ entries: [], receipt: receipt('hybrid'), views: {} });

    expect((await first).receipt.mode).toBe('hybrid');
    expect((await second).receipt.mode).toBe('fallback');
  });
});
