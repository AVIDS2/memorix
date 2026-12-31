import { createHash } from 'node:crypto';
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
    db.prepare("UPDATE meta SET value=? WHERE key='next_id'").run(String(id + 1));
  }
  return [{ changed: true, observation: {
    ...prior, ...fields, id, projectId, revisionCount: revision + 1,
    createdAt: prior?.createdAt ?? now, updatedAt: now, validFrom: prior?.validFrom ?? prior?.createdAt ?? now,
    tokens: countTextTokens([title, narrative, ...facts, ...filesModified, ...concepts].join(' ')),
    status: 'active', visibility: 'project', source: 'manual', sourceDetail: 'explicit',
  } }];
}

/** Called only inside a live write grant. A replay never revisits the topic's current state. */
export function applyProjectWrite(db: DatabaseSync, grant: Grant, input: unknown) {
  const request = projectMutation.parse(input);
  const { projectId, accountId } = grant;
  const { operationId, action } = request;
  const digest = createHash('sha256').update(JSON.stringify(request)).digest('hex');
  const key = [accountId, projectId, operationId] as const;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS remote_operations (
      account_id TEXT NOT NULL, project_id TEXT NOT NULL, operation_id TEXT NOT NULL,
      request_hash TEXT NOT NULL, result_json TEXT NOT NULL,
      PRIMARY KEY (account_id, project_id, operation_id)
    ) STRICT`);
    const previous = db.prepare(`SELECT request_hash, result_json FROM remote_operations
      WHERE account_id=? AND project_id=? AND operation_id=?`).get(...key);
    if (previous) {
      if (previous.request_hash !== digest) throw new WriteConflict('Operation conflict');
      const receipt = writeReceipt.parse(JSON.parse(String(previous.result_json)));
      if (receipt.operationId !== operationId || receipt.action !== action) throw new Error('Invalid receipt');
      db.exec('COMMIT');
      return { replayed: true, receipt };
    }

    const committedAt = new Date().toISOString();
    const updates = plan(db, projectId, request, committedAt);
    const generation = counter(db, 'storage_generation') + 1;
    const changes = updates.map(({ observation, changed }) => {
      const { id, revisionCount, status } = observation;
      if (changed) {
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
    db.exec('COMMIT');
    return { replayed: false, receipt };
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
