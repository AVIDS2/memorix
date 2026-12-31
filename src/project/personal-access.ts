import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

const requireFromHere = createRequire(import.meta.url);
type Device = { accountId: string; deviceId: string };
export type RemotePersonalGrant = Device & { projectId: string; ownerId: string; canWrite: boolean };

function paths(directory: string) {
  if (typeof directory !== 'string' || !isAbsolute(directory)) throw new Error('Expected an absolute directory');
  return { devices: join(directory, 'remote-devices.sqlite'), projects: join(directory, 'remote-projects.sqlite') };
}

function identifier(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value)) throw new Error('Invalid identifier');
}

function open(file: string, readOnly = false): DatabaseSync {
  const { DatabaseSync } = requireFromHere('node:sqlite') as typeof import('node:sqlite');
  return new DatabaseSync(file, { readOnly });
}

/** Administrative action: the caller must independently verify the person. */
export function grantRemotePersonalAccess(directory: string, input: Device & { personId: string; access: 'read' | 'write' }): void {
  const file = paths(directory).devices;
  identifier(input.accountId); identifier(input.deviceId); identifier(input.personId);
  if (Object.keys(input).some(key => !['accountId', 'deviceId', 'personId', 'access'].includes(key)) ||
      (input.access !== 'read' && input.access !== 'write')) throw new Error('Invalid personal grant');
  if (!existsSync(file)) throw new Error('Missing device registry');
  const db = open(file);
  try {
    db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000; BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS personal_owners (
        account_id TEXT NOT NULL, person_id TEXT NOT NULL, owner_id TEXT NOT NULL UNIQUE,
        PRIMARY KEY(account_id, person_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS personal_grants (
        account_id TEXT NOT NULL, device_id TEXT NOT NULL, person_id TEXT NOT NULL,
        access TEXT NOT NULL CHECK(access IN ('read','write','revoked')),
        PRIMARY KEY(account_id, device_id),
        FOREIGN KEY(account_id, device_id) REFERENCES devices(account_id, device_id) ON DELETE CASCADE,
        FOREIGN KEY(account_id, person_id) REFERENCES personal_owners(account_id, person_id)
      ) STRICT;`);
    if (!db.prepare('SELECT 1 FROM devices WHERE account_id=? AND device_id=?').get(input.accountId, input.deviceId)) {
      throw new Error('Unknown device');
    }
    const previous = db.prepare('SELECT person_id FROM personal_grants WHERE account_id=? AND device_id=?')
      .get(input.accountId, input.deviceId);
    if (previous && previous.person_id !== input.personId) throw new Error('Rotate device credential before rebinding');
    db.prepare('INSERT INTO personal_owners VALUES (?, ?, ?) ON CONFLICT(account_id, person_id) DO NOTHING')
      .run(input.accountId, input.personId, `remote-${randomUUID()}`);
    db.prepare(`INSERT INTO personal_grants VALUES (?, ?, ?, ?)
      ON CONFLICT(account_id, device_id) DO UPDATE SET access=excluded.access`)
      .run(input.accountId, input.deviceId, input.personId, input.access);
    db.exec('COMMIT');
  } finally { db.close(); }
}

/** Revoke one device grant while retaining the stable owner mapping. */
export function revokeRemotePersonalAccess(directory: string, device: Device): boolean {
  const file = paths(directory).devices;
  identifier(device.accountId); identifier(device.deviceId);
  if (!existsSync(file)) return false;
  const db = open(file);
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000; BEGIN IMMEDIATE');
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='personal_grants'").get();
    const removed = !!exists && db.prepare("UPDATE personal_grants SET access='revoked' WHERE account_id=? AND device_id=? AND access<>'revoked'")
      .run(device.accountId, device.deviceId).changes === 1;
    db.exec('COMMIT');
    return removed;
  } finally { db.close(); }
}

/** Hold both rollback-journal read locks until the synchronous callback ends. */
export function withRemotePersonalGrant<T>(directory: string, credential: string, origin: string, apply: (grant: RemotePersonalGrant) => T): T | null {
  let db: DatabaseSync | undefined;
  let grant: RemotePersonalGrant;
  try {
    const files = paths(directory);
    if (!existsSync(files.devices) || !existsSync(files.projects) || typeof credential !== 'string' ||
        !/^[a-zA-Z0-9_-]{43}$/.test(credential) || typeof origin !== 'string' || !origin) return null;
    db = open(files.devices, true);
    db.exec('PRAGMA busy_timeout=3000');
    db.prepare('ATTACH DATABASE ? AS projects_db').run(files.projects);
    db.exec('PRAGMA query_only=ON');
    const mainJournal = db.prepare('PRAGMA main.journal_mode').get()?.journal_mode;
    const projectJournal = db.prepare('PRAGMA projects_db.journal_mode').get()?.journal_mode;
    if (mainJournal !== 'delete' || projectJournal !== 'delete') { db.close(); return null; }
    db.exec('BEGIN');
    const rows = db.prepare(`SELECT d.account_id, d.device_id, g.project_id, o.owner_id, a.access
      FROM devices d JOIN grants g ON g.account_id=d.account_id AND g.device_id=d.device_id
      JOIN personal_grants a ON a.account_id=d.account_id AND a.device_id=d.device_id
      JOIN personal_owners o ON o.account_id=a.account_id AND o.person_id=a.person_id
      JOIN projects_db.projects p ON p.account_id=d.account_id AND p.origin=g.origin AND p.project_id=g.project_id
      WHERE d.digest=? AND g.origin=? AND g.access IN ('read','write') AND a.access IN ('read','write')`)
      .all(createHash('sha256').update(credential).digest('hex'), origin);
    const row = rows[0];
    if (rows.length !== 1 || typeof row.account_id !== 'string' || typeof row.device_id !== 'string' ||
        typeof row.project_id !== 'string' || typeof row.owner_id !== 'string' ||
        !/^remote-[a-f0-9-]{36}$/.test(row.owner_id) || (row.access !== 'read' && row.access !== 'write')) {
      db.close(); return null;
    }
    grant = { accountId: row.account_id, deviceId: row.device_id, projectId: row.project_id,
      ownerId: row.owner_id, canWrite: row.access === 'write' };
  } catch {
    db?.close();
    return null;
  }
  try {
    const result = apply(grant);
    if (result && typeof (result as { then?: unknown }).then === 'function') throw new Error('Personal grant callback must be synchronous');
    return result;
  } finally { db.close(); }
}
