import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { closeDatabase, getDatabase } from '../../src/store/sqlite-db.js';

/** Isolated synthetic copies. Each caller registers cleanup. */
export function makeMigrationFixture() {
  const root = mkdtempSync(join(tmpdir(), 'mx-personal-migration-'));
  const accessDir = join(root, 'access');
  const cloudDir = join(root, 'cloud'), sourceDir = join(root, 'source'), otherDir = join(root, 'other');
  const cloudFile = join(cloudDir, 'memorix.db'), sourceFile = join(sourceDir, 'memorix.db');
  const otherFile = join(otherDir, 'memorix.db');
  const ownerId = 'remote-11111111-1111-4111-8111-111111111111';
  const firstId = '22222222-2222-4222-8222-222222222222', secondId = '33333333-3333-4333-8333-333333333333';
  const at = '2026-01-01T00:00:00.000Z';
  function withDb<T>(file: string, callback: (db: DatabaseSync) => T): T {
    if (![cloudFile, sourceFile, otherFile].includes(file)) throw new Error('Unexpected fixture database');
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA foreign_keys=ON');
      const result = callback(db);
      if (result && typeof (result as { then?: unknown }).then === 'function') throw new Error('Callback must be synchronous');
      return result;
    } finally { db.close(); }
  }
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  try {
    for (const dir of [accessDir, cloudDir, sourceDir, otherDir]) mkdirSync(dir, { mode: 0o700 });
    for (const dir of [cloudDir, sourceDir, otherDir]) {
      try {
        const db = getDatabase(dir);
        db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE');
      } finally { closeDatabase(dir); }
    }
    const projects = new DatabaseSync(join(accessDir, 'remote-projects.sqlite'));
    try {
      projects.exec('CREATE TABLE projects (origin TEXT PRIMARY KEY, project_id TEXT NOT NULL UNIQUE, account_id TEXT NOT NULL) STRICT');
      projects.prepare('INSERT INTO projects VALUES (?,?,?)').run('https://example.org/team/books', 'team/books', 'account');
    } finally { projects.close(); }
    const access = new DatabaseSync(join(accessDir, 'remote-devices.sqlite'));
    try {
      access.exec(`PRAGMA foreign_keys=ON;
        CREATE TABLE devices (account_id TEXT NOT NULL, device_id TEXT NOT NULL, digest TEXT NOT NULL UNIQUE,
          PRIMARY KEY(account_id,device_id)) STRICT;
        CREATE TABLE grants (account_id TEXT NOT NULL, device_id TEXT NOT NULL, origin TEXT NOT NULL,
          project_id TEXT NOT NULL, access TEXT NOT NULL CHECK(access IN ('read','write')),
          PRIMARY KEY(account_id,device_id,origin), FOREIGN KEY(account_id,device_id)
          REFERENCES devices(account_id,device_id) ON DELETE CASCADE) STRICT;
        CREATE TABLE personal_owners (account_id TEXT NOT NULL, person_id TEXT NOT NULL, owner_id TEXT NOT NULL UNIQUE,
          PRIMARY KEY(account_id,person_id)) STRICT;
        CREATE TABLE personal_grants (account_id TEXT NOT NULL, device_id TEXT NOT NULL, person_id TEXT NOT NULL,
          access TEXT NOT NULL CHECK(access IN ('read','write','revoked')), PRIMARY KEY(account_id,device_id),
          FOREIGN KEY(account_id,device_id) REFERENCES devices(account_id,device_id) ON DELETE CASCADE,
          FOREIGN KEY(account_id,person_id) REFERENCES personal_owners(account_id,person_id)) STRICT;`);
      const digest = createHash('sha256').update('synthetic-fixture-device').digest('hex');
      access.prepare('INSERT INTO devices VALUES (?,?,?)').run('account', 'device', digest);
      access.prepare('INSERT INTO grants VALUES (?,?,?,?,?)').run('account', 'device', 'https://example.org/team/books', 'team/books', 'read');
      access.prepare('INSERT INTO personal_owners VALUES (?,?,?)').run('account', 'person', ownerId);
      access.prepare('INSERT INTO personal_grants VALUES (?,?,?,?)').run('account', 'device', 'person', 'write');
    } finally { access.close(); }
    for (const [file, id, legacy] of [[sourceFile, firstId, 'old-a'], [otherFile, secondId, 'old-b']]) {
      withDb(file, db => {
        db.exec('BEGIN IMMEDIATE');
        try {
          db.prepare(`INSERT INTO long_term_memories
            (id,originProjectId,ownerId,scope,kind,state,portability,title,content,factsJson,tagsJson,origin,createdAt,updatedAt,qualifiedAt)
            VALUES (?,?,?,'user','semantic','qualified','portable',?,?,'[]','[]','manual',?,?,?)`)
            .run(id, 'team/books', legacy, 'Synthetic review preference', 'Use concise review summaries.', at, at, at);
          db.prepare(`INSERT INTO long_term_memory_evidence (id,memoryId,kind,referenceId,relation,createdAt)
            VALUES (?,?,'user',?,'user-confirmed',?)`).run(randomUUID(), id, legacy, at);
          const event = db.prepare(`INSERT INTO long_term_memory_events (id,memoryId,kind,fromState,toState,createdAt)
            VALUES (?,?,?,?,?,?)`);
          event.run(randomUUID(), id, 'created', null, 'candidate', at);
          event.run(randomUUID(), id, 'qualified', 'candidate', 'qualified', at);
          db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
      });
    }
    return { root, accessDir, cloudFile, sourceFile, otherFile, ownerId, firstId, secondId, cleanup, withDb };
  } catch (error) { cleanup(); throw error; }
}
