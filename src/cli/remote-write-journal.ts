import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, lstatSync, mkdirSync, openSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';

const load = createRequire(import.meta.url);
const hex = /^[a-f0-9]{64}$/;

function withJournal<T>(scope: string, digest: string, directory: string | undefined, action: (db: import('node:sqlite').DatabaseSync) => T): T {
  try {
    if (!hex.test(scope) || !hex.test(digest)) throw new Error();
    const dir = directory ?? join(homedir(), '.memorix', 'remote-write-journal');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const info = lstatSync(dir);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error();
    if (process.platform !== 'win32') chmodSync(dir, 0o700);
    const path = join(dir, 'journal.sqlite');
    try {
      const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      closeSync(fd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const file = lstatSync(path);
    if (file.isSymbolicLink() || !file.isFile() || file.nlink !== 1) throw new Error();
    if (process.platform !== 'win32') chmodSync(path, 0o600);
    const { DatabaseSync } = load('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(path);
    try {
      db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS pending (scope TEXT NOT NULL, digest TEXT NOT NULL, operation_id TEXT NOT NULL, PRIMARY KEY(scope, digest))');
      return action(db);
    } finally { db.close(); }
  } catch {
    throw new Error('Remote write journal unavailable');
  }
}

export function reserveOperation(scope: string, digest: string, directory?: string): string {
  return withJournal(scope, digest, directory, db => {
    const row = db.prepare(`INSERT INTO pending (scope, digest, operation_id) VALUES (?, ?, ?)
      ON CONFLICT(scope, digest) DO UPDATE SET digest = excluded.digest
      RETURNING operation_id`).get(scope, digest, randomUUID());
    if (typeof row?.operation_id !== 'string') throw new Error();
    return row.operation_id;
  });
}

export function confirmOperation(scope: string, digest: string, operationId: string, directory?: string): void {
  withJournal(scope, digest, directory, db => {
    db.prepare('DELETE FROM pending WHERE scope = ? AND digest = ? AND operation_id = ?').run(scope, digest, operationId);
  });
}
