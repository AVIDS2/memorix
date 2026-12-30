import { expect, it, vi } from 'vitest';
import { coalesceStoreOpens } from '../../src/server/store-open.js';

it('owns only one lease per concurrent directory open and releases failed attempts', async () => {
  const open = vi.fn(async (dir: string) => ({ dir }));
  const get = coalesceStoreOpens(open);
  const [a, b, other] = await Promise.all([get('a'), get('a'), get('b')]);
  expect(a).toBe(b);
  expect(a).not.toBe(other);
  expect(open).toHaveBeenCalledTimes(2);
  open.mockRejectedValueOnce(new Error('busy'));
  await expect(get('a')).rejects.toThrow('busy');
  expect(await get('a')).not.toBe(a);
});

it('drains unfinished store creation before closing leases and refuses late opens', async () => {
  const get = coalesceStoreOpens(async () => 'store');
  const existing = get('a');
  const stop = get.stop();
  await expect(get('a')).rejects.toThrow('closing');
  await stop;
  await expect(existing).resolves.toBe('store');
});
