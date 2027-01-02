import { createRequire } from 'node:module';
import { existsSync, mkdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const requireFromHere = createRequire(import.meta.url);

function validateAccount(accountId: string): void {
  if (typeof accountId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(accountId)) {
    throw new Error('Expected an account identifier');
  }
}

function validPath(value: string): boolean {
  return typeof value === 'string' && value.length <= 1024 && /^[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+$/i.test(value)
    && value.split('/').every(part => part !== '.' && part !== '..');
}

function validateOrigin(origin: string): void {
  if (typeof origin !== 'string' || origin.length > 1024) throw new Error('Expected a canonical HTTPS origin');
  const match = /^https:\/\/([a-z0-9.-]+)\/(.+)$/.exec(origin);
  if (!match || match[1].length > 253 || match[1].split('.').length < 2 ||
      match[1].split('.').some(label => !label || label.length > 63 || label.startsWith('-') || label.endsWith('-')) ||
      !validPath(match[2]) || match[2].endsWith('.git')) {
    throw new Error('Expected a canonical HTTPS origin');
  }
}

function registryPath(directory: string): string {
  if (typeof directory !== 'string' || !isAbsolute(directory)) throw new Error('Expected an absolute directory');
  return join(directory, 'remote-projects.sqlite');
}

/** Register a binding from trusted administrative code, never from a client claim.
 * Use one private registry per shared memory store. Verify ownership before
 * registration. This records a mapping without opening or migrating memory.
 */
export function registerRemoteProject(directory: string, input: {
  accountId: string; origin: string; projectId: string;
}): void {
  const path = registryPath(directory);
  validateAccount(input.accountId);
  validateOrigin(input.origin);
  if (!validPath(input.projectId) || /^(local|untracked|device|workspace)\//.test(input.projectId)) {
    throw new Error('Expected an existing Git project identifier');
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const { DatabaseSync } = requireFromHere('node:sqlite');
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=3000; BEGIN IMMEDIATE');
    db.exec('CREATE TABLE IF NOT EXISTS projects (origin TEXT PRIMARY KEY, project_id TEXT NOT NULL UNIQUE, account_id TEXT NOT NULL) STRICT');
    db.prepare('INSERT INTO projects (origin, project_id, account_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
      .run(input.origin, input.projectId, input.accountId);
    if (!db.prepare('SELECT 1 FROM projects WHERE origin=? AND project_id=? AND account_id=?')
      .get(input.origin, input.projectId, input.accountId)) throw new Error('Conflicting project registration');
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

/** Resolve only an existing binding; failure to read the registry grants nothing. */
export function lookupRemoteProject(directory: string, accountId: string, origin: string): string | null {
  try {
    const path = registryPath(directory);
    validateAccount(accountId);
    validateOrigin(origin);
    if (!existsSync(path)) return null;
    const { DatabaseSync } = requireFromHere('node:sqlite');
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const row = db.prepare('SELECT project_id FROM projects WHERE account_id=? AND origin=?').get(accountId, origin);
      return validPath(row?.project_id) && !/^(local|untracked|device|workspace)\//.test(row.project_id)
        ? row.project_id : null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}
