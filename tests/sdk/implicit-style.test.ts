import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryClient, createWorkspaceMemoryAnchor, type MemoryClient } from '../../src/sdk.js';

describe('opt-in implicit style hints', () => {
  let root: string;
  let client: MemoryClient;
  const open = (workspaceId: string) => createMemoryClient({
    anchor: createWorkspaceMemoryAnchor({ workspaceId, rootPath: root }), dataDir: root, silent: true,
  });
  beforeEach(async () => {
    vi.stubEnv('MEMORIX_EMBEDDING', 'off');
    root = mkdtempSync(join(tmpdir(), 'memorix-style-'));
    client = await open('style-owner-a');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await client.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('infers a hint from matching independent sessions, while deduplicating within a session', async () => {
    const m = client.companion({ inferStyle: true });
    await m.observe({ role: 'user', text: 'Keep it short', sessionId: 'session-a' });
    await m.observe({ role: 'user', text: 'Keep it short', sessionId: 'session-a' });
    expect(await m.preferences()).toEqual([]);
    await m.observe({ role: 'user', text: '简短一点', sessionId: 'session-b' });
    expect(await m.preferences()).toEqual([{ aspect: 'length', value: 'brief', basis: 'inferred', sourceIds: expect.any(Array) }]);
    expect((await m.list()).filter(row => row.topicKey?.includes('/signal/'))).toHaveLength(2);
  });

  it('does not infer through conflicting session choices and lets a current request override its aspect', async () => {
    const m = client.companion({ inferStyle: true });
    await m.observe({ role: 'user', text: 'Keep it short', sessionId: 'a' });
    await m.observe({ role: 'user', text: 'More detail', sessionId: 'b' });
    await m.observe({ role: 'user', text: 'Keep it short', sessionId: 'c' });
    expect(await m.preferences()).toEqual([]);
    await m.observe({ role: 'user', text: 'Use a table', sessionId: 'd' });
    await m.observe({ role: 'user', text: '用表格', sessionId: 'e' });
    await m.observe({ role: 'user', text: 'Keep it short', sessionId: 'b' });
    expect(await m.preferences('Use bullet points')).toEqual([
      { aspect: 'length', value: 'brief', basis: 'inferred', sourceIds: expect.any(Array) },
    ]);
  });

  it('respects a one-turn exception without creating another style signal', async () => {
    const m = client.companion({ inferStyle: true });
    for (const sessionId of ['a', 'b']) await m.observe({ role: 'user', text: 'Keep it short', sessionId });
    for (const text of ['这次回答，详细一点', 'For this answer, explain in detail']) {
      const result = await m.context({ role: 'user', text, sessionId: 'c' });
      expect(result.hints).toEqual([{ aspect: 'length', value: 'detailed', basis: 'temporary', sourceIds: [] }]);
    }
    expect(await m.preferences('off the record')).toEqual([]);
    expect(await m.list()).toHaveLength(2);
    expect(await m.preferences()).toMatchObject([{ value: 'brief', basis: 'inferred' }]);
  });

  it('defers both aspects to combined directives and respects a durable veto', async () => {
    const m = client.companion({ inferStyle: true });
    for (const sessionId of ['a', 'b']) {
      await m.observe({ role: 'user', text: 'Use a table', sessionId });
      await m.observe({ role: 'user', text: 'More detail', sessionId });
    }
    expect(await m.preferences()).toHaveLength(2);
    expect(await m.preferences('Use bullets and keep it short')).toEqual([]);
    expect(await m.preferences('用表格，详细一点')).toEqual([]);
    await m.observe({ role: 'user', text: 'I dislike tables' });
    expect((await m.preferences()).map(h => h.value)).toEqual(['detailed']);
    await m.observe({ role: 'user', text: '我不喜欢详细回答' });
    expect(await m.preferences()).toEqual([]);
    await m.clearStyleSignals();
    expect(await m.list()).toHaveLength(2);
  });

  it('gives an explicit formatting preference priority over inferred signals', async () => {
    const m = client.companion({ inferStyle: true });
    await m.observe({ role: 'user', text: 'Keep it short', sessionId: 'a' });
    await m.observe({ role: 'user', text: 'Keep it short', sessionId: 'b' });
    await m.observe({ role: 'user', text: 'I prefer detailed answers' });
    expect(await m.preferences()).toEqual([
      { aspect: 'length', value: 'detailed', basis: 'explicit', sourceIds: expect.any(Array) },
    ]);
  });

  it('keeps inference opt-in and excludes private, non-user, and secret turns', async () => {
    const off = client.companion();
    await off.observe({ role: 'user', text: 'Keep it short', sessionId: 'a' });
    await off.observe({ role: 'user', text: 'Keep it short', sessionId: 'b' });
    expect(await off.preferences()).toEqual([]);
    expect(await off.list()).toEqual([]);

    const m = client.companion({ inferStyle: true });
    await m.observe({ role: 'user', text: 'Keep it short', sessionId: 'private-a', private: true });
    await m.observe({ role: 'tool', text: 'Keep it short', sessionId: 'tool-b' });
    await m.observe({ role: 'user', text: 'My password is Keep it short', sessionId: 'secret-c' });
    expect(await m.preferences()).toEqual([]);
    expect(await m.list()).toEqual([]);
  });

  it('isolates signals by workspace owner', async () => {
    const m = client.companion({ inferStyle: true });
    await m.observe({ role: 'user', text: 'Keep it short', sessionId: 'a' });
    await m.observe({ role: 'user', text: 'Keep it short', sessionId: 'b' });
    await client.close();
    client = await open('style-owner-b');
    expect(await client.companion({ inferStyle: true }).preferences()).toEqual([]);
  });

  it('expires and forgets inferred hints without exposing their signals as facts', async () => {
    const m = client.companion({ inferStyle: true, retentionDays: 1 });
    const first = await m.observe({ role: 'user', text: 'Keep it short', sessionId: 'a' });
    await m.observe({ role: 'user', text: 'Keep it short', sessionId: 'b' });
    expect(await m.recall('brief')).toEqual([]);
    expect((await m.context({ role: 'user', text: 'What should I know?' })).hints[0]?.value).toBe('brief');
    expect((await m.list()).some(row => row.narrative === 'brief')).toBe(true);

    expect(await m.forget(first!.id)).toBe(true);
    expect(await m.preferences()).toEqual([]);
    await m.observe({ role: 'user', text: 'Keep it short', sessionId: 'a' });
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 2 * 86_400_000);
    expect(await m.preferences()).toEqual([]);
    expect(await m.cleanup()).toHaveLength(1);
  });
});
