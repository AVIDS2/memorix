import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { grantRemotePersonalAccess, revokeRemotePersonalAccess, withRemotePersonalGrant } from '../../src/project/personal-access.js';

const origin = 'https://example.test/team/repo';
const accountId = 'account-a';
const first = 'a'.repeat(43);
const second = 'b'.repeat(43);
const key = (secret: string) => createHash('sha256').update(secret).digest('hex');
let dir: string;

function devices(run: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(join(dir, 'remote-devices.sqlite'));
  try { db.exec('PRAGMA foreign_keys=ON'); run(db); } finally { db.close(); }
}

function addDevice(deviceId: string, credential: string, access = 'read') {
  devices(db => {
    db.prepare('INSERT INTO devices VALUES (?, ?, ?)').run(accountId, deviceId, key(credential));
    db.prepare('INSERT INTO grants VALUES (?, ?, ?, ?, ?)').run(accountId, deviceId, origin, 'team/repo', access);
  });
}

function resolve(credential = first, requestedOrigin = origin) {
  return withRemotePersonalGrant(dir, credential, requestedOrigin, grant => grant);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mx-personal-access-'));
  devices(db => db.exec(`
    CREATE TABLE devices (account_id TEXT NOT NULL, device_id TEXT NOT NULL, digest TEXT NOT NULL UNIQUE,
      PRIMARY KEY(account_id, device_id)) STRICT;
    CREATE TABLE grants (account_id TEXT NOT NULL, device_id TEXT NOT NULL, origin TEXT NOT NULL,
      project_id TEXT NOT NULL, access TEXT NOT NULL CHECK(access IN ('read','write')),
      PRIMARY KEY(account_id, device_id, origin),
      FOREIGN KEY(account_id, device_id) REFERENCES devices(account_id, device_id) ON DELETE CASCADE) STRICT;
  `));
  const db = new DatabaseSync(join(dir, 'remote-projects.sqlite'));
  try {
    db.exec('CREATE TABLE projects (origin TEXT PRIMARY KEY, project_id TEXT NOT NULL UNIQUE, account_id TEXT NOT NULL) STRICT');
    db.prepare('INSERT INTO projects VALUES (?, ?, ?)').run(origin, 'team/repo', accountId);
  } finally { db.close(); }
  addDevice('device-a', first);
  addDevice('device-b', second, 'write');
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('remote personal access', () => {
  it('denies by default and grants personal permission independently of project access', () => {
    expect(resolve()).toBeNull();
    grantRemotePersonalAccess(dir, { accountId, deviceId: 'device-a', personId: 'person-a', access: 'write' });
    expect(resolve()).toMatchObject({ accountId, deviceId: 'device-a', projectId: 'team/repo', canWrite: true });
    expect(resolve(second)).toBeNull();
    expect(resolve(first, 'https://example.test/team/other')).toBeNull();
    expect(resolve('invalid')).toBeNull();
  });

  it('keeps a stable owner per account and verified person across devices, and isolates people', () => {
    grantRemotePersonalAccess(dir, { accountId, deviceId: 'device-a', personId: 'person-a', access: 'read' });
    grantRemotePersonalAccess(dir, { accountId, deviceId: 'device-b', personId: 'person-a', access: 'write' });
    const a = resolve()!;
    expect(a.ownerId).toMatch(/^remote-[a-f0-9-]{36}$/);
    expect(a.canWrite).toBe(false);
    expect(resolve(second)).toMatchObject({ ownerId: a.ownerId, canWrite: true });
    expect(() => grantRemotePersonalAccess(dir, { accountId, deviceId: 'device-b', personId: 'person-b', access: 'read' })).toThrow();
    expect(revokeRemotePersonalAccess(dir, { accountId, deviceId: 'device-b' })).toBe(true);
    expect(revokeRemotePersonalAccess(dir, { accountId, deviceId: 'device-b' })).toBe(false);
    expect(resolve(second)).toBeNull();
    expect(() => grantRemotePersonalAccess(dir, { accountId, deviceId: 'device-b', personId: 'person-b', access: 'read' })).toThrow();
    devices(db => db.prepare('DELETE FROM devices WHERE account_id=? AND device_id=?').run(accountId, 'device-b'));
    addDevice('device-b', 'd'.repeat(43));
    grantRemotePersonalAccess(dir, { accountId, deviceId: 'device-b', personId: 'person-b', access: 'read' });
    expect(resolve('d'.repeat(43))!.ownerId).not.toBe(a.ownerId);
    expect(resolve()!.ownerId).toBe(a.ownerId);
  });

  it('does not inherit personal authorization when a device credential is reissued', () => {
    grantRemotePersonalAccess(dir, { accountId, deviceId: 'device-a', personId: 'person-a', access: 'write' });
    const owner = resolve()!.ownerId;
    devices(db => db.prepare('DELETE FROM devices WHERE account_id=? AND device_id=?').run(accountId, 'device-a'));
    addDevice('device-a', 'c'.repeat(43));
    expect(resolve()).toBeNull();
    expect(resolve('c'.repeat(43))).toBeNull();
    grantRemotePersonalAccess(dir, { accountId, deviceId: 'device-a', personId: 'person-a', access: 'read' });
    expect(resolve('c'.repeat(43))!.ownerId).toBe(owner);
  });

  it('rejects missing devices, forged owner input and inconsistent project bindings', () => {
    expect(() => grantRemotePersonalAccess(dir, { accountId, deviceId: 'missing', personId: 'person-a', access: 'read' })).toThrow();
    expect(() => grantRemotePersonalAccess(dir, { accountId, deviceId: 'device-a', personId: 'person-a', access: 'read', ownerId: 'forged' } as never)).toThrow();
    grantRemotePersonalAccess(dir, { accountId, deviceId: 'device-a', personId: 'person-a', access: 'read' });
    devices(db => db.prepare('UPDATE grants SET project_id=? WHERE device_id=?').run('other/repo', 'device-a'));
    expect(resolve()).toBeNull();
  });

  it('fails closed if either registry or its required tables are absent', () => {
    grantRemotePersonalAccess(dir, { accountId, deviceId: 'device-a', personId: 'person-a', access: 'read' });
    const db = new DatabaseSync(join(dir, 'remote-projects.sqlite'));
    try { db.exec('DROP TABLE projects'); } finally { db.close(); }
    expect(resolve()).toBeNull();
    expect(withRemotePersonalGrant(join(dir, 'missing'), first, origin, () => true)).toBeNull();
  });

  it('propagates callback failures and rejects asynchronous callbacks', () => {
    grantRemotePersonalAccess(dir, { accountId, deviceId: 'device-a', personId: 'person-a', access: 'read' });
    expect(() => withRemotePersonalGrant(dir, first, origin, () => { throw new Error('business failure'); }))
      .toThrow('business failure');
    expect(() => withRemotePersonalGrant(dir, first, origin, async () => true)).toThrow('synchronous');
    expect(resolve()).not.toBeNull();
  });

  it('fails closed when either registry uses WAL', () => {
    grantRemotePersonalAccess(dir, { accountId, deviceId: 'device-a', personId: 'person-a', access: 'read' });
    const db = new DatabaseSync(join(dir, 'remote-projects.sqlite'));
    try { db.exec('PRAGMA journal_mode=WAL'); } finally { db.close(); }
    expect(resolve()).toBeNull();
  });

  it('holds read locks on both registries throughout the callback', () => {
    grantRemotePersonalAccess(dir, { accountId, deviceId: 'device-a', personId: 'person-a', access: 'read' });
    withRemotePersonalGrant(dir, first, origin, () => {
      for (const file of ['remote-devices.sqlite', 'remote-projects.sqlite']) {
        const other = new DatabaseSync(join(dir, file));
        try {
          other.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
          other.exec(file === 'remote-devices.sqlite'
            ? "UPDATE devices SET digest=digest WHERE device_id='device-a'"
            : "UPDATE projects SET project_id=project_id WHERE origin='https://example.test/team/repo'");
          expect(() => other.exec('COMMIT')).toThrow();
          other.exec('ROLLBACK');
        } finally { other.close(); }
      }
    });
  });
});
