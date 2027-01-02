import { lstatSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Only for upgrades from the experimental explicit-ID client. Never create, migrate or delete a file.
export function checkLegacyPending(scope: string, digest: string, home = homedir()): void {
  const dir = join(home, '.memorix', 'remote-write-journal');
  const path = join(dir, 'journal.sqlite');
  try {
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (!info) return;
    if (!info.isDirectory()) throw new Error();
    const file = lstatSync(path);
    if (!file.isFile() || file.nlink !== 1) throw new Error();
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      if (!db.prepare('SELECT 1 FROM pending WHERE scope=? AND digest=?').get(scope, digest)) return;
    } finally { db.close(); }
  } catch {
    throw new Error('Cannot verify legacy remote journal. Reconcile with the previous CLI before retrying.');
  }
  throw new Error('Unconfirmed legacy write. Repeat this command with the previous CLI before upgrading.');
}
