import { describe, expect, it, vi } from 'vitest';
import { readAdaptiveMemory, type MemoryPassage } from '../../src/sdk.js';

const expandable: MemoryPassage = {
  id: 17,
  at: '2026-06-02',
  partial: true,
  turns: [
    { role: 'user', text: 'This note is about the repair.' },
    {
      role: 'user',
      text: 'The repair is scheduled for Tuesday because ' + 'maintenance-log '.repeat(55) + 'the record continues',
    },
  ],
};

const options = {
  tokensPerSource: 32,
  retryTokensPerSource: 512,
  maxExtraTokens: 480,
};

function expectReason(result: { reason: string } | undefined) {
  expect(result).toBeDefined();
  expect(result?.reason).toEqual(expect.any(String));
}

describe('adaptive memory reading', () => {
  it('returns a confident short answer without expanding partial evidence', async () => {
    const load = vi.fn(async () => [expandable]);
    const respond = vi.fn(async () => 'Tuesday');

    const result = await readAdaptiveMemory('What day was the repair?', load, respond, options);

    expect(result).toMatchObject({ answer: 'Tuesday', calls: 1, sourceIds: [17], partialIds: [17] });
    expectReason(result);
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it('expands exactly once when uncertainty can reveal new text', async () => {
    const load = vi.fn(async () => [expandable]);
    const respond = vi.fn()
      .mockResolvedValueOnce('Insufficient information')
      .mockResolvedValueOnce('Tuesday');

    const result = await readAdaptiveMemory('What day was the repair?', load, respond, options);

    expect(result).toMatchObject({ answer: 'Tuesday', calls: 2, sourceIds: [17] });
    expectReason(result);
    expect(respond).toHaveBeenCalledTimes(2);
    expect(respond.mock.calls[0][0].messages[1].content).not.toContain('Tuesday');
    expect(respond.mock.calls[1][0].messages[1].content).toContain('Tuesday');
  });

  it('stops after one uncertain answer when a partial marker has no newly visible text', async () => {
    const onlyPartial: MemoryPassage = {
      id: 18,
      partial: true,
      turns: [{ role: 'user', text: 'The repair notes are incomplete.' }],
    };
    const load = vi.fn(async () => [onlyPartial]);
    const respond = vi.fn(async () => 'Insufficient information');

    const result = await readAdaptiveMemory('What day was the repair?', load, respond, options);

    expect(result).toMatchObject({ answer: 'Insufficient information', calls: 1, sourceIds: [18], partialIds: [18] });
    expectReason(result);
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it('does not retry when the caller allows zero extra tokens', async () => {
    const load = vi.fn(async () => [expandable]);
    const respond = vi.fn(async () => 'Insufficient information');

    const result = await readAdaptiveMemory('What day was the repair?', load, respond, {
      ...options,
      maxExtraTokens: 0,
    });

    expect(result).toMatchObject({ answer: 'Insufficient information', calls: 1 });
    expectReason(result);
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it('does not call the model when the load has no evidence', async () => {
    const respond = vi.fn(async () => 'There is no evidence.');

    expect(await readAdaptiveMemory('What day was the repair?', async () => [], respond, options)).toBeUndefined();
    expect(respond).not.toHaveBeenCalled();
  });

  it.each([
    { changeAfter: 'first' as const, expectedCalls: 1 },
    { changeAfter: 'second' as const, expectedCalls: 2 },
  ])('discards output when the authorized snapshot changes after the $changeAfter model call', async ({ changeAfter, expectedCalls }) => {
    const changed: MemoryPassage = {
      ...expandable,
      turns: [{ role: 'user', text: 'The repair is now scheduled for Friday.' }],
    };
    let loads = 0;
    const load = vi.fn(async () => {
      loads++;
      const changeOn = changeAfter === 'first' ? 2 : 3;
      return loads >= changeOn ? [changed] : [expandable];
    });
    const respond = vi.fn()
      .mockResolvedValueOnce('Insufficient information')
      .mockResolvedValueOnce('Tuesday');

    expect(await readAdaptiveMemory('What day was the repair?', load, respond, options)).toBeUndefined();
    expect(respond).toHaveBeenCalledTimes(expectedCalls);
  });

  it('keeps assistant turns out of every personal-mode request, including the expansion', async () => {
    const personal: MemoryPassage = {
      ...expandable,
      id: 19,
      turns: [
        ...expandable.turns.slice(0, 1),
        { role: 'assistant', text: 'Assistant-only detail: private-forecast-731.' },
        expandable.turns[1],
      ],
    };
    const load = vi.fn(async () => [personal]);
    const respond = vi.fn()
      .mockResolvedValueOnce('Insufficient information')
      .mockResolvedValueOnce('Tuesday');

    const result = await readAdaptiveMemory('What day was the repair?', load, respond, {
      ...options,
      mode: 'personal',
    });

    expect(result).toMatchObject({ answer: 'Tuesday', calls: 2, sourceIds: [19] });
    expectReason(result);
    expect(respond).toHaveBeenCalledTimes(2);
    for (const [request] of respond.mock.calls) {
      expect(request.messages[1].content).not.toContain('private-forecast-731');
    }
    expect(respond.mock.calls[1][0].messages[1].content).toContain('Tuesday');
  });

  it('recognizes Chinese missing-evidence answers and expands newly visible text', async () => {
    const load = vi.fn(async () => [expandable]);
    const respond = vi.fn()
      .mockResolvedValueOnce('信息不足，无法确定')
      .mockResolvedValueOnce('星期二');

    const result = await readAdaptiveMemory('What day was the repair?', load, respond, options);

    expect(result).toMatchObject({ answer: '星期二', calls: 2, sourceIds: [17] });
    expectReason(result);
    expect(respond).toHaveBeenCalledTimes(2);
    expect(respond.mock.calls[1][0].messages[1].content).toContain('Tuesday');
  });

  it('rejects invalid initial, retry, and extra-token budgets', async () => {
    const load = async () => [expandable];
    const respond = async () => 'Tuesday';

    for (const invalidOptions of [
      { ...options, tokensPerSource: 0 },
      { ...options, retryTokensPerSource: 32 },
      { ...options, maxExtraTokens: -1 },
      { ...options, maxExtraTokens: 1.5 },
    ]) {
      await expect(readAdaptiveMemory('What day was the repair?', load, respond, invalidOptions)).rejects.toThrow(RangeError);
    }
  });
});
