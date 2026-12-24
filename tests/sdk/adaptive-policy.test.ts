import { describe, expect, it, vi } from 'vitest';
import { readAdaptiveMemory, type MemoryPassage, type MemoryRequest } from '../../src/sdk.js';
import { countTextTokens } from '../../src/compact/token-budget.js';

function record(id: number, text: string): MemoryPassage {
  return { id, at: '2026-01-01', turns: [{ role: 'user', text }] };
}

describe('adaptive read policy', () => {
  const page = [record(1, 'My old directory was E:/test'), record(2, 'LAB_TEMP is F:/lab')];

  it('notices missing named evidence even when the first answer is confident', async () => {
    const respond = vi.fn(async (req: MemoryRequest) =>
      req.sourceIds.includes(2) ? 'F:/lab' : 'E:/test');
    for (const q of ['What is LAB_TEMP?', '“LAB_TEMP” 在哪里？']) {
      const answer = await readAdaptiveMemory(q, async () => page, respond, { initialSources: 1 });
      expect(answer).toMatchObject({ reason: 'expanded', trigger: 'missing-reference', calls: 2,
        answer: 'F:/lab', sourceIds: [1, 2] });
    }
    const other = await readAdaptiveMemory('What is OTHER_PATH?', async () => page, respond, { initialSources: 1 });
    expect(other).toMatchObject({ calls: 1, reason: 'exhausted' });
  });

  it('does not expand when the extra session only duplicates the first', async () => {
    const duplicate = { ...page[0], id: 2 };
    const result = await readAdaptiveMemory('Where?', async () => [page[0], duplicate],
      async () => 'Insufficient information', { initialSources: 1 });
    expect(result).toMatchObject({ reason: 'exhausted', calls: 1, extraTokens: 0 });
  });

  it('measures the entire second input and refuses it below the cap', async () => {
    let observed = 0;
    const ask = (maxExtraTokens: number) => readAdaptiveMemory('How many seats?', async () => page, async request => {
      if (request.sourceIds.length === 1) return 'A quantity.';
      observed = request.messages.reduce((n, m) => n + countTextTokens(m.content), 0);
      return 'Twelve';
    }, { initialSources: 1, maxExtraTokens });
    const result = await ask(1000);
    expect(observed).toBeGreaterThan(0);
    expect(result).toMatchObject({ reason: 'expanded', trigger: 'missing-quantity', extraTokens: observed });
    expect(await ask(observed)).toMatchObject({ calls: 2 });
    expect(await ask(observed - 1)).toMatchObject({ calls: 1, reason: 'budget' });
    expect(await readAdaptiveMemory('How many seats?', async () => page, async () => 'Twenty',
      { initialSources: 1 })).toMatchObject({ reason: 'sufficient', calls: 1 });
  });

  it('can recover a blank draft without returning a blank second answer', async () => {
    for (const next of ['F:/lab', '  ']) {
      const respond = vi.fn(async (r: MemoryRequest) => r.sourceIds.length === 1 ? ' ' : next);
      const result = await readAdaptiveMemory('Where?', async () => page, respond, { initialSources: 1 });
      expect(respond).toHaveBeenCalledTimes(2);
      if (next.trim()) expect(result).toMatchObject({ trigger: 'empty', answer: next, calls: 2 });
      else expect(result).toBeUndefined();
    }
  });

  it('shrinks an oversized reread before paying for another call', async () => {
    const longPage = [record(1, 'Project notes'), {
      id: 2, turns: Array.from({ length: 120 }, (_, i) => ({ role: 'user' as const, text: 'Project detail ' + i })),
    }];
    const respond = vi.fn(async (r: MemoryRequest) => r.sourceIds.length === 1 ? 'Unknown' : 'Found');
    const result = await readAdaptiveMemory('Project?', async () => longPage, respond, {
      initialSources: 1, tokensPerSource: 32, retryTokensPerSource: 1024, maxExtraTokens: 400,
    });
    expect(result).toMatchObject({ calls: 2, reason: 'expanded', partialIds: [2] });
    expect(result!.extraTokens).toBeLessThanOrEqual(400);
    expect(respond).toHaveBeenCalledTimes(2);
  });

  it('invalidates a read when the reserved page changes during generation', async () => {
    let visible = page;
    const result = await readAdaptiveMemory('Where?', async () => visible, async () => {
      visible = [page[0]];
      return 'Unknown';
    }, { initialSources: 1 });
    expect(result).toBeUndefined();
  });
});
