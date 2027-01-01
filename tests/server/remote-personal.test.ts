import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { getDatabase, closeDatabase } from '../../src/store/sqlite-db.js';
import { runPersonalRequest } from '../../src/server/personal-memory.js';

const a = { accountId: 'a', deviceId: 'one', projectId: 'acme/alpha', ownerId: 'remote-alice', canWrite: true };
const b = { ...a, deviceId: 'two', projectId: 'acme/beta' };
const stranger = { ...a, ownerId: 'remote-bob' };
const add = { action: 'add', scope: 'user', kind: 'semantic', portability: 'portable',
  title: 'Release notebook', content: 'Write release notes in green ink.' };
const task = { action: 'context', task: 'Release notebook' };
let root: string;
let db: DatabaseSync;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mx-personal-'));
  getDatabase(root);
  closeDatabase(root);
  db = new DatabaseSync(join(root, 'memorix.db'));
  db.exec('PRAGMA journal_mode=DELETE');
});
afterEach(() => {
  db?.close();
  rmSync(root, { recursive: true, force: true });
});

const call = (request: object, grant = a, options = { write: true, context: true }): any =>
  runPersonalRequest(db, grant, request, options);

it('requires explicit write, context and personal access and rejects self-assigned ownership', () => {
  expect(call(add, a, { write: false, context: true })).toMatchObject({ ok: false });
  expect(call(task, a, { write: true, context: false })).toMatchObject({ ok: false });
  expect(call(add, { ...b, canWrite: false })).toMatchObject({ ok: false });
  for (const extra of [{ ownerId: a.ownerId }, { scope: 'team' }, { operationId: 'chosen' }, { agentId: 'admin' }]) {
    expect(call({ ...add, ...extra })).toMatchObject({ ok: false });
  }
  expect(call({ action: 'list' })).toMatchObject({ memories: [] });
});

it('keeps portable records across projects, hides bound rows and excludes other owners before ranking', () => {
  const write = call(add);
  expect(write).toMatchObject({ ok: true, replayed: false, memory: { state: 'qualified' } });
  expect(JSON.stringify(write)).not.toContain(a.ownerId);
  const show = { action: 'show', id: write.memory.id };
  expect(call(add, b)).toMatchObject({ replayed: true, receipt: write.receipt });
  expect(call(show, b)).toMatchObject({ memory: { content: add.content } });
  expect(call(task, b).selection.items[0].summary).toContain(add.content);
  expect(call(show, stranger)).toMatchObject({ code: 'not_found' });
  expect(call(task, stranger).selection.items).toEqual([]);
  const local = call({ ...add, portability: 'project-bound' });
  expect(call({ action: 'show', id: local.memory.id }, b)).toMatchObject({ code: 'not_found' });
  expect(call({ action: 'list' }, b).memories).toHaveLength(1);
  expect(call(task, b).selection.items).toHaveLength(1);
  expect(call({ action: 'archive', id: write.memory.id, reason: 'no' }, stranger).ok).toBe(false);
});

it('rolls back replacements on receipt failure, replays across devices and never resurrects retired rules', () => {
  const current = call(add);
  const update = { ...add, action: 'replace', id: current.memory.id, reason: 'new rule', content: 'Use blue ink.' };
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON remote_personal_operations BEGIN SELECT RAISE(ABORT, 'test'); END");
  expect(call(update).ok).toBe(false);
  expect(db.prepare('SELECT COUNT(*) n FROM long_term_memories').get()?.n).toBe(1);
  expect(call(task, b).selection.items[0].summary).toContain(add.content);
  db.exec('DROP TRIGGER fail');
  const next = call(update, b);
  expect(next.replayed).toBe(false);
  expect(call(update)).toMatchObject({ replayed: true, receipt: next.receipt });
  expect(call({ ...update, content: 'stale edit' }).ok).toBe(false);
  expect(call(task).selection.items[0].summary).toContain(update.content);
  expect(call({ ...add }).ok).toBe(false);
  const archive = { action: 'archive', id: next.memory.id, reason: 'retired' };
  expect(call(archive).memory.state).toBe('archived');
  expect(call(archive, b).replayed).toBe(true);
  expect(call(update).ok).toBe(false);
  expect(call(task, b).selection.items).toEqual([]);
  expect(call({ action: 'show', id: next.memory.id, activeOnly: true }).ok).toBe(false);
  expect(call({ action: 'list', all: true }).memories).toHaveLength(2);
});

it('requires a matching archived reference for a deliberate re-add, without reviving stale retries', () => {
  const original = call(add);
  const id = original.memory.id;
  const readd = { ...add, afterArchive: id };
  expect(call(readd).ok).toBe(false);
  expect(call({ action: 'archive', id, reason: 'retired' }).ok).toBe(true);
  expect(call(add, b).code).toBe('conflict');
  expect(call(readd, stranger).ok).toBe(false);
  expect(call({ ...readd, content: 'different content' }).ok).toBe(false);
  const again = call(readd, b);
  expect(again.ok).toBe(true);
  expect(again.memory.id).not.toBe(id);
  expect(call(readd).receipt).toEqual(again.receipt);
  expect(call(add).ok).toBe(false);
  expect(call({ action: 'list' }).memories).toHaveLength(1);
});

it('never truncates away a long condition', () => {
  const long = call({ ...add, content: 'condition '.repeat(220) + 'only on Friday' });
  const ref = call(task).selection.items.find((item: { id: string }) => item.id === long.memory.id);
  expect(ref.referenceOnly).toBe(true);
  expect(ref.summary).not.toContain('condition '.repeat(3));
});

it('rejects tentative direct writes without creating candidates or a ledger', () => {
  const proposal = call({ ...add, content: '待确认的方案？' });
  expect(proposal).toMatchObject({ ok: false, code: 'invalid_request' });
  for (const field of [{ facts: ['unconfirmed'] }, { tags: ['proposal'] }, { applicability: '待确认' }]) {
    expect(call({ ...add, ...field })).toMatchObject({ ok: false, code: 'invalid_request' });
  }
  expect(db.prepare('SELECT COUNT(*) n FROM long_term_memories').get()?.n).toBe(0);
  expect(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name='remote_personal_operations'").get()?.n).toBe(0);
});
