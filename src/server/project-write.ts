import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { countTextTokens } from '../compact/token-budget.js';
import { containsCredential } from '../memory/secret-filter.js';
import { validateTopicKey } from '../memory/topic-detail.js';
import { canManageObservation } from '../memory/visibility.js';
import { projectMutation, writeReceipt, type ProjectMutation } from '../remote/write-contract.js';
import { enqueueMaintenanceInTransaction, rowToObs, writeObservationInTransaction } from '../store/sqlite-store.js';
import type { Observation } from '../types.js';

type Grant = { accountId: string; projectId: string };
type Update = { observation: Observation; changed: boolean };
export class WriteConflict extends Error {}

function counter(db: DatabaseSync, key: string) {
  const value = db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value;
  if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value) + 1)) {
    throw new Error('Invalid store counter');
  }
  return Number(value);
}

function editable(row: Record<string, unknown> | undefined, projectId: string, now: string, terminal = false) {
  if (!row || row.projectId !== projectId || row.supersededBy != null ||
      (row.visibility != null && row.visibility !== 'project') ||
      (row.admissionState != null && row.admissionState !== 'qualified') || row.valueCategory === 'ephemeral' ||
      (row.sharedWithAgentIds != null && !/^\s*\[\s*\]\s*$/.test(String(row.sharedWithAgentIds))) ||
      row.entityName === 'companion' || String(row.topicKey).startsWith('companion/v1/') ||
      (row.validFrom != null && !(Date.parse(String(row.validFrom)) <= Date.parse(now))) ||
      (!terminal && (row.status !== 'active' ||
        (row.validUntil != null && !(Date.parse(String(row.validUntil)) > Date.parse(now)))))) {
    throw new WriteConflict('Observation unavailable');
  }
  const obs = rowToObs(row);
  if (!canManageObservation(obs, { projectId })) throw new WriteConflict('Observation unavailable');
  return obs;
}

function plan(db: DatabaseSync, projectId: string, input: ProjectMutation, now: string): Update[] {
  const checkRevision = (revision: number) => {
    if (input.expectedRevision !== undefined && input.expectedRevision !== revision) {
      throw new WriteConflict('Revision conflict');
    }
  };
  if (input.action !== 'store') {
    const status = input.action === 'resolve' ? 'resolved' : 'archived';
    const get = db.prepare('SELECT * FROM observations WHERE projectId=? AND id=?');
    return input.ids.map(id => {
      const row = get.get(projectId, id);
      const terminal = row?.status === status || (status === 'archived' && row?.status === 'resolved');
      const current = editable(row, projectId, now, terminal);
      checkRevision(current.revisionCount ?? 1);
      if (current.status === status) return { observation: current, changed: false };
      return { changed: true, observation: {
        ...current, status, updatedAt: now, validUntil: current.validUntil ?? now,
        ...(current.progress && status === 'resolved' ? { progress: { ...current.progress, status: 'completed' as const } } : {}),
      } };
    });
  }

  const { title, narrative, topicKey, entityName, type, facts, concepts, filesModified } = input;
  validateTopicKey(topicKey);
  if (entityName === 'companion' || topicKey.startsWith('companion/v1/') ||
      [title, narrative, entityName, ...facts, ...concepts, ...filesModified].some(value => containsCredential(value))) {
    throw new WriteConflict('Unsupported project content');
  }
  const rows = db.prepare('SELECT * FROM observations WHERE projectId=? AND topicKey=? LIMIT 2').all(projectId, topicKey);
  if (rows.length > 1) throw new WriteConflict('Ambiguous topic');
  const prior = rows.length ? editable(rows[0], projectId, now) : undefined;
  const revision = prior ? prior.revisionCount ?? 1 : 0;
  checkRevision(revision);
  const fields = { title, narrative, topicKey, entityName, type, facts, concepts, filesModified };
  if (prior && Object.entries(fields).every(([key, value]) =>
    JSON.stringify(prior[key as keyof Observation]) === JSON.stringify(value))) {
    return [{ observation: prior, changed: false }];
  }
  const id = prior?.id ?? Math.max(counter(db, 'next_id'),
    Number(db.prepare('SELECT COALESCE(MAX(id),0) AS n FROM observations').get()?.n) + 1);
  if (!prior) {
    if (!Number.isSafeInteger(id + 1) || id < 1) throw new Error('Invalid next ID');
  }
  return [{ changed: true, observation: {
    ...prior, ...fields, id, projectId, revisionCount: revision + 1,
    createdAt: prior?.createdAt ?? now, updatedAt: now, validFrom: prior?.validFrom ?? prior?.createdAt ?? now,
    tokens: countTextTokens([title, narrative, ...facts, ...filesModified, ...concepts].join(' ')),
    status: 'active', visibility: 'project', source: 'manual', sourceDetail: 'explicit',
  } }];
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const intent = (request: ProjectMutation) => hash({ ...request, operationId: undefined });

function hasActivityClock(db: DatabaseSync) {
  return db.prepare("SELECT 1 FROM pragma_table_info('remote_pending') WHERE name='last_seen'").get();
}

function ensureLedger(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS remote_operations (
    account_id TEXT NOT NULL, project_id TEXT NOT NULL, operation_id TEXT NOT NULL,
    request_hash TEXT NOT NULL, result_json TEXT NOT NULL,
    PRIMARY KEY (account_id, project_id, operation_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS remote_pending (
    account_id TEXT NOT NULL, project_id TEXT NOT NULL, intent_hash TEXT NOT NULL,
    device_id TEXT NOT NULL, operation_id TEXT NOT NULL, state_hash TEXT NOT NULL, last_seen INTEGER NOT NULL,
    PRIMARY KEY (account_id, project_id, intent_hash, device_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS remote_pending_operation ON remote_pending(account_id, project_id, operation_id);
  CREATE TABLE IF NOT EXISTS remote_retired (
    account_id TEXT NOT NULL, project_id TEXT NOT NULL, key TEXT NOT NULL,
    PRIMARY KEY(account_id, project_id, key)
  ) STRICT, WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS remote_retired_guard BEFORE INSERT ON remote_operations
    WHEN EXISTS (SELECT 1 FROM remote_retired WHERE account_id=NEW.account_id
      AND project_id=NEW.project_id AND key=lower(NEW.operation_id))
    BEGIN SELECT RAISE(ABORT, 'Retired operation'); END`);
  // Give undated reservations a full grace period starting at schema upgrade.
  if (!hasActivityClock(db)) {
    db.exec('ALTER TABLE remote_pending ADD COLUMN last_seen INTEGER NOT NULL DEFAULT ' + Date.now());
  }
  db.exec('CREATE INDEX IF NOT EXISTS remote_pending_age ON remote_pending(last_seen)');
}

function transaction<T>(db: DatabaseSync, run: () => T, preview = false): T {
  db.exec(preview ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try {
    if (!preview) ensureLedger(db);
    const result = run();
    db.exec(preview ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

// UUIDs and hex intent digests have disjoint shapes. Keep only their scoped keys
// after retiring payloads, even across restarts and legacy explicit-ID retries.
export class WriteRetired extends Error {}

function rejectRetired(db: DatabaseSync, grant: Grant, key: string) {
  if (db.prepare('SELECT 1 FROM remote_retired WHERE account_id=? AND project_id=? AND key=?')
    .get(grant.accountId, grant.projectId, key)) throw new WriteRetired('Operation retired');
}

/** One operator-triggered batch. Preview only reads the current snapshot. */
export function retireProjectWrites(db: DatabaseSync, options: { before: number; apply: boolean; limit?: number }) {
  const { before, apply, limit = 100 } = options;
  if (!Number.isSafeInteger(before) || before <= 0 || before >= Date.now() ||
      !Number.isInteger(limit) || limit < 1 || limit > 500 || typeof apply !== 'boolean') {
    throw new Error('Expected a past cutoff and a batch size between 1 and 500');
  }
  return transaction(db, () => {
    // Build the historical receipt index only on explicit maintenance, never on an ordinary write.
    if (!apply && !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='remote_operations'").get()) {
      return { pending: 0, receipts: 0, applied: false, limit, before };
    }
    if (apply) db.exec(`CREATE INDEX IF NOT EXISTS remote_operations_age
      ON remote_operations(json_extract(result_json, '$.committedAt'))`);
    const pending = hasActivityClock(db) ? db.prepare(`SELECT rowid, account_id, project_id, operation_id, intent_hash
      FROM remote_pending WHERE last_seen < ? ORDER BY last_seen, rowid LIMIT ?`).all(before, limit) : [];
    // Take both snapshots before removing any participant. A shared receipt gets another pass
    // after the last device leaves, even when the receipt itself is older than the cutoff.
    const receipts = db.prepare(`SELECT rowid, account_id, project_id, operation_id FROM remote_operations o
      WHERE json_extract(result_json, '$.committedAt') < ?
      AND NOT EXISTS (SELECT 1 FROM remote_pending p WHERE p.account_id=o.account_id
        AND p.project_id=o.project_id AND p.operation_id=o.operation_id)
      ORDER BY json_extract(result_json, '$.committedAt'), rowid LIMIT ?`)
      .all(new Date(before).toISOString(), limit - pending.length);
    if (apply) {
      const fence = db.prepare('INSERT INTO remote_retired VALUES (?,?,?) ON CONFLICT DO NOTHING');
      const removeDevice = db.prepare('DELETE FROM remote_pending WHERE rowid=?');
      const removeReceipt = db.prepare('DELETE FROM remote_operations WHERE rowid=?');
      const inUse = db.prepare(`SELECT 1 FROM remote_pending WHERE account_id=? AND project_id=? AND operation_id=?
        UNION ALL SELECT 1 FROM remote_operations WHERE account_id=? AND project_id=? AND operation_id=? LIMIT 1`);
      for (const row of pending) {
        const id = [row.account_id, row.project_id, row.operation_id];
        fence.run(row.account_id, row.project_id, row.intent_hash);
        removeDevice.run(row.rowid);
        if (!inUse.get(...id, ...id)) fence.run(row.account_id, row.project_id, String(row.operation_id).toLowerCase());
      }
      for (const row of receipts) {
        fence.run(row.account_id, row.project_id, String(row.operation_id).toLowerCase());
        removeReceipt.run(row.rowid);
      }
    }
    return { pending: pending.length, receipts: receipts.length, applied: apply, limit, before };
  }, !apply);
}

// Fence the affected targets, never an unrelated project's storage generation.
function state(db: DatabaseSync, project: string, request: ProjectMutation) {
  const select = 'SELECT id, revisionCount, status, writeGeneration, updatedAt, supersededBy, visibility FROM observations WHERE projectId=?';
  if (request.action === 'store') {
    return hash(db.prepare(select + ' AND topicKey=? ORDER BY id LIMIT 2').all(project, request.topicKey));
  }
  const get = db.prepare(select + ' AND id=?');
  return hash(request.ids.map(id => get.get(project, id)));
}

export function prepareProjectWrite(db: DatabaseSync, grant: Grant, deviceId: string, input: unknown) {
  const request = projectMutation.parse(input);
  const { accountId, projectId } = grant;
  return transaction(db, () => {
    const key = [accountId, projectId, intent(request)] as const;
    const prior = db.prepare(`SELECT operation_id, state_hash FROM remote_pending
      WHERE account_id=? AND project_id=? AND intent_hash=? LIMIT 1`).get(...key);
    if (!prior) rejectRetired(db, grant, key[2]);
    const snapshot = state(db, projectId, request);
    if (prior && prior.state_hash !== snapshot) throw new WriteConflict('Target changed since preparation');
    // A committed retry can have a now-obsolete expectedRevision. Validate only new work here.
    if (!prior) plan(db, projectId, request, new Date().toISOString());
    const operationId = prior ? String(prior.operation_id) : randomUUID();
    db.prepare(`INSERT INTO remote_pending
      (account_id, project_id, intent_hash, device_id, operation_id, state_hash, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, project_id, intent_hash, device_id) DO UPDATE SET last_seen=excluded.last_seen`)
      .run(...key, deviceId, operationId, snapshot, Date.now());
    return { operationId };
  });
}

export function acknowledgeProjectWrite(db: DatabaseSync, grant: Grant, deviceId: string, operationId: string) {
  return transaction(db, () => {
    const key = [grant.accountId, grant.projectId, operationId] as const;
    rejectRetired(db, grant, operationId.toLowerCase());
    if (!db.prepare('SELECT 1 FROM remote_operations WHERE account_id=? AND project_id=? AND operation_id=?').get(...key)) {
      throw new WriteConflict('Uncommitted operation');
    }
    db.prepare('DELETE FROM remote_pending WHERE account_id=? AND project_id=? AND operation_id=? AND device_id=?')
      .run(...key, deviceId);
    return { acknowledged: true };
  });
}

/** Without a device this is the original explicit-ID protocol. Both paths share one receipt ledger. */
export function applyProjectWrite(db: DatabaseSync, grant: Grant, input: unknown, deviceId?: string) {
  const request = projectMutation.parse(input);
  const { projectId, accountId } = grant;
  const { operationId, action } = request;
  const digest = hash(request);
  const key = [accountId, projectId, operationId] as const;
  return transaction(db, () => {
    rejectRetired(db, grant, operationId.toLowerCase());
    const pending = db.prepare(`SELECT intent_hash, state_hash FROM remote_pending
      WHERE account_id=? AND project_id=? AND operation_id=? AND (? IS NULL OR device_id=?) LIMIT 1`)
      .get(...key, deviceId ?? null, deviceId ?? null);
    if (pending && (pending.intent_hash !== intent(request) || pending.state_hash !== state(db, projectId, request))) {
      throw new WriteConflict('Pending operation changed');
    }
    if (pending && deviceId !== undefined) {
      db.prepare(`UPDATE remote_pending SET last_seen=? WHERE account_id=? AND project_id=? AND operation_id=? AND device_id=?`)
        .run(Date.now(), ...key, deviceId);
    }
    const previous = db.prepare(`SELECT request_hash, result_json FROM remote_operations
      WHERE account_id=? AND project_id=? AND operation_id=?`).get(...key);
    if (previous) {
      if (previous.request_hash !== digest) throw new WriteConflict('Operation conflict');
      const receipt = writeReceipt.parse(JSON.parse(String(previous.result_json)));
      if (receipt.operationId !== operationId || receipt.action !== action) throw new Error('Invalid receipt');
      return { replayed: true, receipt };
    }
    if (deviceId !== undefined && !pending) throw new WriteConflict('Preparation required');
    if (deviceId === undefined) {
      if (pending) throw new WriteConflict('Use the prepared commit endpoint');
      rejectRetired(db, grant, intent(request));
    }

    const committedAt = new Date().toISOString();
    const updates = plan(db, projectId, request, committedAt);
    const generation = counter(db, 'storage_generation') + 1;
    const changes = updates.map(({ observation, changed }) => {
      const { id, revisionCount, status } = observation;
      if (changed) {
        if (action === 'store' && revisionCount === 1) {
          db.prepare("UPDATE meta SET value=? WHERE key='next_id'").run(String(id + 1));
        }
        writeObservationInTransaction(db, { ...observation, writeGeneration: generation });
        enqueueMaintenanceInTransaction(db, {
          projectId, kind: 'observation-project', dedupeKey: 'observation-project:' + id, payload: { observationId: id },
        });
      }
      return { id, changed, revisionCount: revisionCount ?? 1, status };
    });
    if (changes.some(change => change.changed)) {
      db.prepare("UPDATE meta SET value=? WHERE key='storage_generation'").run(String(generation));
    }
    const receipt = writeReceipt.parse({ operationId, action, committedAt, changes });
    db.prepare('INSERT INTO remote_operations (account_id, project_id, operation_id, request_hash, result_json) VALUES (?,?,?,?,?)')
      .run(...key, digest, JSON.stringify(receipt));
    if (pending) {
      db.prepare('UPDATE remote_pending SET state_hash=? WHERE account_id=? AND project_id=? AND operation_id=?')
        .run(state(db, projectId, request), ...key);
    }
    return { replayed: false, receipt };
  });
}
