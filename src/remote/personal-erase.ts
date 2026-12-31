import { z } from 'zod/v4';
import { personalBatch, personalIds, type PersonalAdmin } from './personal-admin.js';
import { personalDigest, personalReceipt, personalRequest } from './personal-contract.js';

const selection = z.strictObject({ ids: personalIds });
type Selection = z.input<typeof selection>;

function erase(ctx: PersonalAdmin, input: Selection, digest?: string) {
  const { ids } = selection.parse(input);
  return personalBatch(ctx, {
    action: 'erase', ids, except: [],
    inspect({ db, grant }, targets) {
      // Recovery validates the whole enrolled set. Even an unrelated change
      // can invalidate a checkpoint for the same person.
      const ledger = db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type='table'
        AND name IN ('remote_personal_batches','remote_personal_sources','remote_personal_source_bindings')`).get()!.n;
      if (ledger !== 0 && (ledger !== 3 ||
          db.prepare('SELECT 1 FROM remote_personal_batches WHERE owner_id=? LIMIT 1').get(grant.ownerId) ||
          db.prepare('SELECT 1 FROM remote_personal_sources WHERE owner_id=? LIMIT 1').get(grant.ownerId))) {
        throw new Error('Preserve personal migration history.');
      }
      if (db.prepare(`SELECT 1 FROM long_term_memories WHERE supersededBy IN (SELECT value FROM json_each(?)) LIMIT 1`)
        .get(JSON.stringify(ids))) throw new Error('Preserve replacement history.');

      // Only plain, independently added records qualify. Keep both original
      // receipts so a retry cannot create the same memory after removal.
      const get = db.prepare(`SELECT result_json,project_id FROM remote_personal_operations
        WHERE owner_id=? AND scope_key=? AND request_hash=?`);
      return targets.map(({ row, events }) => {
        const end = events.at(-1);
        const id = String(row.id);
        if (row.state !== 'archived' || row.supersededBy || end?.kind !== 'archived' ||
            end.toState !== 'archived' || typeof end.detail !== 'string' || row.archivedAt !== end.createdAt ||
            row.updatedAt !== end.createdAt || events[0]?.kind !== 'created' || events[0].createdAt !== row.createdAt) {
          throw new Error('Expected an archived personal record with intact history.');
        }
        const add = personalRequest.parse({
          action: 'add', scope: row.scope, kind: row.kind, portability: row.portability,
          title: row.title, content: row.content, facts: JSON.parse(String(row.factsJson)),
          tags: JSON.parse(String(row.tagsJson)), ...(row.applicability ? { applicability: row.applicability } : {}),
        });
        if (add.action !== 'add') throw new Error('Invalid personal record.');
        const archive = { action: 'archive' as const, id, reason: end.detail };
        return [add, archive].map(request => {
          const hash = personalDigest(request);
          const scope = request.action === 'add' && row.portability === 'project-bound' ? String(row.originProjectId) : '';
          const op = get.get(grant.ownerId, scope, hash);
          if (!op) throw new Error('Missing original personal receipt.');
          const receipt = personalReceipt.parse(JSON.parse(String(op.result_json)));
          const first = receipt.state === 'candidate' ? events[0] : events[1];
          if (receipt.action !== request.action || receipt.id !== id || receipt.requestHash !== hash ||
              (request.action === 'add'
                ? op.project_id !== row.originProjectId || !['candidate','qualified'].includes(receipt.state) ||
                  receipt.state !== first?.toState || receipt.committedAt !== first?.createdAt
                : receipt.state !== 'archived' || receipt.committedAt !== row.archivedAt)) {
            throw new Error('Mismatched personal receipt.');
          }
          return receipt;
        });
      });
    },
    change({ db, grant }, targets) {
      db.exec('PRAGMA secure_delete=ON');
      const remove = db.prepare("DELETE FROM long_term_memories WHERE id=? AND ownerId=? AND state='archived'");
      for (const { row } of targets) {
        if (remove.run(row.id, grant.ownerId).changes !== 1) throw new Error('Incomplete personal erasure.');
      }
    },
    verify({ db }, selected) {
      const residual = db.prepare(`SELECT 1 FROM long_term_memories WHERE id=?
        UNION ALL SELECT 1 FROM remote_personal_records WHERE memory_id=?
        UNION ALL SELECT 1 FROM long_term_memory_evidence WHERE memoryId=?
        UNION ALL SELECT 1 FROM long_term_memory_events WHERE memoryId=?`);
      for (const id of selected) {
        if (residual.get(id, id, id, id)) throw new Error('Personal data still present.');
      }
      return 'absent';
    },
  }, digest);
}

/** Review only already-archived, unlinked records in a dedicated personal store. */
export function previewPersonalErasure(ctx: PersonalAdmin, input: Selection) {
  return erase(ctx, input);
}

/** Remove current SQLite rows only. Does not sanitize backups, other clients or prior disclosures. */
export function applyPersonalErasure(ctx: PersonalAdmin, input: Selection, digest: string) {
  return erase(ctx, input, z.string().parse(digest));
}
