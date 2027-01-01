import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { readProjectPage, visibleSnapshot } from './remote-project-reader.js';
import { searchSnapshot } from '../search/snapshot-search.js';
import type { createSnapshotQuery } from './snapshot-query.js';
import type { RetrievalQuality } from '../types.js';

const requireFromHere = createRequire(import.meta.url);

export interface RemoteReadPaths {
  dataDir: string;
  accessDir: string;
  queryProvider?: ReturnType<typeof createSnapshotQuery>;
}
export interface ReadBinding { digest: string; origin: string; projectId: string; accountId: string; deviceId: string }

// A read-only SQLite connection can still create WAL sidecars. Only accept
// prepared standalone rollback-journal files. Never initialize a local store.
function openReadOnly(file: string): DatabaseSync {
  if (!lstatSync(file).isFile()) throw new Error('Expected a standalone SQLite file');
  const fd = openSync(file, 'r');
  try {
    const versions = Buffer.alloc(2);
    if (readSync(fd, versions, 0, 2, 18) !== 2 || versions[0] !== 1 || versions[1] !== 1) {
      throw new Error('A standalone rollback-journal snapshot is required');
    }
  } finally {
    closeSync(fd);
  }
  const { DatabaseSync } = requireFromHere('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function readOnly<T>(file: string, run: (db: DatabaseSync) => T): T {
  const db = openReadOnly(file);
  try {
    return run(db);
  } finally {
    db.close();
  }
}

type VectorSyncState = { generation: number; model: string; dimensions: number; dirty: number[] | null };

function vectorSyncState(file: string, projectId: string): VectorSyncState | null {
  return readOnly(file, db => {
    db.exec('BEGIN');
    try {
      const marker = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'remote_vector_sync'").get();
      if (!marker) return null;
      const rows = db.prepare('SELECT singleton, model, dimensions, generation FROM remote_vector_sync LIMIT 2').all();
      if (rows.length !== 1 || rows[0].singleton !== 1 || typeof rows[0].model !== 'string' || !rows[0].model ||
          !Number.isSafeInteger(rows[0].dimensions) || Number(rows[0].dimensions) < 1 ||
          !Number.isSafeInteger(rows[0].generation) || Number(rows[0].generation) < 0) {
        throw new Error('Invalid remote vector sync marker');
      }
      const dirty = db.prepare('SELECT observation_id FROM remote_vector_dirty WHERE project_id = ? LIMIT 257').all(projectId);
      if (dirty.some(row => !Number.isSafeInteger(row.observation_id) || Number(row.observation_id) < 1)) {
        throw new Error('Invalid remote vector sync record');
      }
      return { model: rows[0].model, dimensions: Number(rows[0].dimensions), generation: Number(rows[0].generation),
        dirty: dirty.length > 256 ? null : dirty.map(row => Number(row.observation_id)) };
    } finally {
      db.exec('ROLLBACK');
    }
  });
}

export async function rankedPage(
  paths: RemoteReadPaths, bound: ReadBinding,
  input: { query: string; quality: RetrievalQuality; mode: 'keyword' | 'vector' | 'hybrid'; limit: number },
) {
  if (!stillAuthorized(paths, bound)) return null;
  const provider = paths.queryProvider?.(bound.accountId, bound.projectId);
  const file = join(paths.dataDir, 'memorix.db');
  const sync = input.mode === 'keyword' ? null : vectorSyncState(file, bound.projectId);
  const enabled = process.env.MEMORIX_REMOTE_VECTOR_SYNC === '1';
  if (input.mode !== 'keyword' && enabled && (!sync || !provider || sync.model !== provider.model || sync.dimensions !== provider.dimensions)) {
    throw new Error('Remote vector sync configuration mismatch');
  }
  // Bound the SQL predicate. An oversized backlog must never expose unfiltered hits.
  const semanticAllowed = !sync || (enabled && sync.dirty !== null);
  function* documents(tokens?: readonly string[], titleLimit?: number) {
    if (!stillAuthorized(paths, bound)) return;
    const db = openReadOnly(file);
    try { yield* visibleSnapshot(db, bound.projectId, tokens, titleLimit); } finally { db.close(); }
  }
  const result = await searchSnapshot({
    ...input, projectId: bound.projectId,
    semantic: provider && semanticAllowed ? {
      ...provider, dataDir: paths.dataDir,
      excludeIds: sync?.dirty ?? undefined,
      embedQuery: async text => {
        if (!stillAuthorized(paths, bound)) throw new Error('Access denied');
        return provider.embedQuery(text);
      },
    } : undefined,
    documents,
    keywordDocuments: documents,
  });
  if (!stillAuthorized(paths, bound)) return null;
  if (input.mode !== 'keyword') {
    const current = vectorSyncState(file, bound.projectId);
    if ((sync === null) !== (current === null) || (sync && current &&
        (sync.generation !== current.generation || sync.model !== current.model || sync.dimensions !== current.dimensions))) {
      throw new Error('Remote vector sync changed during search');
    }
  }
  return {
    data: result.entries.map(({ id, title, narrative, revision }) => ({ id, title, narrative, revision })),
    retrieval: input.mode === 'hybrid' && sync && !semanticAllowed
      ? { ...result.retrieval, semanticUnavailable: enabled ? 'pending-limit' : 'sync-disabled' }
      : result.retrieval,
  };
}

export function validateReadFiles(paths: RemoteReadPaths): void {
  readOnly(join(paths.dataDir, 'memorix.db'), db => {
    db.prepare(`SELECT id, projectId, title, narrative, revisionCount, status, supersededBy, visibility,
      sharedWithAgentIds, admissionState, valueCategory, validFrom, validUntil, entityName, topicKey
      FROM observations LIMIT 0`);
  });
  readOnly(join(paths.accessDir, 'remote-devices.sqlite'), db => db.prepare(grantSql).get('', ''));
  readOnly(join(paths.accessDir, 'remote-projects.sqlite'), db => db.prepare(projectSql).get('', ''));
}

const grantSql = `SELECT d.account_id, d.device_id, g.project_id FROM devices d
  JOIN grants g ON d.account_id=g.account_id AND d.device_id=g.device_id
  WHERE d.digest=? AND g.origin=? AND g.access IN ('read','write') LIMIT 2`;
const projectSql = 'SELECT origin, account_id, project_id FROM projects WHERE origin=? OR project_id=? LIMIT 2';

function lookup(paths: RemoteReadPaths, digest: string, origin: string): ReadBinding | null {
  const grants = readOnly(join(paths.accessDir, 'remote-devices.sqlite'), db => db.prepare(grantSql).all(digest, origin));
  if (grants.length !== 1) return null;
  const { account_id: accountId, device_id: deviceId, project_id: projectId } = grants[0];
  if (typeof accountId !== 'string' || !accountId || typeof deviceId !== 'string' || !deviceId ||
      typeof projectId !== 'string' || !projectId || /^(local|workspace|untracked|device)\//.test(projectId)) return null;
  const rows = readOnly(join(paths.accessDir, 'remote-projects.sqlite'), db => db.prepare(projectSql).all(origin, projectId));
  if (rows.length !== 1 || rows[0].origin !== origin || rows[0].account_id !== accountId ||
      rows[0].project_id !== projectId) return null;
  return { digest, origin, accountId, deviceId, projectId };
}

export function bindRead(paths: RemoteReadPaths, secret: string, origin: string): ReadBinding | null {
  return lookup(paths, createHash('sha256').update(secret).digest('hex'), origin);
}

export function stillAuthorized(paths: RemoteReadPaths, bound: ReadBinding): boolean {
  const current = lookup(paths, bound.digest, bound.origin);
  return !!current && current.accountId === bound.accountId && current.deviceId === bound.deviceId
    && current.projectId === bound.projectId;
}

export function readBoundPage(paths: RemoteReadPaths, bound: ReadBinding, input: Parameters<typeof readProjectPage>[2]) {
  if (!stillAuthorized(paths, bound)) return null;
  const page = readOnly(join(paths.dataDir, 'memorix.db'), db => readProjectPage(db, bound.projectId, input));
  return stillAuthorized(paths, bound) ? page : null;
}
