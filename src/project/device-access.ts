import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

const requireFromHere = createRequire(import.meta.url);
type Device = { accountId: string; deviceId: string };
type Access = 'read' | 'write';
type Grant = { origin: string; access: Access };
/** Trusted host lookup. Return the registered historical project ID, or null. */
export type RemoteProjectLookup = (accountId: string, origin: string) => string | null;
export type RemoteDeviceGrant = Device & Grant & { projectId: string };

function registry(directory: string): string {
  if (!isAbsolute(directory)) throw new Error('Expected an absolute device directory');
  return join(directory, 'remote-devices.sqlite');
}

function checkDevice(device: Device): void {
  for (const id of [device.accountId, device.deviceId]) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id)) {
      throw new Error('Invalid account or device identifier');
    }
  }
}

function digest(credential: string): string {
  return createHash('sha256').update(credential).digest('hex');
}

function administer<T>(directory: string, run: (db: DatabaseSync) => T): T {
  const file = registry(directory);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const { DatabaseSync } = requireFromHere('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=3000;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS devices (
        account_id TEXT NOT NULL, device_id TEXT NOT NULL, digest TEXT NOT NULL UNIQUE,
        PRIMARY KEY (account_id, device_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS grants (
        account_id TEXT NOT NULL, device_id TEXT NOT NULL, origin TEXT NOT NULL,
        project_id TEXT NOT NULL, access TEXT NOT NULL CHECK (access IN ('read', 'write')),
        PRIMARY KEY (account_id, device_id, origin),
        FOREIGN KEY (account_id, device_id) REFERENCES devices(account_id, device_id) ON DELETE CASCADE
      ) STRICT;
    `);
    const result = run(db);
    db.exec('COMMIT');
    return result;
  } finally {
    // Closing an uncommitted connection rolls back failed rotations.
    db.close();
  }
}

/**
 * Trusted administrator only. Return a new secret once, replacing this device's
 * previous secret and grants. Never use an agent or session ID as the account.
 */
export function issueRemoteDevice(
  directory: string, device: Device & { grants: readonly Grant[] }, lookup: RemoteProjectLookup,
): string {
  checkDevice(device);
  if (!Array.isArray(device.grants) || !device.grants.length) throw new Error('Expected project grants');
  const { accountId, deviceId } = device;
  const rows = device.grants.map(({ origin, access }) => {
    if (!origin || typeof origin !== 'string' || (access !== 'read' && access !== 'write')) {
      throw new Error('Invalid device grant');
    }
    const id = lookup(accountId, origin);
    if (typeof id !== 'string' || !id) throw new Error('Unregistered project for account');
    return { origin, access, id };
  });
  return administer(directory, db => {
    const secret = randomBytes(32).toString('base64url');
    db.prepare('DELETE FROM devices WHERE account_id=? AND device_id=?').run(accountId, deviceId);
    db.prepare('INSERT INTO devices VALUES (?, ?, ?)').run(accountId, deviceId, digest(secret));
    const grant = db.prepare('INSERT INTO grants VALUES (?, ?, ?, ?, ?)');
    for (const row of rows) grant.run(accountId, deviceId, row.origin, row.id, row.access);
    return secret;
  });
}

/** Check at each operation boundary. The result is not a reusable session grant. */
export function authorizeRemoteDevice(
  directory: string, credential: string, origin: string, access: Access, lookup: RemoteProjectLookup,
): RemoteDeviceGrant | null {
  if (typeof credential !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(credential) ||
      !origin || typeof origin !== 'string' || (access !== 'read' && access !== 'write')) return null;
  try {
    const file = registry(directory);
    if (!existsSync(file)) return null;
    const { DatabaseSync } = requireFromHere('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const query = db.prepare(`
        SELECT d.account_id, d.device_id, g.project_id FROM devices d
        JOIN grants g ON d.account_id=g.account_id AND d.device_id=g.device_id
        WHERE d.digest=? AND g.origin=? AND (g.access='write' OR g.access=?)
      `);
      const key = digest(credential);
      const row = query.get(key, origin, access);
      if (!row || typeof row.account_id !== 'string' || typeof row.device_id !== 'string' ||
          typeof row.project_id !== 'string' || lookup(row.account_id, origin) !== row.project_id) return null;
      // The trusted lookup may have yielded control to an administrator.
      if (!query.get(key, origin, access)) return null;
      return { accountId: row.account_id, deviceId: row.device_id, projectId: row.project_id, origin, access };
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/** Revoke exactly one device. Account memories and other devices are untouched. */
export function revokeRemoteDevice(directory: string, device: Device): boolean {
  checkDevice(device);
  if (!existsSync(registry(directory))) return false;
  return administer(directory, db => db.prepare('DELETE FROM devices WHERE account_id=? AND device_id=?')
    .run(device.accountId, device.deviceId).changes === 1);
}
