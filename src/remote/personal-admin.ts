/** Server-side SDK only. Paths are operator configuration, never request fields. */
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod/v4';
import { withRemotePersonalGrant, type RemotePersonalGrant } from '../project/personal-access.js';

const load = createRequire(import.meta.url);
export interface PersonalAdmin {
  accessDir: string;
  dataDir: string;
  credential: string;
  origin: string;
}

type Session = { db: DatabaseSync; grant: RemotePersonalGrant };
export const visiblePersonal = `FROM remote_personal_records r JOIN long_term_memories m
  ON m.id=r.memory_id AND m.ownerId=r.owner_id
  WHERE r.owner_id=? AND m.scope='user' AND m.origin='manual'
  AND (m.portability='portable' OR (m.portability='project-bound' AND m.originProjectId=?))
  AND (SELECT count(*) FROM long_term_memory_evidence WHERE memoryId=m.id)=1
  AND EXISTS(SELECT 1 FROM long_term_memory_evidence WHERE memoryId=m.id AND kind='user'
    AND relation='user-confirmed' AND referenceId=m.ownerId)`;

export function administer<T extends object>(ctx: PersonalAdmin, access: 'read' | 'preview' | 'commit',
  work: (session: Session) => T): T {
  const result = withRemotePersonalGrant(ctx.accessDir, ctx.credential, ctx.origin, grant => {
    if (access !== 'read' && !grant.canWrite) throw new Error('Personal write access required.');
    if (!isAbsolute(ctx.dataDir)) throw new Error('Expected a dedicated absolute data directory.');
    const file = join(ctx.dataDir, 'memorix.db');
    if (!lstatSync(file).isFile()) throw new Error('Missing dedicated personal store.');
    const { DatabaseSync } = load('node:sqlite') as typeof import('node:sqlite');
    const write = access === 'commit';
    const db = new DatabaseSync(file, { readOnly: !write });
    try {
      db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=2000');
      if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete') throw new Error('Expected rollback journal mode.');
      db.exec(write ? 'PRAGMA synchronous=FULL; BEGIN IMMEDIATE' : 'PRAGMA query_only=ON; BEGIN');
      const value = work({ db, grant });
      db.exec('COMMIT');
      return value;
    } finally {
      try { if (db.isTransaction) db.exec('ROLLBACK'); } finally { db.close(); }
    }
  });
  if (!result) throw new Error('Personal access denied.');
  return result;
}

export const personalIds = z.array(z.uuid()).min(1).max(1000).refine(ids => new Set(ids).size === ids.length);
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
type Row = Record<string, import('node:sqlite').SQLOutputValue>;
export interface Target { row: Row; events: Row[] }
interface Batch {
  action: string;
  ids: string[];
  except: string[];
  inspect(session: Session, targets: Target[]): unknown;
  change(session: Session, targets: Target[]): void;
  verify(session: Session, ids: string[]): unknown;
}

/** Bind approval to the exact input, owner, project and snapshot. A receipt
 * acknowledges a prior commit, never authorizes fresh writes. */
export function personalBatch(ctx: PersonalAdmin, batch: Batch, approval?: string) {
  const write = approval !== undefined;
  if (write) z.string().regex(/^[a-f0-9]{64}$/).parse(approval);
  return administer(ctx, write ? 'commit' : 'preview', session => {
    const { db, grant } = session;
    const { ownerId, projectId, accountId } = grant;
    const except = new Set(batch.except);
    const selected = new Set(batch.ids);
    if (batch.except.some(id => !selected.has(id)) || except.size === selected.size) {
      throw new Error('Exceptions must leave an explicit nonempty selection.');
    }
    const ids = batch.ids.filter(id => !except.has(id)).sort();
    const intent = hash([accountId, ownerId, projectId, batch.action, ids, [...except].sort()]);
    if (write) {
      db.exec(`CREATE TABLE IF NOT EXISTS remote_personal_admin_receipts (
        digest TEXT PRIMARY KEY, intent TEXT NOT NULL, changed INTEGER NOT NULL, committed_at TEXT NOT NULL,
        outcome TEXT NOT NULL
      ) STRICT`);
      db.exec('CREATE INDEX IF NOT EXISTS remote_personal_admin_intent ON remote_personal_admin_receipts(intent)');
    }
    // After a lost response, the identical selection can recover its outcome
    // without a client-side journal. A preview never authorizes a new write.
    if (write || db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='remote_personal_admin_receipts'").get()) {
      const prior = write
        ? db.prepare('SELECT * FROM remote_personal_admin_receipts WHERE digest=?').get(approval!)
        : db.prepare('SELECT * FROM remote_personal_admin_receipts WHERE intent=? ORDER BY rowid DESC LIMIT 1').get(intent);
      if (prior) {
        if (prior.intent !== intent || prior.changed !== ids.length) throw new Error('Different batch.');
        if (hash(batch.verify(session, ids)) !== prior.outcome) throw new Error('Personal outcome changed.');
        return { ids, digest: String(prior.digest), changed: 0, replayed: true, items: [] };
      }
    }
    const find = db.prepare('SELECT m.* ' + visiblePersonal + ' AND m.id=?');
    const evidence = db.prepare('SELECT * FROM long_term_memory_evidence WHERE memoryId=?');
    const history = db.prepare('SELECT * FROM long_term_memory_events WHERE memoryId=? ORDER BY createdAt, rowid');
    const targets = ids.map(id => {
      const row = find.get(ownerId, projectId, id);
      if (!row) throw new Error('Missing or unauthorized personal record.');
      return { row, evidence: evidence.get(id), events: history.all(id) };
    });
    const dependencies = batch.inspect(session, targets);
    const digest = hash([intent, targets, dependencies]);
    if (!write) {
      const items = targets.map(({ row }) => ({
        id: String(row.id), title: String(row.title), state: String(row.state),
        portability: String(row.portability), updatedAt: String(row.updatedAt),
      }));
      return { ids, digest, changed: 0, replayed: false, items };
    }
    if (digest !== approval) throw new Error('Stale personal review.');
    batch.change(session, targets);
    const outcome = hash(batch.verify(session, ids));
    const saved = db.prepare('INSERT INTO remote_personal_admin_receipts VALUES (?,?,?,?,?)')
      .run(digest, intent, ids.length, new Date().toISOString(), outcome);
    if (saved.changes !== 1) throw new Error('Could not persist personal outcome.');
    return { ids, digest, changed: ids.length, replayed: false, items: [] };
  });
}
