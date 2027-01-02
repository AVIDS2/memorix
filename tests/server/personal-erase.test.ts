import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { personalDigest } from '../../src/remote/personal-contract.js';
import { applyPersonalErasure, previewPersonalErasure } from '../../src/remote/personal-erase.js';
import { personalFixture } from './personal-admin-fixture.js';

let f: ReturnType<typeof personalFixture>;
const at = '2026-06-01T00:00:00.000Z';
const reason = 'Retire rule';

beforeEach(() => { f = personalFixture(); });
afterEach(() => { f.cleanup(); });

function archive(id: string) {
  f.db(db => {
    const row = db.prepare('SELECT ownerId FROM long_term_memories WHERE id=?').get(id)!;
    const requestHash = personalDigest({ action: 'archive', id, reason });
    const receipt = { operationId: randomUUID(), action: 'archive', id, state: 'archived', committedAt: at, requestHash };
    db.prepare("UPDATE long_term_memories SET state='archived', updatedAt=?, archivedAt=? WHERE id=?").run(at, at, id);
    db.prepare(`INSERT INTO long_term_memory_events (id,memoryId,kind,fromState,toState,detail,createdAt)
      VALUES (?,?,'archived','qualified','archived',?,?)`).run(randomUUID(), id, reason, at);
    db.prepare("INSERT INTO remote_personal_operations VALUES (?,'',?,'device','team/books',?)")
      .run(String(row.ownerId), requestHash, JSON.stringify(receipt));
  });
}

it('erases the record and dependent data while retaining content-free receipts and replays safely', () => {
  const id = f.ids[0];
  archive(id);
  const request = { ids: [id] };
  const preview = previewPersonalErasure(f.ctx, request);
  expect(preview.ids).toEqual([id]);
  expect(preview.items).toMatchObject([{ id, title: 'Synthetic preference 0', state: 'archived' }]);
  expect(applyPersonalErasure(f.ctx, request, preview.digest)).toMatchObject({ changed: 1, replayed: false });
  f.db(db => {
    for (const table of ['long_term_memories', 'long_term_memory_evidence', 'long_term_memory_events', 'remote_personal_records']) {
      const column = table === 'long_term_memories' ? 'id' : 'memoryId';
      const key = table === 'remote_personal_records' ? 'memory_id' : column;
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${key}=?`).get(id)?.n).toBe(0);
    }
    const operations = db.prepare('SELECT result_json FROM remote_personal_operations WHERE json_extract(result_json, \'$.id\')=?').all(id);
    expect(operations).toHaveLength(2);
    expect(operations.map(row => JSON.parse(String(row.result_json)).action).sort()).toEqual(['add', 'archive']);
    expect(JSON.stringify(operations)).not.toContain('Synthetic content');
    expect(JSON.stringify(operations)).not.toContain('Synthetic preference');
  });
  expect(applyPersonalErasure(f.ctx, request, preview.digest)).toMatchObject({ changed: 0, replayed: true });
});

it('does not report a prior erasure as current after an old copy reappears', () => {
  const id = f.ids[0]; archive(id);
  f.db(db => db.exec("CREATE TABLE old_copy AS SELECT * FROM long_term_memories WHERE state='archived'"));
  const request = { ids: [id] }, preview = previewPersonalErasure(f.ctx, request);
  applyPersonalErasure(f.ctx, request, preview.digest);
  f.db(db => db.exec('INSERT INTO long_term_memories SELECT * FROM old_copy'));
  expect(() => applyPersonalErasure(f.ctx, request, preview.digest)).toThrow();
  f.db(db => { expect(db.prepare('SELECT id FROM long_term_memories WHERE id=?').get(id)).toBeDefined(); });
});

it('rejects an active record', () => {
  expect(() => previewPersonalErasure(f.ctx, { ids: [f.ids[0]] })).toThrow();
});

it('rejects a stale preview without deleting any record', () => {
  const id = f.ids[0]; archive(id);
  const request = { ids: [id] }, preview = previewPersonalErasure(f.ctx, request);
  f.db(db => { db.prepare('UPDATE long_term_memories SET content=? WHERE id=?').run('Changed after preview', id); });
  expect(() => applyPersonalErasure(f.ctx, request, preview.digest)).toThrow();
  f.db(db => { expect(db.prepare('SELECT id FROM long_term_memories WHERE id=?').get(id)).toBeDefined(); });
});

it('rejects a revoked device after preview', () => {
  const id = f.ids[0]; archive(id);
  const request = { ids: [id] }, preview = previewPersonalErasure(f.ctx, request);
  f.access(db => { db.prepare("UPDATE personal_grants SET access='revoked' WHERE device_id='device'").run(); });
  expect(() => applyPersonalErasure(f.ctx, request, preview.digest)).toThrow();
  f.db(db => { expect(db.prepare('SELECT id FROM long_term_memories WHERE id=?').get(id)).toBeDefined(); });
});

it('rolls back the entire batch when a deletion fails', () => {
  const ids = f.ids.slice(0, 2); ids.forEach(archive);
  const request = { ids }, preview = previewPersonalErasure(f.ctx, request);
  f.db(db => { db.exec(`CREATE TRIGGER reject_delete BEFORE DELETE ON long_term_memories
    WHEN OLD.id='${[...ids].sort()[1]}' BEGIN SELECT RAISE(ABORT, 'synthetic interruption'); END`); });
  expect(() => applyPersonalErasure(f.ctx, request, preview.digest)).toThrow();
  f.db(db => { for (const id of ids) expect(db.prepare('SELECT id FROM long_term_memories WHERE id=?').get(id)).toBeDefined(); });
});

it('rejects missing original receipts', () => {
  const id = f.ids[0]; archive(id);
  f.db(db => { db.prepare("DELETE FROM remote_personal_operations WHERE json_extract(result_json, '$.id')=? AND json_extract(result_json, '$.action')='add'").run(id); });
  expect(() => previewPersonalErasure(f.ctx, { ids: [id] })).toThrow();
});

it('preserves a migration checkpoint even when it covers another record of the same owner', () => {
  const id = f.ids[0]; archive(id);
  f.db(db => db.exec(`CREATE TABLE remote_personal_batches(owner_id TEXT);
    CREATE TABLE remote_personal_sources(owner_id TEXT);
    CREATE TABLE remote_personal_source_bindings(binding TEXT);
    INSERT INTO remote_personal_batches SELECT ownerId FROM long_term_memories LIMIT 1`));
  expect(() => previewPersonalErasure(f.ctx, { ids: [id] })).toThrow(/migration/);
});

it('does not trust a deleted grant or a project change even after commit', () => {
  const id = f.ids[0]; archive(id);
  const request = { ids: [id] };
  const preview = previewPersonalErasure(f.ctx, request);
  const result = applyPersonalErasure(f.ctx, request, preview.digest);
  expect(result.items).toEqual([]);
  f.access(db => { db.exec("UPDATE personal_grants SET access='read'"); });
  expect(() => applyPersonalErasure(f.ctx, request, preview.digest)).toThrow();
  expect(() => applyPersonalErasure({ ...f.ctx, origin: 'https://elsewhere.invalid/team/books' }, request, preview.digest)).toThrow();
});

it('rejects an incoming replacement link', () => {
  const [id, other] = f.ids; archive(id);
  f.db(db => { db.prepare('UPDATE long_term_memories SET supersededBy=? WHERE id=?').run(id, other); });
  expect(() => previewPersonalErasure(f.ctx, { ids: [id] })).toThrow();
});
