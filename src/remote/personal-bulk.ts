import { randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import { administer, personalBatch, personalIds, visiblePersonal, type PersonalAdmin } from './personal-admin.js';
import { personalDigest } from './personal-contract.js';

const page = z.strictObject({
  limit: z.int().min(1).max(100).default(50), afterId: z.uuid().optional(), before: z.iso.datetime().optional(),
  archived: z.boolean().default(false),
});

/** Keyset browsing only. An old validation date is a reason to review,
 * never an instruction to withdraw or delete a still-valid preference. */
export function reviewPersonalMemories(ctx: PersonalAdmin, input: z.input<typeof page> = {}) {
  const { limit, afterId, before, archived } = page.parse(input);
  return administer(ctx, 'read', ({ db, grant }) => {
    // The service creates both tables on the first authorized write.
    const installed = db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type='table'
      AND name IN ('remote_personal_records','remote_personal_operations')`).get()!.n;
    if (installed === 0) return { items: [] };
    if (installed !== 2) throw new Error('Incomplete personal ledger.');
    const date = archived ? 'm.archivedAt' : 'COALESCE(m.lastValidatedAt,m.approvedAt,m.qualifiedAt,m.updatedAt)';
    const status = archived ? "m.state='archived'" : "m.state IN ('candidate','qualified','approved')";
    const rows = db.prepare(`SELECT m.id,m.title,m.state,m.portability,m.updatedAt,${date} AS reviewDate
      ${visiblePersonal} AND ${status} AND m.id>? AND (? IS NULL OR julianday(${date})<julianday(?))
      ORDER BY m.id LIMIT ?`).all(grant.ownerId, grant.projectId, afterId ?? '', before ?? null, before ?? null, limit + 1);
    const items = rows.slice(0, limit).map(r => ({
      id: String(r.id), title: String(r.title), state: String(r.state), portability: String(r.portability),
      updatedAt: String(r.updatedAt), reviewDate: String(r.reviewDate),
    }));
    return { items, ...(rows.length > limit ? { next: items[limit - 1].id } : {}) };
  });
}

const selection = z.strictObject({
  mode: z.enum(['archive', 'revoke']), ids: personalIds, except: z.array(z.uuid()).max(1000).default([]),
});
type Selection = z.input<typeof selection>;

function archive(ctx: PersonalAdmin, input: Selection, digest?: string) {
  const { mode, ids, except } = selection.parse(input);
  if (new Set(except).size !== except.length) throw new Error('Repeated exception.');
  const reason = mode === 'revoke' ? 'Withdrawn by personal review' : 'Archived by personal review';
  return personalBatch(ctx, {
    action: mode, ids, except,
    inspect(_, targets) {
      for (const { row, events } of targets) {
        if (!['qualified','approved','candidate'].includes(String(row.state)) ||
            events.at(-1)?.toState !== row.state || row.archivedAt || row.supersededBy) {
          throw new Error('Expected a current personal record.');
        }
      }
    },
    change({ db, grant }, targets) {
      // Use the normal archive event and per-item receipt format. A revoked
      // rule remains available for explicit history and migration recovery.
      const now = new Date().toISOString();
      const retire = db.prepare(`UPDATE long_term_memories SET state='archived', archivedAt=?, updatedAt=?
        WHERE id=? AND ownerId=? AND state=?`);
      const log = db.prepare(`INSERT INTO long_term_memory_events
        (id,memoryId,kind,fromState,toState,detail,createdAt) VALUES (?,?,'archived',?,'archived',?,?)`);
      const receipt = db.prepare(`INSERT INTO remote_personal_operations
        (owner_id,scope_key,request_hash,device_id,project_id,result_json) VALUES (?,'',?,?,?,?)`);
      for (const { row } of targets) {
        const id = String(row.id);
        if (retire.run(now, now, id, grant.ownerId, row.state).changes !== 1) throw new Error('Archive failed.');
        if (log.run(randomUUID(), id, row.state, reason, now).changes !== 1) throw new Error('Missing archive event.');
        const requestHash = personalDigest({ action: 'archive', id, reason });
        const saved = receipt.run(grant.ownerId, requestHash, grant.deviceId, grant.projectId, JSON.stringify({
          action: 'archive', id, state: 'archived', committedAt: now, requestHash, operationId: randomUUID(),
        }));
        if (saved.changes !== 1) throw new Error('Missing archive receipt.');
      }
    },
    verify({ db, grant }, selected) {
      const read = db.prepare(`SELECT m.* ${visiblePersonal} AND m.id=? AND m.state='archived'
        AND m.updatedAt=m.archivedAt AND EXISTS (SELECT 1 FROM long_term_memory_events e
          WHERE e.memoryId=m.id AND e.kind='archived' AND e.createdAt=m.archivedAt AND e.detail=?)`);
      const receipt = db.prepare(`SELECT result_json FROM remote_personal_operations
        WHERE owner_id=? AND scope_key='' AND request_hash=?`);
      return selected.map(id => {
        const row = read.get(grant.ownerId, grant.projectId, id, reason);
        const op = receipt.get(grant.ownerId, personalDigest({ action: 'archive', id, reason }));
        if (!row || !op) throw new Error('Archive no longer intact.');
        return [row, op.result_json];
      });
    },
  }, digest);
}

export function previewPersonalArchive(ctx: PersonalAdmin, input: Selection) {
  return archive(ctx, input);
}

export function applyPersonalArchive(ctx: PersonalAdmin, input: Selection, digest: string) {
  return archive(ctx, input, z.string().parse(digest));
}
