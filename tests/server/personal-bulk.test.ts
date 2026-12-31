import { describe, expect, it } from 'vitest';
import {
  applyPersonalArchive, previewPersonalArchive, reviewPersonalMemories,
} from '../../src/remote/personal-bulk.js';
import { personalFixture } from './personal-admin-fixture.js';

describe('personal bulk administration', () => {
  it('pages past 100 records in ID order without duplicates and honors the cutoff', () => {
    const f = personalFixture(125);
    try {
      const first = reviewPersonalMemories(f.ctx, { limit: 100 });
      expect(first.items).toHaveLength(100);
      expect(first.next).toBeTruthy();
      const second = reviewPersonalMemories(f.ctx, { limit: 100, afterId: first.next });
      const ids = [...first.items, ...second.items].map(item => item.id);
      expect(ids).toEqual([...f.ids].sort());
      expect(new Set(ids).size).toBe(125);
      expect(reviewPersonalMemories(f.ctx, { before: '1970-01-01T00:00:00.000Z' }).items).toEqual([]);
    } finally { f.cleanup(); }
  });

  it('archives only selected records, preserves exceptions and replays without another change', () => {
    const f = personalFixture();
    try {
      const selection = { ids: f.ids, except: [f.ids[1]], mode: 'archive' as const };
      const preview = previewPersonalArchive(f.ctx, selection);
      expect(preview.ids).toEqual([f.ids[0], f.ids[2]].sort());
      expect(preview.items.map(r => r.id)).toEqual(preview.ids);
      expect(applyPersonalArchive(f.ctx, selection, preview.digest)).toMatchObject({ changed: 2, replayed: false });
      expect(reviewPersonalMemories(f.ctx, {}).items.map(item => item.id)).toEqual([f.ids[1]]);
      expect(reviewPersonalMemories(f.ctx, { archived: true }).items.map(item => item.id)).toEqual(preview.ids);
      expect(applyPersonalArchive(f.ctx, selection, preview.digest)).toMatchObject({ replayed: true });
      f.db(db => {
        const rows = db.prepare('SELECT id, state FROM long_term_memories ORDER BY id').all();
        expect(rows.filter(row => row.state === 'archived')).toHaveLength(2);
        expect(rows).toHaveLength(3);
      });
    } finally { f.cleanup(); }
  });

  it('rejects invalid selections and stale previews without changing other records', () => {
    const f = personalFixture();
    try {
      expect(() => reviewPersonalMemories(f.ctx, { before: 'invalid' })).toThrow();
      expect(() => previewPersonalArchive(f.ctx, { ids: [f.ids[0], '00000000-0000-4000-8000-000000000000'], mode: 'archive' })).toThrow();
      const selection = { ids: f.ids, mode: 'archive' as const };
      const preview = previewPersonalArchive(f.ctx, selection);
      f.db(db => db.prepare('UPDATE long_term_memories SET title=? WHERE id=?').run('Changed after preview', f.ids[0]));
      expect(() => applyPersonalArchive(f.ctx, selection, preview.digest)).toThrow();
      expect(reviewPersonalMemories(f.ctx, {}).items).toHaveLength(3);
    } finally { f.cleanup(); }
  });

  it('checks current authorization even when replaying a successful operation', () => {
    const f = personalFixture();
    try {
      const selection = { ids: [f.ids[0]], mode: 'archive' as const };
      const preview = previewPersonalArchive(f.ctx, selection);
      applyPersonalArchive(f.ctx, selection, preview.digest);
      f.access(db => db.prepare("UPDATE personal_grants SET access='revoked' WHERE device_id=?").run('device'));
      expect(() => reviewPersonalMemories(f.ctx, {})).toThrow();
      expect(() => applyPersonalArchive(f.ctx, selection, preview.digest)).toThrow();
    } finally { f.cleanup(); }
  });

  it('keeps review read-only, respects validation dates and checks membership again', () => {
    const f = personalFixture();
    try {
      const [rule, protectedId, foreign] = f.ids;
      f.db(db => {
        db.prepare("UPDATE long_term_memories SET lastValidatedAt='2026-06-01T00:00:00.000Z' WHERE id=?").run(protectedId);
        db.prepare("UPDATE long_term_memories SET portability='project-bound', originProjectId='other/books' WHERE id=?").run(foreign);
      });
      expect(reviewPersonalMemories(f.ctx, { before: '2026-05-01T00:00:00.000Z' }).items.map(r => r.id)).toEqual([rule]);
      expect(reviewPersonalMemories(f.ctx).items).toHaveLength(2);
      const selection = { ids: [rule], mode: 'revoke' as const };
      expect(() => previewPersonalArchive(f.ctx, { ...selection, ids: [rule, foreign] })).toThrow();
      expect(() => previewPersonalArchive(f.ctx, { ...selection, ids: [rule, rule] })).toThrow();
      expect(() => previewPersonalArchive(f.ctx, { ...selection, except: [foreign] })).toThrow();
      const preview = previewPersonalArchive(f.ctx, selection);
      expect(() => applyPersonalArchive(f.ctx, { ...selection, mode: 'archive' }, preview.digest)).toThrow();
      f.db(db => db.prepare("DELETE FROM remote_personal_records WHERE memory_id=?").run(rule));
      expect(() => applyPersonalArchive(f.ctx, selection, preview.digest)).toThrow();
      f.db(db => expect(db.prepare("SELECT count(*) n FROM long_term_memories WHERE state='qualified'").get()?.n).toBe(3));
    } finally { f.cleanup(); }
  });

  it('fails closed if a required receipt is skipped or a restored record becomes active again', () => {
    const f = personalFixture();
    try {
      const selection = { ids: f.ids, mode: 'revoke' as const };
      const { digest } = previewPersonalArchive(f.ctx, selection);
      f.db(db => db.exec('CREATE TRIGGER skip BEFORE INSERT ON remote_personal_operations BEGIN SELECT RAISE(IGNORE); END'));
      expect(() => applyPersonalArchive(f.ctx, selection, digest)).toThrow();
      expect(reviewPersonalMemories(f.ctx).items).toHaveLength(3);
      f.db(db => db.exec('DROP TRIGGER skip'));
      applyPersonalArchive(f.ctx, selection, digest);
      f.db(db => db.exec("UPDATE long_term_memories SET state='qualified'"));
      expect(() => applyPersonalArchive(f.ctx, selection, digest)).toThrow();
    } finally { f.cleanup(); }
  });

  it('rolls back the whole batch when a later archive fails', () => {
    const f = personalFixture();
    try {
      const selection = { ids: f.ids, mode: 'archive' as const };
      const preview = previewPersonalArchive(f.ctx, selection);
      const lastId = [...f.ids].sort().at(-1)!;
      f.db(db => db.exec(`CREATE TRIGGER fail_last_archive BEFORE UPDATE OF state ON long_term_memories
        WHEN NEW.id='${lastId}' AND NEW.state='archived' BEGIN SELECT RAISE(ABORT, 'injected failure'); END`));
      expect(() => applyPersonalArchive(f.ctx, selection, preview.digest)).toThrow();
      expect(reviewPersonalMemories(f.ctx, {}).items).toHaveLength(3);
      f.db(db => db.exec('DROP TRIGGER fail_last_archive'));
      expect(applyPersonalArchive(f.ctx, selection, preview.digest)).toMatchObject({ changed: 3, replayed: false });
    } finally { f.cleanup(); }
  });
});
