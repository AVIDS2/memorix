import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { personalDigest, personalRequest } from '../../src/remote/personal-contract.js';
import { closeDatabase, getDatabase } from '../../src/store/sqlite-db.js';

export function personalFixture(count = 3) {
  const root = mkdtempSync(join(tmpdir(), 'mx-personal-admin-'));
  const dataDir = join(root, 'data'), accessDir = join(root, 'access');
  const origin = 'https://example.org/team/books';
  const credential = randomBytes(32).toString('base64url');
  const owner = `remote-${randomUUID()}`;
  const ids = Array.from({ length: count }, () => randomUUID());
  const at = '2026-01-01T00:00:00.000Z';
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  const open = (file: string, fn: (db: DatabaseSync) => void) => {
    const connection = new DatabaseSync(file);
    try { connection.exec('PRAGMA foreign_keys=ON'); fn(connection); } finally { connection.close(); }
  };
  const db = (fn: (db: DatabaseSync) => void) => open(join(dataDir, 'memorix.db'), fn);
  const access = (fn: (db: DatabaseSync) => void) => open(join(accessDir, 'remote-devices.sqlite'), fn);
  try {
    mkdirSync(dataDir, { mode: 0o700 });
    mkdirSync(accessDir, { mode: 0o700 });
    try {
      const connection = getDatabase(dataDir);
      connection.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE');
    } finally { closeDatabase(dataDir); }
    open(join(accessDir, 'remote-projects.sqlite'), connection => {
      connection.exec('CREATE TABLE projects (origin TEXT PRIMARY KEY, project_id TEXT NOT NULL UNIQUE, account_id TEXT NOT NULL) STRICT');
      connection.prepare('INSERT INTO projects VALUES (?,?,?)').run(origin, 'team/books', 'account');
    });
    access(connection => {
      connection.exec(`CREATE TABLE devices (account_id TEXT NOT NULL, device_id TEXT NOT NULL, digest TEXT NOT NULL UNIQUE,
        PRIMARY KEY(account_id,device_id)) STRICT;
        CREATE TABLE grants (account_id TEXT NOT NULL, device_id TEXT NOT NULL, origin TEXT NOT NULL,
        project_id TEXT NOT NULL, access TEXT NOT NULL CHECK(access IN ('read','write')),
        PRIMARY KEY(account_id,device_id,origin), FOREIGN KEY(account_id,device_id) REFERENCES devices(account_id,device_id) ON DELETE CASCADE) STRICT;
        CREATE TABLE personal_owners (account_id TEXT NOT NULL, person_id TEXT NOT NULL, owner_id TEXT NOT NULL UNIQUE,
        PRIMARY KEY(account_id,person_id)) STRICT;
        CREATE TABLE personal_grants (account_id TEXT NOT NULL, device_id TEXT NOT NULL, person_id TEXT NOT NULL,
        access TEXT NOT NULL CHECK(access IN ('read','write','revoked')), PRIMARY KEY(account_id,device_id),
        FOREIGN KEY(account_id,device_id) REFERENCES devices(account_id,device_id) ON DELETE CASCADE,
        FOREIGN KEY(account_id,person_id) REFERENCES personal_owners(account_id,person_id)) STRICT;`);
      connection.prepare('INSERT INTO devices VALUES (?,?,?)').run('account', 'device', createHash('sha256').update(credential).digest('hex'));
      connection.prepare('INSERT INTO grants VALUES (?,?,?,?,?)').run('account', 'device', origin, 'team/books', 'write');
      connection.prepare('INSERT INTO personal_owners VALUES (?,?,?)').run('account', 'person', owner);
      connection.prepare('INSERT INTO personal_grants VALUES (?,?,?,?)').run('account', 'device', 'person', 'write');
    });
    db(connection => {
      connection.exec(`CREATE TABLE remote_personal_records (memory_id TEXT PRIMARY KEY REFERENCES long_term_memories(id) ON DELETE CASCADE, owner_id TEXT NOT NULL) STRICT;
        CREATE INDEX remote_personal_owner ON remote_personal_records(owner_id, memory_id);
        CREATE TABLE remote_personal_operations (owner_id TEXT NOT NULL, scope_key TEXT NOT NULL, request_hash TEXT NOT NULL,
        device_id TEXT NOT NULL, project_id TEXT NOT NULL, result_json TEXT NOT NULL, PRIMARY KEY(owner_id,scope_key,request_hash)) STRICT;`);
      for (const [index, id] of ids.entries()) {
        const input = personalRequest.parse({ action: 'add', kind: 'semantic', scope: 'user', portability: 'portable',
          title: `Synthetic preference ${index}`, content: `Synthetic content ${index}`, facts: [], tags: [] });
        if (input.action !== 'add') throw new Error('Expected add request');
        const hash = personalDigest(input);
        connection.prepare(`INSERT INTO long_term_memories (id,originProjectId,ownerId,scope,kind,state,portability,title,content,factsJson,tagsJson,origin,createdAt,updatedAt,qualifiedAt)
          VALUES (?,?,?,'user','semantic','qualified','portable',?,?,'[]','[]','manual',?,?,?)`)
          .run(id, 'team/books', owner, input.title, input.content, at, at, at);
        connection.prepare(`INSERT INTO long_term_memory_evidence (id,memoryId,kind,referenceId,relation,createdAt)
          VALUES (?,?,'user',?,'user-confirmed',?)`).run(randomUUID(), id, owner, at);
        const event = connection.prepare('INSERT INTO long_term_memory_events (id,memoryId,kind,fromState,toState,createdAt) VALUES (?,?,?,?,?,?)');
        event.run(randomUUID(), id, 'created', null, 'candidate', at);
        event.run(randomUUID(), id, 'qualified', 'candidate', 'qualified', at);
        connection.prepare('INSERT INTO remote_personal_records VALUES (?,?)').run(id, owner);
        const receipt = { operationId: randomUUID(), action: 'add', id, state: 'qualified', committedAt: at, requestHash: hash };
        connection.prepare('INSERT INTO remote_personal_operations VALUES (?,?,?,?,?,?)')
          .run(owner, '', hash, 'device', 'team/books', JSON.stringify(receipt));
      }
    });
    return { ctx: { dataDir, accessDir, credential, origin }, ids, db, access, cleanup };
  } catch (error) { cleanup(); throw error; }
}
