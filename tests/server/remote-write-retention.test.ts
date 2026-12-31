import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acknowledgeProjectWrite, applyProjectWrite, prepareProjectWrite, retireProjectWrites, WriteRetired,
} from '../../src/server/project-write.js';
import { closeDatabase, getDatabase } from '../../src/store/sqlite-db.js';

describe('remote write retention', () => {
  const grant = { accountId: 'account-a', projectId: 'project-a' };
  const day = 86_400_000;
  const start = Date.UTC(2026, 0, 1);
  let dir: string;
  let db: DatabaseSync;
  const store = (topicKey = 'example/topic') => ({
    action: 'store', operationId: randomUUID(), topicKey, title: 'Example',
    narrative: 'A', entityName: 'Example', type: 'decision', facts: [], concepts: [], filesModified: [],
  });
  const prepare = (input: ReturnType<typeof store>, device = 'device-a', scope = grant) => ({
    ...input, operationId: prepareProjectWrite(db, scope, device, input).operationId,
  });
  const counts = () => ({
    pending: Number(db.prepare('SELECT COUNT(*) AS n FROM remote_pending').get()?.n),
    receipts: Number(db.prepare('SELECT COUNT(*) AS n FROM remote_operations').get()?.n),
  });
  const advance = () => vi.setSystemTime(start + 10 * day);
  const retire = (apply: boolean, limit?: number) => retireProjectWrites(db, { before: start + 5 * day, apply, limit });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
    dir = mkdtempSync(path.join(tmpdir(), 'memorix-retention-'));
    getDatabase(dir);
    closeDatabase(dir);
    db = new DatabaseSync(path.join(dir, 'memorix.db'));
    db.exec('PRAGMA foreign_keys = ON');
  });
  afterEach(() => {
    db.close();
    closeDatabase(dir);
    rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it('previews without mutations and rejects a non-past cutoff', () => {
    const input = prepare(store());
    applyProjectWrite(db, grant, input, 'device-a');
    advance();
    expect(retire(false)).toMatchObject({ pending: 1, receipts: 0 });
    expect(counts()).toEqual({ pending: 1, receipts: 1 });
    expect(() => retireProjectWrites(db, { before: Date.now(), apply: true })).toThrow();
    expect(() => retireProjectWrites(db, { before: Date.now() + day, apply: true })).toThrow();
    expect(counts()).toEqual({ pending: 1, receipts: 1 });
  });

  it('previews an old schema read-only and gives undated rows a full grace period', () => {
    const a = prepare(store());
    db.exec('DROP INDEX remote_pending_age; ALTER TABLE remote_pending DROP COLUMN last_seen');
    advance();
    db.exec('PRAGMA query_only=ON');
    expect(retire(false)).toMatchObject({ pending: 0, receipts: 0 });
    db.exec('PRAGMA query_only=OFF');
    expect(retire(true)).toMatchObject({ pending: 0, receipts: 0 });
    expect(prepare(store()).operationId).toBe(a.operationId);
    vi.setSystemTime(start + 20 * day);
    expect(retireProjectWrites(db, { before: start + 15 * day, apply: true })).toMatchObject({ pending: 1 });
  });

  it('does not age a just-committed request from its old prepare time', () => {
    const a = prepare(store());
    advance();
    applyProjectWrite(db, grant, a, 'device-a');
    expect(retire(true)).toMatchObject({ pending: 0, receipts: 0 });
    expect(prepare(store()).operationId).toBe(a.operationId);
  });

  it('fences expired uncommitted intent and its ID from every write route', () => {
    const input = prepare(store());
    advance();
    expect(retire(true)).toMatchObject({ pending: 1, receipts: 0 });
    expect(() => prepare(store())).toThrow(WriteRetired);
    expect(() => applyProjectWrite(db, grant, input, 'device-a')).toThrow(WriteRetired);
    expect(() => applyProjectWrite(db, grant, input)).toThrow(WriteRetired);
    expect(() => acknowledgeProjectWrite(db, grant, 'device-a', input.operationId)).toThrow(WriteRetired);
    expect(db.prepare('SELECT COUNT(*) AS n FROM observations').get()?.n).toBe(0);
  });

  it('keeps committed unacknowledged intent fenced after retirement in separate batches', () => {
    const input = prepare(store());
    applyProjectWrite(db, grant, input, 'device-a');
    advance();
    expect(retire(true)).toMatchObject({ pending: 1, receipts: 0 });
    expect(retire(true)).toMatchObject({ pending: 0, receipts: 1 });
    expect(() => prepare(store())).toThrow(WriteRetired);
    expect(() => applyProjectWrite(db, grant, input, 'device-a')).toThrow(WriteRetired);
    expect(() => applyProjectWrite(db, grant, input)).toThrow(WriteRetired);
    expect(() => acknowledgeProjectWrite(db, grant, 'device-a', input.operationId)).toThrow(WriteRetired);
    expect(db.prepare('SELECT COUNT(*) AS n FROM observations').get()?.n).toBe(1);
  });

  it('permits a new ID for an acknowledged intent without repeating its business change', () => {
    const input = prepare(store());
    applyProjectWrite(db, grant, input, 'device-a');
    acknowledgeProjectWrite(db, grant, 'device-a', input.operationId);
    advance();
    expect(retire(true)).toMatchObject({ pending: 0, receipts: 1 });
    expect(() => applyProjectWrite(db, grant, input)).toThrow(WriteRetired);
    expect(() => acknowledgeProjectWrite(db, grant, 'device-a', input.operationId)).toThrow(WriteRetired);
    const next = prepare(store());
    expect(next.operationId).not.toBe(input.operationId);
    expect(applyProjectWrite(db, grant, next, 'device-a').receipt.changes[0].changed).toBe(false);
    expect(db.prepare('SELECT COUNT(*) AS n FROM observations').get()?.n).toBe(1);
  });

  it('refreshes the active peer and retains its shared receipt when the other device expires', () => {
    const a = prepare(store(), 'device-a');
    const b = prepare(store(), 'device-b');
    expect(a.operationId).toBe(b.operationId);
    const result = applyProjectWrite(db, grant, a, 'device-a');
    advance();
    expect(prepare(store(), 'device-b').operationId).toBe(b.operationId);
    expect(retire(true)).toMatchObject({ pending: 1, receipts: 0 });
    expect(retire(true)).toMatchObject({ pending: 0, receipts: 0 });
    expect(applyProjectWrite(db, grant, b, 'device-b')).toEqual({ replayed: true, receipt: result.receipt });
    expect(acknowledgeProjectWrite(db, grant, 'device-b', b.operationId)).toEqual({ acknowledged: true });
  });

  it('bounds each batch and keeps account and project intents isolated', () => {
    const a = prepare(store(), 'device-a');
    const other = { accountId: 'account-b', projectId: 'project-b' };
    const b = prepare(store(), 'device-b', other);
    expect(a.operationId).not.toBe(b.operationId);
    advance();
    expect(retire(true, 1)).toMatchObject({ pending: 1, receipts: 0 });
    expect(counts().pending).toBe(1);
    expect(retire(true, 1)).toMatchObject({ pending: 1, receipts: 0 });
    expect(counts().pending).toBe(0);
    expect(() => applyProjectWrite(db, grant, a)).toThrow(WriteRetired);
    expect(() => applyProjectWrite(db, other, b)).toThrow(WriteRetired);
  });

  it('rolls back the retirement batch if deleting a receipt fails', () => {
    const input = prepare(store());
    applyProjectWrite(db, grant, input, 'device-a');
    acknowledgeProjectWrite(db, grant, 'device-a', input.operationId);
    advance();
    db.exec("CREATE TRIGGER fail_retirement BEFORE DELETE ON remote_operations BEGIN SELECT RAISE(ABORT, 'injected'); END");
    expect(() => retire(true)).toThrow();
    expect(counts()).toEqual({ pending: 0, receipts: 1 });
    expect(applyProjectWrite(db, grant, input)).toMatchObject({ replayed: true });
    db.exec('DROP TRIGGER fail_retirement');
    expect(retire(true)).toMatchObject({ pending: 0, receipts: 1 });
    expect(() => applyProjectWrite(db, grant, input)).toThrow(WriteRetired);
  });
});
