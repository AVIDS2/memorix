import { randomUUID } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { personalDigest, personalRequest } from '../../src/remote/personal-contract.js';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LongTermMemoryStore } from '../../src/memory/long-term-store.js';
import { makeMigrationFixture } from './personal-migration-fixture.js';
import { applyPersonalImport, previewPersonalImport, previewPersonalReturn, restorePersonalCopy } from '../../src/remote/personal-migration.js';

let f: ReturnType<typeof makeMigrationFixture>;
const subject = { accountId: 'account', personId: 'person' };
const batch = { ...subject, batchId: 'west-east' };
beforeEach(() => { f = makeMigrationFixture(); });
afterEach(() => f?.cleanup());

function input() {
  const sources = [{ source: 'west', file: f.sourceFile }, { source: 'east', file: f.otherFile }];
  const owners = sources.map(({ source }, index) => ({
    ...subject, source, legacyOwner: index ? 'old-b' : 'old-a', confirmed: true,
  }));
  const unresolved = { accessDir: f.accessDir, cloudFile: f.cloudFile, sources, review: { owners } };
  const duplicate = previewPersonalImport(unresolved);
  return { ...unresolved, review: { owners, duplicates: [duplicate.rows.map(row => row.digest)] } };
}

function grant(access: 'read' | 'write' | 'revoked') {
  const db = new DatabaseSync(join(f.accessDir, 'remote-devices.sqlite'));
  try { db.prepare('UPDATE personal_grants SET access=?').run(access); } finally { db.close(); }
}

function apply() {
  const request = input();
  const plan = previewPersonalImport(request);
  const approval = { ...batch, previewDigest: plan.digest };
  const result = applyPersonalImport(request, approval);
  return { request, approval, result };
}

it('requires separate owner confirmation and duplicate review before an atomic import', () => {
  const files = [f.sourceFile, f.otherFile, f.cloudFile];
  const before = files.map(file => readFileSync(file));
  const request = input();
  expect(previewPersonalImport({ ...request, review: { owners: [] } }).counts.unclaimed).toBe(2);
  expect(previewPersonalImport({ ...request, review: { owners: request.review.owners } }).counts.conflict).toBe(2);
  const plan = previewPersonalImport(request);
  expect(plan.counts).toMatchObject({ new: 1, duplicate: 1, conflict: 0 });
  files.forEach((file, i) => expect(readFileSync(file).equals(before[i])).toBe(true));
  expect(() => applyPersonalImport(request, { ...batch, previewDigest: '0'.repeat(64) })).toThrow();
  const { result, approval } = apply();
  expect(result).toMatchObject({ replayed: false, created: 1, sources: 2 });
  const replay = applyPersonalImport(request, approval);
  expect(replay).toMatchObject({ ...result, replayed: true });
  files.slice(0, 2).forEach((file, i) => expect(readFileSync(file).equals(before[i])).toBe(true));
  f.withDb(f.cloudFile, db => {
    expect(db.prepare('SELECT ownerId FROM long_term_memories').all()).toEqual([{ ownerId: f.ownerId }]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM long_term_memory_events').get()?.n).toBe(2);
  });
});

it('rejects stale sources, path aliases and lost authorization even on replay', () => {
  const { request, approval } = apply();
  grant('revoked');
  expect(() => applyPersonalImport(request, approval)).toThrow();
  grant('write');
  expect(() => previewPersonalImport({ ...request, cloudFile: f.sourceFile })).toThrow();
  expect(() => previewPersonalImport({ ...request, sources: [request.sources[0], request.sources[0]] })).toThrow();
  f.withDb(f.sourceFile, db => db.exec("UPDATE long_term_memories SET content='edited after preview'"));
  expect(() => applyPersonalImport(request, approval)).toThrow();
  expect(previewPersonalImport(request).counts.conflict).toBeGreaterThan(0);
});

it('does not commit memories, audit events or partial enrollment on an injected write failure', () => {
  const request = input();
  const plan = previewPersonalImport(request);
  f.withDb(f.cloudFile, db => db.exec("CREATE TRIGGER fault BEFORE INSERT ON long_term_memory_events BEGIN SELECT RAISE(ABORT,'fault'); END"));
  expect(() => applyPersonalImport(request, { ...batch, previewDigest: plan.digest })).toThrow();
  f.withDb(f.cloudFile, db => {
    expect(db.prepare('SELECT COUNT(*) AS n FROM long_term_memories').get()?.n).toBe(0);
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='remote_personal_sources'").get()).toBeUndefined();
    db.exec('DROP TRIGGER fault');
  });
  expect(applyPersonalImport(request, { ...batch, previewDigest: plan.digest }).created).toBe(1);
});

it('requires a frozen writer and returns a separate verified copy without overwriting old or cloud files', () => {
  const { request, result } = apply();
  const recovery = { ...batch, deviceId: 'device', accessDir: f.accessDir, cloudFile: f.cloudFile,
    source: { ...request.sources[0], legacyOwner: 'old-a' }, checkpoint: result.checkpoint };
  expect(() => previewPersonalReturn(recovery)).toThrow();
  grant('read');
  const preview = previewPersonalReturn(recovery);
  const original = readFileSync(f.sourceFile), cloud = readFileSync(f.cloudFile);
  expect(() => restorePersonalCopy(recovery, '0'.repeat(64), f.root)).toThrow();
  const restored = restorePersonalCopy(recovery, preview.digest, f.root);
  expect(restored.file).not.toBe(f.sourceFile);
  expect(existsSync(restored.file)).toBe(true);
  expect(readFileSync(f.sourceFile).equals(original)).toBe(true);
  expect(readFileSync(f.cloudFile).equals(cloud)).toBe(true);
  const copy = new DatabaseSync(restored.file, { readOnly: true });
  try {
    expect(copy.prepare('SELECT ownerId, id FROM long_term_memories').get()).toEqual({ ownerId: 'old-a', id: f.firstId });
    expect(copy.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
  } finally { copy.close(); }
  f.withDb(f.sourceFile, db => db.exec("UPDATE long_term_memories SET content='offline'"));
  expect(() => previewPersonalReturn(recovery)).toThrow();
});

it('blocks receipt corruption and a different target account', () => {
  const { request, approval } = apply();
  expect(() => applyPersonalImport(request, { ...approval, accountId: 'other' })).toThrow();
  f.withDb(f.cloudFile, db => db.exec("UPDATE remote_personal_sources SET target_hash='partial' WHERE rowid=1"));
  expect(() => previewPersonalImport(request)).toThrow();
});

it('rejects a corrupted stored checkpoint on both replay and recovery', () => {
  const { request, approval, result } = apply();
  f.withDb(f.cloudFile, db => db.exec("UPDATE remote_personal_batches SET checkpoint='{}'"));
  expect(() => applyPersonalImport(request, approval)).toThrow();
  grant('read');
  expect(() => previewPersonalReturn({ ...batch, deviceId: 'device', accessDir: f.accessDir, cloudFile: f.cloudFile,
    source: { ...request.sources[0], legacyOwner: 'old-a' }, checkpoint: result.checkpoint })).toThrow();
});

function archiveFirst() {
  const at = '2026-06-01T00:00:00.000Z';
  f.withDb(f.cloudFile, db => {
    const id = String(db.prepare('SELECT id FROM long_term_memories').get()!.id);
    const reason = 'Retire this preference';
    const requestHash = personalDigest({ action: 'archive', id, reason });
    const receipt = { operationId: randomUUID(), action: 'archive', id, state: 'archived', committedAt: at, requestHash };
    db.prepare("UPDATE long_term_memories SET state='archived', updatedAt=?, archivedAt=? WHERE id=?").run(at, at, id);
    db.prepare(`INSERT INTO long_term_memory_events (id,memoryId,kind,fromState,toState,detail,createdAt)
      VALUES (?,?,'archived','qualified','archived',?,?)`).run(randomUUID(), id, reason, at);
    db.prepare("INSERT INTO remote_personal_operations VALUES (?,'',?,'device','team/books',?)")
      .run(f.ownerId, requestHash, JSON.stringify(receipt));
  });
  return at;
}

it('returns the receipted archive on the original ID and rejects a changed timestamp or missing operation', () => {
  const { request, result } = apply();
  const at = archiveFirst();
  grant('read');
  const recovery = { ...batch, deviceId: 'device', accessDir: f.accessDir, cloudFile: f.cloudFile,
    source: { ...request.sources[0], legacyOwner: 'old-a' }, checkpoint: result.checkpoint };
  const preview = previewPersonalReturn(recovery);
  expect(preview).toMatchObject({ operations: 1, updated: 1, inserted: 0 });
  const restored = restorePersonalCopy(recovery, preview.digest, f.root);
  const copy = new DatabaseSync(restored.file, { readOnly: true });
  try {
    expect(copy.prepare('SELECT id, state, archivedAt FROM long_term_memories').get())
      .toEqual({ id: f.firstId, state: 'archived', archivedAt: at });
  } finally { copy.close(); }
  f.withDb(f.cloudFile, db => db.exec("UPDATE long_term_memories SET archivedAt='2026-06-02T00:00:00.000Z'"));
  expect(() => previewPersonalReturn(recovery)).toThrow();
  f.withDb(f.cloudFile, db => db.exec('UPDATE long_term_memories SET archivedAt=updatedAt; DELETE FROM remote_personal_operations'));
  expect(() => previewPersonalReturn(recovery)).toThrow();
});

it('recognizes a deliberate re-add without an optional applicability field and keeps the retired row', () => {
  const { request, result } = apply();
  archiveFirst();
  f.withDb(f.cloudFile, db => {
    const at = '2026-06-02T00:00:00.000Z', id = randomUUID();
    const archived = db.prepare('SELECT id, title, content FROM long_term_memories').get()!;
    const add = personalRequest.parse({ action: 'add', title: archived.title, content: archived.content,
      kind: 'semantic', scope: 'user', portability: 'portable', afterArchive: archived.id });
    if (add.action !== 'add') throw new Error('Invalid fixture');
    const requestHash = personalDigest(add);
    db.prepare(`INSERT INTO long_term_memories
      (id,originProjectId,ownerId,scope,kind,state,portability,title,content,factsJson,tagsJson,origin,createdAt,updatedAt,qualifiedAt)
      VALUES (?,'team/books',?,'user','semantic','qualified','portable',?,?,'[]','[]','manual',?,?,?)`)
      .run(id, f.ownerId, add.title, add.content, at, at, at);
    db.prepare('INSERT INTO remote_personal_records VALUES (?,?)').run(id, f.ownerId);
    db.prepare(`INSERT INTO long_term_memory_evidence (id,memoryId,kind,referenceId,relation,createdAt)
      VALUES (?,?,'user',?,'user-confirmed',?)`).run(randomUUID(), id, f.ownerId, at);
    const event = db.prepare(`INSERT INTO long_term_memory_events (id,memoryId,kind,fromState,toState,createdAt)
      VALUES (?,?,?,?,?,?)`);
    event.run(randomUUID(), id, 'created', null, 'candidate', at);
    event.run(randomUUID(), id, 'qualified', 'candidate', 'qualified', at);
    const receipt = { operationId: randomUUID(), action: 'add', id, state: 'qualified', committedAt: at, requestHash };
    db.prepare("INSERT INTO remote_personal_operations VALUES (?,'',?,'device','team/books',?)")
      .run(f.ownerId, requestHash, JSON.stringify(receipt));
  });
  grant('read');
  const recovery = { ...batch, deviceId: 'device', accessDir: f.accessDir, cloudFile: f.cloudFile,
    source: { ...request.sources[0], legacyOwner: 'old-a' }, checkpoint: result.checkpoint };
  const preview = previewPersonalReturn(recovery);
  expect(preview).toMatchObject({ operations: 2, updated: 1, inserted: 1 });
  const restored = restorePersonalCopy(recovery, preview.digest, f.root);
  const copy = new DatabaseSync(restored.file, { readOnly: true });
  try {
    expect(copy.prepare('SELECT state FROM long_term_memories ORDER BY state').all())
      .toEqual([{ state: 'archived' }, { state: 'qualified' }]);
  } finally { copy.close(); }
});

it('cannot reclaim a renamed copy under a different person on the same account', () => {
  const { request } = apply();
  const db = new DatabaseSync(join(f.accessDir, 'remote-devices.sqlite'));
  try {
    db.prepare("INSERT INTO personal_owners VALUES ('account','other',?)").run('remote-' + randomUUID());
    db.exec("UPDATE personal_grants SET person_id='other'");
  } finally { db.close(); }
  const other = { ...request, sources: [{ ...request.sources[0], source: 'renamed' }],
    review: { owners: [{ ...request.review.owners[0], source: 'renamed', personId: 'other' }] } };
  expect(previewPersonalImport(other).counts.conflict).toBe(1);
});

it('prepares each lookup once per borrowed store and never reuses it across snapshots', () => {
  f.withDb(f.sourceFile, db => {
    const prepare = vi.spyOn(db, 'prepare');
    try {
      for (let pass = 1; pass <= 2; pass++) {
        db.exec('BEGIN');
        const expired = LongTermMemoryStore.withTransaction(db, store => {
          for (let i = 0; i < 12; i++) {
            const id = i % 2 ? f.firstId : f.secondId;
            expect(store.get(id)?.id).toBe(i % 2 ? id : undefined);
            expect(store.listEvidence(id)).toHaveLength(i % 2 ? 1 : 0);
            expect(store.listEvents(id)).toHaveLength(i % 2 ? 2 : 0);
          }
          return store;
        });
        expect(prepare).toHaveBeenCalledTimes(3 * pass);
        expect(() => expired.get(f.firstId)).toThrow();
        expect(() => expired.listEvidence(f.firstId)).toThrow();
        expect(() => expired.listEvents(f.firstId)).toThrow();
        db.exec('ROLLBACK');
      }
    } finally {
      prepare.mockRestore();
      if (db.isTransaction) db.exec('ROLLBACK');
    }
  });
});

it('rejects sidecars, rechecks the reviewed snapshot and never partially enrolls a changed source', () => {
  const request = input();
  const plan = previewPersonalImport(request);
  f.withDb(f.sourceFile, db => db.exec("UPDATE long_term_memories SET title='Revised before apply'"));
  expect(() => applyPersonalImport(request, { ...batch, previewDigest: plan.digest })).toThrow();
  f.withDb(f.cloudFile, db => expect(db.prepare('SELECT COUNT(*) AS n FROM long_term_memories').get()?.n).toBe(0));
  f.withDb(f.sourceFile, db => db.exec('PRAGMA journal_mode=WAL'));
  expect(() => previewPersonalImport(request)).toThrow();
});
