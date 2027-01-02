import { afterEach, expect, it, vi } from 'vitest';
import { callPersonal } from '../../src/cli/remote-personal.js';
import { personalDigest } from '../../src/remote/personal-contract.js';
import { normalizeCliInvocation } from '../../src/cli/invocation.js';

const origin = 'https://example.test/acme/books';
const target = { url: 'http://127.0.0.1:12345', token: 'a'.repeat(43), origin };
const personal = { version: 1, read: true, write: true, context: true, binding: 'e'.repeat(64) };
const caps = { ok: true, action: 'capabilities', origin, projectId: 'acme/books', personal };
const list = { ...caps, action: 'list', memories: [] };
const argv = process.argv;
afterEach(() => {
  process.argv = argv;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function mock(...replies: unknown[]) {
  const fetcher = vi.fn(async (_url: string, { body }: RequestInit) => {
    const id = JSON.parse(String(body)).id;
    return Response.json({ jsonrpc: '2.0', id, result: { structuredContent: replies.shift() } });
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

it('keeps recognized credentials out of the transport before capability discovery', async () => {
  const secret = 'password=' + 'synthetic'.repeat(3);
  const write = { action: 'add', scope: 'user', portability: 'portable', kind: 'semantic', title: 'rule', content: 'safe text' };
  const send = mock(caps);
  for (const request of [{ ...write, content: secret }, { ...write, tags: [secret] },
    { action: 'context', task: secret }]) {
    await expect(callPersonal(target, request)).rejects.toThrow();
  }
  expect(send).not.toHaveBeenCalled();
});

it('requires a bound capability and a matching account, project, action and origin on every result', async () => {
  const request = { action: 'list' };
  const fetcher = mock(caps, list);
  expect(await callPersonal(target, request)).toEqual(list);
  expect(fetcher.mock.calls.every(([, req]) => req.redirect === 'error')).toBe(true);
  for (const change of [{ origin: origin + 'x' }, { projectId: 'other/books' }, { action: 'show' },
    { personal: { ...personal, binding: 'f'.repeat(64) } }, { ownerId: 'self' }]) {
    mock(caps, { ...list, ...change });
    await expect(callPersonal(target, request)).rejects.toThrow();
  }
});

it('fails closed on partial config, redirects, unknown receipts and denied write grants', async () => {
  const request = { action: 'add', scope: 'user', portability: 'portable', kind: 'semantic', title: 't', content: 'c' };
  const fetcher = mock({ ...caps, personal: { ...personal, write: false } });
  await expect(callPersonal(target, request)).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(1);
  for (const url of ['', 'http://example.test:123', target.url + '/other']) {
    await expect(callPersonal({ ...target, url }, request)).rejects.toThrow();
  }
  expect(fetcher).toHaveBeenCalledTimes(1);
  mock(caps, list);
  await expect(callPersonal(target, request)).rejects.toThrow();
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 403 })));
  await expect(callPersonal(target, request)).rejects.toThrow(/403/);
});

it('checks returned facts and tags even with a matching request digest', async () => {
  const req = { action: 'add', scope: 'user', kind: 'semantic', portability: 'portable',
    title: 't', content: 'git status --short', facts: ['blue'], tags: ['ink'] } as const;
  const createdAt = new Date().toISOString();
  const id = crypto.randomUUID();
  const mutation = { ...req, facts: [...req.facts], tags: [...req.tags] };
  const { action, ...fields } = mutation;
  const memory = { ...fields, id, origin: 'manual', state: 'qualified', createdAt, updatedAt: createdAt };
  const page = { ...caps, action, memory, replayed: false, evidence: [{ kind: 'user', relation: 'user-confirmed', createdAt }],
    receipt: { action, id, state: 'qualified', operationId: crypto.randomUUID(), committedAt: createdAt,
      requestHash: personalDigest(mutation) } };
  mock(caps, page);
  await expect(callPersonal(target, req)).resolves.toMatchObject({ action });
  for (const key of ['facts', 'tags']) {
    mock(caps, { ...page, memory: { ...memory, [key]: ['different'] } });
    await expect(callPersonal(target, req)).rejects.toThrow();
  }
});

it('keeps local context untouched and selects the remote path before command dispatch', () => {
  const input = ['node', 'memorix', 'context', 'Release notebook', '--brief-json'];
  for (const name of ['MEMORIX_REMOTE_PERSONAL_URL', 'MEMORIX_REMOTE_DEVICE_TOKEN',
    'MEMORIX_REMOTE_URL', 'MEMORIX_REMOTE_WRITE_URL']) vi.stubEnv(name, undefined);
  normalizeCliInvocation(input);
  expect(process.argv[2]).toBe('context');
  expect(() => normalizeCliInvocation(['node', 'memorix', 'memory', 'long-term', 'add',
    '--after-archive', crypto.randomUUID(), '--scope', 'user', '--text', 'example'])).toThrow(/remote/i);
  vi.stubEnv('MEMORIX_REMOTE_PERSONAL_URL', target.url);
  normalizeCliInvocation(input);
  expect(process.argv.slice(2, 5)).toEqual(['memory', 'long-term', 'context']);
  expect(() => normalizeCliInvocation([...input, '--as', 'self'])).toThrow();
  expect(() => normalizeCliInvocation(['node', 'memorix', 'dashboard'])).toThrow();
});

it('blocks tentative add and replace before any network request', async () => {
  const send = mock(caps);
  const base = { action: 'add', scope: 'user', portability: 'portable', kind: 'semantic', title: 'rule', content: 'maybe use blue ink' };
  await expect(callPersonal(target, base)).rejects.toThrow(/review|confirm/i);
  await expect(callPersonal(target, { ...base, action: 'replace', id: crypto.randomUUID(), reason: 'change' })).rejects.toThrow(/review|confirm/i);
  for (const field of [{ facts: ['unconfirmed'] }, { tags: ['proposal'] }, { applicability: '待确认' }]) {
    await expect(callPersonal(target, { ...base, content: 'Use blue ink.', ...field }), JSON.stringify(field)).rejects.toThrow(/review|confirm/i);
  }
  expect(send).not.toHaveBeenCalled();
});
