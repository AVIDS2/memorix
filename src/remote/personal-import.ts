/** Offline operator helper. No listener, path discovery or automatic migration. */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { LongTermMemoryStore } from '../memory/long-term-store.js';
import { containsCredential } from '../memory/secret-filter.js';
import {
  claimDigest, claimKey, planPersonalClaims, type ClaimReceipt, type ClaimRecord, type ClaimReview, type ClaimSubject,
} from './personal-claims.js';
import { personalRequest } from './personal-contract.js';

function preparePersonalLedger(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS remote_personal_records (
      memory_id TEXT PRIMARY KEY REFERENCES long_term_memories(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS remote_personal_owner ON remote_personal_records(owner_id, memory_id);
    CREATE TABLE IF NOT EXISTS remote_personal_operations (
      owner_id TEXT NOT NULL, scope_key TEXT NOT NULL, request_hash TEXT NOT NULL,
      device_id TEXT NOT NULL, project_id TEXT NOT NULL, result_json TEXT NOT NULL,
      PRIMARY KEY (owner_id, scope_key, request_hash)
    ) STRICT;
  `);
}

export interface ClaimInput {
  target: DatabaseSync;
  registry: DatabaseSync;
  records: ClaimRecord[];
  review: ClaimReview;
}
export interface ClaimApproval {
  accountId: string;
  personId: string;
  batchId: string;
  previewDigest: string;
}

function requireTransaction(db: DatabaseSync) {
  if (!db.isTransaction) throw new Error('Hold an explicit snapshot transaction.');
}

function readRecord(store: LongTermMemoryStore, source: string, id: string): ClaimRecord {
  const memory = store.get(id);
  if (!memory) throw new Error('Missing personal record.');
  return { source, memory, evidence: store.listEvidence(id), events: store.listEvents(id) };
}

/** A source label identifies one library across all its snapshots and paths. */
export function readClaimSnapshot(db: DatabaseSync, source: string, ownerId?: string): ClaimRecord[] {
  requireTransaction(db);
  if (!source.trim()) throw new Error('A stable source is required.');
  return LongTermMemoryStore.withTransaction(db, store => {
    const query = 'SELECT id, factsJson, tagsJson FROM long_term_memories';
    const rows = ownerId === undefined ? db.prepare(query + ' ORDER BY id').all() :
      db.prepare(query + ' WHERE ownerId=? ORDER BY id').all(ownerId);
    return rows.map(row => {
      const entry = readRecord(store, source, String(row.id));
      for (const [column, values] of [['factsJson', entry.memory.facts], ['tagsJson', entry.memory.tags]] as const) {
        if (claimDigest(JSON.parse(String(row[column]))) !== claimDigest(values)) throw new Error('Lossy legacy metadata.');
      }
      return entry;
    });
  });
}

function resolveSubjects(registry: DatabaseSync): ClaimSubject[] {
  requireTransaction(registry);
  const subjects = new Map<string, ClaimSubject>();
  // A confirmed source is still bounded by the destination's current grants.
  const rows = registry.prepare(`SELECT DISTINCT o.account_id, o.person_id, o.owner_id, p.project_id
    FROM personal_owners o JOIN personal_grants a ON a.account_id=o.account_id AND a.person_id=o.person_id
    JOIN devices d ON d.account_id=a.account_id AND d.device_id=a.device_id
    JOIN grants g ON g.account_id=d.account_id AND g.device_id=d.device_id
    JOIN projects_db.projects p ON p.account_id=g.account_id AND p.origin=g.origin AND p.project_id=g.project_id
    WHERE a.access='write' AND g.access IN ('read','write') ORDER BY o.owner_id, p.project_id`).all();
  for (const row of rows) {
    if (typeof row.owner_id !== 'string' || !/^remote-[a-f0-9-]{36}$/.test(row.owner_id)) {
      throw new Error('Invalid personal registry.');
    }
    const ownerId = row.owner_id;
    const item = subjects.get(ownerId) ?? {
      ownerId, accountId: String(row.account_id), personId: String(row.person_id), projects: [] as string[],
    };
    item.projects.push(String(row.project_id));
    subjects.set(ownerId, item);
  }
  return [...subjects.values()];
}

export function readImportReceipts(db: DatabaseSync): ClaimReceipt[] {
  requireTransaction(db);
  const count = db.prepare(`SELECT COUNT(*) n FROM sqlite_master WHERE type='table'
    AND name IN ('remote_personal_batches','remote_personal_sources','remote_personal_source_bindings')`).get()!.n;
  if (count === 0) return [];
  if (count !== 3) throw new Error('Partial personal import ledger.');
  const rows = db.prepare(`SELECT s.*, b.state, m.id, r.owner_id AS enrolled, a.binding, a.lineage
    FROM remote_personal_sources s LEFT JOIN remote_personal_batches b ON s.batch_id=b.batch_id AND s.owner_id=b.owner_id
    LEFT JOIN remote_personal_source_bindings a ON a.source_key=s.source_key
    LEFT JOIN long_term_memories m ON m.id=s.target_id AND m.ownerId=s.owner_id
    LEFT JOIN remote_personal_records r ON r.memory_id=m.id`).all();
  const links = new Map<string, Array<{
    key: string; version: string; source: string; targetId: string; target: string; binding: string; lineage: string;
  }>>();
  for (const row of rows) {
    const id = String(row.batch_id);
    const items = links.get(id) ?? [];
    items.push({ key: String(row.source_key), version: String(row.version), source: String(row.source_hash),
      targetId: String(row.target_id), target: String(row.target_hash), binding: String(row.binding), lineage: String(row.lineage) });
    links.set(id, items);
  }
  for (const batch of db.prepare('SELECT * FROM remote_personal_batches').all()) {
    const entries = links.get(String(batch.batch_id));
    const linksInOrder = entries?.sort((a, b) => a.key.localeCompare(b.key));
    if (!entries || entries.length !== batch.sources ||
        claimDigest([batch.owner_id, batch.intent, batch.preview, batch.created, linksInOrder]) !== batch.digest) {
      throw new Error('Incomplete personal import receipt.');
    }
  }
  return rows.map(row => {
    if (row.state !== 'committed' || !row.id || row.enrolled !== row.owner_id) throw new Error('Incomplete personal enrollment.');
    return { key: String(row.source_key), version: String(row.version), digest: String(row.source_hash),
      targetId: String(row.id), ownerId: String(row.owner_id) };
  });
}

function enrolled(db: DatabaseSync) {
  const tables = db.prepare(`SELECT COUNT(*) n FROM sqlite_master WHERE type='table'
    AND name IN ('remote_personal_records','remote_personal_operations')`).get()?.n;
  if (tables === 0) return [];
  if (tables !== 2) throw new Error('Partial personal storage.');
  db.prepare('SELECT owner_id, scope_key, request_hash, device_id, project_id, result_json FROM remote_personal_operations LIMIT 0');
  const ids = db.prepare('SELECT memory_id, owner_id FROM remote_personal_records').all();
  return LongTermMemoryStore.withTransaction(db, store => ids.map(row => {
    const memory = store.get(String(row.memory_id));
    if (!memory || memory.ownerId !== row.owner_id || memory.scope !== 'user') throw new Error('Missing enrolled memory.');
    return memory;
  }));
}

export function previewImport({ target, registry, records, review }: ClaimInput, ledger = readImportReceipts(target)) {
  const plan = planPersonalClaims(records, review, resolveSubjects(registry), ledger, enrolled(target));
  // A later batch cannot silently move the same library and legacy owner to a different person.
  if (ledger.length) {
    const rows = target.prepare(`SELECT a.binding, a.lineage, s.owner_id FROM remote_personal_source_bindings a
      JOIN remote_personal_sources s ON s.source_key=a.source_key`).all();
    const bindings = new Map<string, string>();
    for (const row of rows) {
      for (const key of [String(row.binding), String(row.lineage)]) {
        if (bindings.has(key) && bindings.get(key) !== row.owner_id) throw new Error('Inconsistent legacy binding.');
        bindings.set(key, String(row.owner_id));
      }
    }
    // Renaming a snapshot must not free a previously claimed owner + record ID.
    const held = new Map(records.map(r => [claimKey(r.source, r.memory.id), [
      bindings.get(claimDigest([r.source, r.memory.ownerId])),
      bindings.get(claimDigest(['record', r.memory.ownerId, r.memory.id])),
    ]]));
    for (const row of plan.rows) {
      if (row.ownerId && held.get(row.key)!.some(owner => owner && owner !== row.ownerId) && row.decision !== 'conflict') {
        plan.counts[row.decision]--;
        row.decision = 'conflict';
        plan.counts.conflict++;
      }
    }
    plan.digest = claimDigest(plan.rows);
  }
  return plan;
}

function createTables(db: DatabaseSync) {
  const installed = db.prepare(`SELECT COUNT(*) n FROM sqlite_master WHERE type='table'
    AND name IN ('remote_personal_records','remote_personal_operations')`).get()!.n;
  if (installed !== 0 && installed !== 2) throw new Error('Partial personal storage.');
  preparePersonalLedger(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS remote_personal_batches (
      batch_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, intent TEXT NOT NULL, preview TEXT NOT NULL, state TEXT NOT NULL,
      created INTEGER NOT NULL, sources INTEGER NOT NULL, digest TEXT NOT NULL, checkpoint TEXT, checkpoint_hash TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS remote_personal_sources (
      source_key TEXT PRIMARY KEY, version TEXT NOT NULL, source_hash TEXT NOT NULL, owner_id TEXT NOT NULL,
      target_id TEXT NOT NULL, target_hash TEXT NOT NULL, batch_id TEXT NOT NULL REFERENCES remote_personal_batches(batch_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS remote_personal_source_bindings (
      source_key TEXT PRIMARY KEY REFERENCES remote_personal_sources(source_key), binding TEXT NOT NULL, lineage TEXT NOT NULL
    ) STRICT;
  `);
}

export function insertClaimRecord(store: LongTermMemoryStore, record: ClaimRecord, ownerId: string, id: string, supersededBy?: string) {
  const m = record.memory;
  const { scope, kind, portability, title, content, facts, tags, applicability } = m;
  const request = personalRequest.safeParse({ action: 'add', scope, kind, portability, title,
    content, facts, tags, applicability });
  const fields = [title, content, applicability, ...facts, ...tags, ...record.events.map(e => e.detail),
    ...record.evidence.flatMap(e => [e.locator, e.capturedHash])];
  if (!request.success || fields.some(v => v && containsCredential(v))) throw new Error('Unsupported personal content.');
  store.insert({ ...m, ownerId, id, supersededBy });
  const [e] = record.evidence;
  store.insertEvidence({ memoryId: id, referenceId: ownerId, kind: e.kind, relation: e.relation,
    createdAt: e.createdAt, locator: e.locator, capturedHash: e.capturedHash });
  for (const event of record.events) store.recordEvent({
    memoryId: id, kind: event.kind, fromState: event.fromState, toState: event.toState,
    detail: event.detail, createdAt: event.createdAt,
  });
}

/** The caller freezes both stores, checks the returned receipt, and commits.
 * A savepoint also protects a caller that catches a failure inside a larger transaction. */
export function commitImport(input: ClaimInput, approval: ClaimApproval) {
  const { target: db, registry, records } = input;
  const { batchId, accountId, personId } = approval;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(batchId)) throw new Error('Invalid import batch.');
  const subjects = resolveSubjects(registry);
  const subject = subjects.find(o => o.accountId === accountId && o.personId === personId);
  if (!subject) throw new Error('No current personal write grant.');
  const { ownerId } = subject;
  const ledger = readImportReceipts(db);
  const plan = previewImport(input, ledger);
  const selected = plan.rows.filter(row => row.decision !== 'excluded');
  if (!selected.length || selected.some(r => r.decision === 'unclaimed' || r.decision === 'conflict' || r.ownerId !== ownerId)) {
    throw new Error('Isolate unclaimed, conflicting or unrelated sources before proceeding.');
  }
  const sources = new Map(records.map(r => [claimKey(r.source, r.memory.id), r]));
  const intent = claimDigest([batchId, accountId, personId, ownerId, plan.rows.map(row => [row.digest, row.decision === 'excluded'])]);
  const saved = ledger.length ? db.prepare('SELECT * FROM remote_personal_batches WHERE batch_id=?').get(batchId) : undefined;
  if (saved) {
    if (saved.owner_id !== ownerId || saved.intent !== intent || saved.state !== 'committed' ||
        (approval.previewDigest !== saved.preview && approval.previewDigest !== plan.digest) ||
        selected.some(r => r.decision !== 'replay')) throw new Error('Import batch conflict.');
    return { batchId, replayed: true, created: Number(saved.created), sources: Number(saved.sources), digest: String(saved.digest) };
  }
  if (plan.digest !== approval.previewDigest) throw new Error('Stale personal import preview.');
  const fresh = selected.filter(r => r.decision !== 'replay');
  if (!fresh.length) throw new Error('No new sources. Reuse the original batch ID.');
  const targets = new Map(ledger.map(r => [r.key, r.targetId]));
  for (const row of fresh) if (row.decision === 'new') targets.set(row.key, randomUUID());
  const resolve = (key: string): string => {
    const value = targets.get(key);
    if (!value) throw new Error('Incomplete source mapping.');
    return value;
  };
  for (const row of fresh) if (row.primary) targets.set(row.key, resolve(row.primary));

  db.exec('SAVEPOINT personal_import');
  try {
    createTables(db);
    const receipt = LongTermMemoryStore.withTransaction(db, store => {
      const enroll = db.prepare('INSERT INTO remote_personal_records (memory_id,owner_id) VALUES (?,?)');
      for (const row of fresh) {
        if (row.decision !== 'new') continue;
        const record = sources.get(row.key)!;
        const replacement = record.memory.supersededBy;
        const id = resolve(row.key);
        insertClaimRecord(store, record, ownerId, id, replacement ? resolve(claimKey(record.source, replacement)) : undefined);
        enroll.run(id, ownerId);
      }
      const links = fresh.map(row => {
        const targetId = resolve(row.key);
        const record = readRecord(store, 'target', targetId);
        if (record.memory.ownerId !== ownerId) throw new Error('Unexpected target owner.');
        const input = sources.get(row.key)!;
        return { key: row.key, version: row.version, source: row.digest, targetId, target: claimDigest(record),
          binding: claimDigest([input.source, input.memory.ownerId]),
          lineage: claimDigest(['record', input.memory.ownerId, input.memory.id]) };
      });
      const digest = claimDigest([ownerId, intent, approval.previewDigest, plan.counts.new, links]);
      db.prepare(`INSERT INTO remote_personal_batches (batch_id,owner_id,intent,preview,state,created,sources,digest)
        VALUES (?,?,?,?,'committed',?,?,?)`).run(batchId, ownerId, intent, approval.previewDigest, plan.counts.new, links.length, digest);
      const link = db.prepare(`INSERT INTO remote_personal_sources
        (source_key,version,source_hash,owner_id,target_id,target_hash,batch_id) VALUES (?,?,?,?,?,?,?)`);
      const bind = db.prepare('INSERT INTO remote_personal_source_bindings (source_key,binding,lineage) VALUES (?,?,?)');
      for (const item of links) {
        link.run(item.key, item.version, item.source, ownerId, item.targetId, item.target, batchId);
        bind.run(item.key, item.binding, item.lineage);
      }
      return { batchId, replayed: false, created: plan.counts.new, sources: links.length, digest };
    });
    db.exec('RELEASE personal_import');
    return receipt;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK TO personal_import; RELEASE personal_import');
    throw error;
  }
}
