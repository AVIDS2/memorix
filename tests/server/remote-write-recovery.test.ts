import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acknowledgeProjectWrite, applyProjectWrite, prepareProjectWrite, WriteConflict } from '../../src/server/project-write.js';
import { closeDatabase, getDatabase } from '../../src/store/sqlite-db.js';

describe('remote write recovery', () => {
  const grant = { accountId: 'account-a', projectId: 'project-a' };
  let dir: string;
  let db: DatabaseSync;
  const store = (narrative = 'A') => ({
    action: 'store', operationId: randomUUID(), topicKey: 'example/topic', title: 'Example',
    narrative, entityName: 'Example', type: 'decision', facts: [], concepts: [], filesModified: [],
  });
  const prepare = (input: ReturnType<typeof store>, device = 'device-a', scope = grant) => {
    const { operationId } = prepareProjectWrite(db, scope, device, input);
    return { ...input, operationId };
  };
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'memorix-recovery-'));
    getDatabase(dir);
    closeDatabase(dir);
    db = new DatabaseSync(path.join(dir, 'memorix.db'));
    db.exec('PRAGMA foreign_keys = ON');
  });
  afterEach(() => {
    db.close();
    closeDatabase(dir);
    rmSync(dir, { recursive: true, force: true });
  });

  it('shares an intent across devices and acknowledges each device separately', () => {
    const a = prepare(store(), 'device-a');
    const b = prepare(store(), 'device-b');
    expect(a.operationId).toBe(b.operationId);
    const result = applyProjectWrite(db, grant, a, 'device-a');
    expect(applyProjectWrite(db, grant, b, 'device-b')).toEqual({ replayed: true, receipt: result.receipt });
    expect(acknowledgeProjectWrite(db, grant, 'device-a', a.operationId)).toEqual({ acknowledged: true });
    expect(applyProjectWrite(db, grant, b, 'device-b').receipt).toEqual(result.receipt);
    expect(acknowledgeProjectWrite(db, grant, 'device-b', b.operationId)).toEqual({ acknowledged: true });
  });

  it('rejects unprepared and cross-account or cross-project operations', () => {
    const input = prepare(store());
    expect(() => applyProjectWrite(db, grant, store(), 'device-a')).toThrow(WriteConflict);
    expect(() => applyProjectWrite(db, { ...grant, accountId: 'account-b' }, input, 'device-a')).toThrow(WriteConflict);
    expect(() => applyProjectWrite(db, { ...grant, projectId: 'project-b' }, input, 'device-a')).toThrow(WriteConflict);
    expect(() => applyProjectWrite(db, grant, input, 'device-b')).toThrow(WriteConflict);
  });

  it('rejects a stale pending retry after a different intent commits', () => {
    const a = prepare(store('A'));
    const b = prepare(store('B'));
    applyProjectWrite(db, grant, b, 'device-a');
    expect(() => applyProjectWrite(db, grant, a, 'device-a')).toThrow(WriteConflict);
    expect(db.prepare('SELECT narrative FROM observations').get()?.narrative).toBe('B');
  });

  it('rejects a previously committed retry after the target changes', () => {
    const a = prepare(store('A'));
    applyProjectWrite(db, grant, a, 'device-a');
    const b = prepare(store('B'));
    applyProjectWrite(db, grant, b, 'device-a');
    expect(() => applyProjectWrite(db, grant, a, 'device-a')).toThrow(WriteConflict);
  });

  it('allows A B A after each operation is acknowledged and ignores an old acknowledgement', () => {
    const a = prepare(store('A'));
    applyProjectWrite(db, grant, a, 'device-a');
    acknowledgeProjectWrite(db, grant, 'device-a', a.operationId);
    const b = prepare(store('B'));
    applyProjectWrite(db, grant, b, 'device-a');
    acknowledgeProjectWrite(db, grant, 'device-a', b.operationId);
    const again = prepare(store('A'));
    expect(again.operationId).not.toBe(a.operationId);
    acknowledgeProjectWrite(db, grant, 'device-a', a.operationId);
    expect(applyProjectWrite(db, grant, again, 'device-a').receipt.changes[0]).toMatchObject({ changed: true, revisionCount: 3 });
  });

  it('rolls back the write on receipt failure and permits retry of the pending operation', () => {
    const input = prepare(store());
    // Create the receipt table using the legacy protocol before installing the failure trigger.
    applyProjectWrite(db, grant, { ...store(), topicKey: 'other/topic' });
    db.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON remote_operations BEGIN SELECT RAISE(ABORT, 'injected'); END");
    expect(() => applyProjectWrite(db, grant, input, 'device-a')).toThrow();
    expect(db.prepare('SELECT COUNT(*) AS n FROM observations WHERE topicKey=?').get(input.topicKey)?.n).toBe(0);
    db.exec('DROP TRIGGER fail_receipt');
    expect(applyProjectWrite(db, grant, input, 'device-a').receipt.changes[0].changed).toBe(true);
  });
});
