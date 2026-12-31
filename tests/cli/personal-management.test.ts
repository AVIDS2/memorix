import { Readable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { managePersonal } from '../../src/cli/personal-management.js';

const id = '12239c19-5a1e-4fe3-ab6d-39c04909c46a';
const other = '516657bd-7f1f-4bc3-8daf-e917122f303b';
const origin = 'https://example.org/team/books';
const item = { id, title: 'Review', updatedAt: '2026-05-01T00:00:00.000Z', state: 'qualified', portability: 'portable' };
const preview = { ok: true, origin, mode: 'archive', ids: [id], digest: 'f'.repeat(64),
  items: [item], changed: 0, replayed: false };
const replay = { ...preview, items: [], replayed: true };
const args = ['archive', '--ids', id, '--apply'];

function client(approval: unknown, ...responses: unknown[]) {
  const stdin = Readable.from([JSON.stringify(approval)]);
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as typeof process.stdin);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  return vi.fn(async (_name: string, _input: unknown, _write: boolean) => {
    const value = responses.shift();
    if (value instanceof Error) throw value;
    return value;
  });
}

afterEach(() => vi.restoreAllMocks());

it('previews by default and does not accept an unsigned yes or a superseded review', async () => {
  for (const approval of ['yes', { ...preview, digest: '0'.repeat(64) }, { ...preview, items: [] }]) {
    const send = client(approval, preview, preview);
    await managePersonal(args.slice(0, 3), true, send, origin);
    await expect(managePersonal(args, true, send, origin)).rejects.toThrow(/unchanged/);
    expect(send.mock.calls.map(c => c[2])).toEqual([false, false]);
    vi.restoreAllMocks();
  }
});

it('accepts only the original batch after a lost reply without issuing another apply', async () => {
  const send = client(preview, preview, new Error('lost'), replay);
  await managePersonal(args, true, send, origin);
  expect(send.mock.calls.map(c => c[2])).toEqual([false, true, false]);
  expect(send.mock.calls[1][1]).toMatchObject({ action: 'apply', digest: preview.digest, ids: [id] });
  expect(console.log).toHaveBeenCalledWith(JSON.stringify(replay, null, 2));
});

it('does not report a failed write when the outcome cannot be proven', async () => {
  for (const status of [preview, new Error('unavailable'), { ...replay, digest: '0'.repeat(64) }]) {
    const send = client(preview, preview, new Error('lost'), status);
    await expect(managePersonal(args, true, send, origin)).rejects.toThrow(/No verified commit/);
    expect(send.mock.calls.filter(c => c[2])).toHaveLength(1);
    vi.restoreAllMocks();
  }
});

it('rejects foreign or inconsistent previews before asking for confirmation', async () => {
  for (const mismatch of [{ origin: 'other' }, { mode: 'erase' }, { ids: [other] },
    { items: [{ ...item, id: other }] }, { changed: 1 }, { replayed: true }]) {
    const send = client(preview, { ...preview, ...mismatch });
    await expect(managePersonal(args, true, send, origin)).rejects.toThrow(/mismatched/);
    expect(send).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  }
});
