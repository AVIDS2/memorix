import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applyProjectWrite } from '../../src/server/project-write.js';
import { closeDatabase, getDatabase } from '../../src/store/sqlite-db.js';

describe('applyProjectWrite', () => {
  const grant = { accountId: 'account-a', projectId: 'project-a' };
  const otherGrant = { accountId: 'account-a', projectId: 'project-b' };
  let dir: string;
  let db: DatabaseSync;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'memorix-write-receipts-'));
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

  function store(topicKey = 'example/topic') {
    return {
      action: 'store',
      operationId: randomUUID(),
      title: 'Synthetic decision',
      narrative: 'Use the example implementation.',
      entityName: 'Example',
      type: 'decision',
      topicKey,
      facts: [],
      concepts: [],
      filesModified: [],
    };
  }

  function revisionCount(id: number) {
    const row = db.prepare('SELECT revisionCount FROM observations WHERE id = ?').get(id);
    return row?.revisionCount;
  }

  it('creates and updates a topic, and replays without adding a revision', () => {
    const first = store();
    const created = applyProjectWrite(db, grant, first);
    const id = created.receipt.changes[0].id;
    expect(created.replayed).toBe(false);
    expect(created.receipt).toMatchObject({ operationId: first.operationId, action: 'store' });
    expect(created.receipt.changes[0]).toMatchObject({ id, changed: true, revisionCount: 1 });

    const update = { ...store(), narrative: 'Use the revised implementation.' };
    const updated = applyProjectWrite(db, grant, update);
    expect(updated.receipt.changes[0]).toMatchObject({ id, changed: true, revisionCount: 2 });
    const replay = applyProjectWrite(db, grant, update);
    expect(replay).toEqual({ replayed: true, receipt: updated.receipt });
    expect(revisionCount(id)).toBe(2);
  });

  it('rejects reuse of an operation ID with a different payload', () => {
    const input = store();
    const result = applyProjectWrite(db, grant, input);
    const id = result.receipt.changes[0].id;
    expect(() => applyProjectWrite(db, grant, { ...input, narrative: 'Different content.' })).toThrow();
    expect(revisionCount(id)).toBe(1);
    expect(applyProjectWrite(db, grant, input)).toEqual({ replayed: true, receipt: result.receipt });
  });

  it('replays a receipt after reopening the database', () => {
    const input = store();
    const result = applyProjectWrite(db, grant, input);
    db.close();
    db = new DatabaseSync(path.join(dir, 'memorix.db'));
    expect(applyProjectWrite(db, grant, input)).toEqual({ replayed: true, receipt: result.receipt });
    expect(revisionCount(result.receipt.changes[0].id)).toBe(1);
  });

  it.each(['resolve', 'archive'] as const)('rejects a cross-project %s batch atomically', (action) => {
    const own = applyProjectWrite(db, grant, store('own/topic')).receipt.changes[0].id;
    const foreign = applyProjectWrite(db, otherGrant, store('foreign/topic')).receipt.changes[0].id;
    expect(() =>
      applyProjectWrite(db, grant, { action, operationId: randomUUID(), ids: [own, foreign] }),
    ).toThrow();
    const rows = db.prepare('SELECT status FROM observations WHERE id IN (?, ?) ORDER BY id').all(own, foreign);
    expect(rows.map((row) => row.status)).toEqual(['active', 'active']);
  });

  it.each(['resolve', 'archive'] as const)('replays a successful %s receipt', (action) => {
    const id = applyProjectWrite(db, grant, store()).receipt.changes[0].id;
    const input = { action, operationId: randomUUID(), ids: [id] };
    const result = applyProjectWrite(db, grant, input);
    expect(result.receipt.changes[0]).toMatchObject({ id, changed: true });
    expect(applyProjectWrite(db, grant, input)).toEqual({ replayed: true, receipt: result.receipt });
  });

  it('rejects stale writes and excludes restricted rows from both actions', () => {
    const input = store();
    const id = applyProjectWrite(db, grant, input).receipt.changes[0].id;
    expect(() => applyProjectWrite(db, grant, { ...store(), expectedRevision: 0 })).toThrow();
    db.prepare("UPDATE observations SET visibility='personal' WHERE id=?").run(id);
    expect(() => applyProjectWrite(db, grant, store())).toThrow();
    expect(() => applyProjectWrite(db, grant, { action: 'resolve', ids: [id], operationId: randomUUID() })).toThrow();
    expect(db.prepare('SELECT COUNT(*) AS n FROM remote_operations').get()?.n).toBe(1);
  });

  it('keeps a historical receipt after terminal transitions and skips unchanged bodies', () => {
    const input = store();
    const first = applyProjectWrite(db, grant, input);
    const id = first.receipt.changes[0].id;
    expect(applyProjectWrite(db, grant, store()).receipt.changes[0].changed).toBe(false);
    const second = applyProjectWrite(db, grant, { ...store(), narrative: 'updated', expectedRevision: 1 });
    expect(second.receipt.changes[0].revisionCount).toBe(2);
    expect(db.prepare('SELECT COUNT(*) AS n FROM observation_revisions').get()?.n).toBe(1);
    for (const action of ['resolve', 'archive']) {
      const op = { action, ids: [id], operationId: randomUUID() };
      const receipt = applyProjectWrite(db, grant, op).receipt;
      expect(receipt.changes[0]).toMatchObject({ changed: true, revisionCount: 2 });
      expect(applyProjectWrite(db, grant, op)).toEqual({ replayed: true, receipt });
    }
    expect(applyProjectWrite(db, grant, input).receipt).toEqual(first.receipt);
    expect(db.prepare('SELECT status FROM observations WHERE id=?').get(id)?.status).toBe('archived');
    expect(db.prepare('SELECT COUNT(*) AS n FROM observation_revisions').get()?.n).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM maintenance_jobs WHERE kind='vector-backfill'").get()?.n).toBe(0);
  });

  it('rolls back the observation and revision when receipt insertion fails', () => {
    const first = applyProjectWrite(db, grant, store());
    const id = first.receipt.changes[0].id;
    db.exec(`CREATE TRIGGER fail_remote_operation BEFORE INSERT ON remote_operations
      BEGIN SELECT RAISE(ABORT, 'injected receipt failure'); END`);
    const update = { ...store(), narrative: 'This update must roll back.' };
    expect(() => applyProjectWrite(db, grant, update)).toThrow();
    expect(revisionCount(id)).toBe(1);
    expect(db.prepare('SELECT narrative FROM observations WHERE id = ?').get(id)?.narrative).toBe(
      'Use the example implementation.',
    );
    expect(
      db.prepare('SELECT COUNT(*) AS n FROM observation_revisions WHERE observation_id = ?').get(id)?.n,
    ).toBe(0);
  });
});
