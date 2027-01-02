/**
 * Offline administration only. Require explicit, trusted, standalone copies.
 * Freeze both writes and changes to the authoritative access registry during
 * cutover. An offline copy cannot detect a later live revocation. Keep each
 * source label stable across exports. There is no network entry point.
 */
import { closeSync, constants, copyFileSync, existsSync, lstatSync, mkdtempSync, openSync, readSync,
  realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { claimDigest, claimKey, type ClaimReview } from './personal-claims.js';
import { commitImport, previewImport, readClaimSnapshot, type ClaimApproval, type ClaimInput } from './personal-import.js';
import { applyReturn, capturePersonalCheckpoint, previewReturn, savedCheckpoint } from './personal-return.js';

const load = createRequire(import.meta.url);
interface Paths { accessDir: string; cloudFile: string }
interface Source { source: string; file: string; legacyOwner?: string }
export interface PersonalImport extends Paths { sources: Source[]; review: ClaimReview }
export type PersonalCheckpoint = ReturnType<typeof capturePersonalCheckpoint>;
export interface PersonalRecovery extends Paths {
  accountId: string;
  personId: string;
  batchId: string;
  deviceId: string;
  source: Source & { legacyOwner: string };
  checkpoint: PersonalCheckpoint;
}

function copyPath(file: string) {
  if (!isAbsolute(file)) throw new Error('Expected an absolute path.');
  const path = realpathSync(file);
  for (const local of [process.env.MEMORIX_DATA_DIR, join(homedir(), '.memorix')]) {
    if (!local || !existsSync(local)) continue;
    const tail = relative(realpathSync(local), path);
    if (!isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep)) throw new Error('Use a copy outside the local profile.');
  }
  return path;
}

function standalone(file: string) {
  const path = copyPath(file);
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || ['-wal', '-shm', '-journal'].some(s => existsSync(path + s))) {
    throw new Error('Expected separate, clean SQLite snapshots.');
  }
  const header = Buffer.alloc(2);
  const fd = openSync(path, 'r');
  try {
    if (readSync(fd, header, 0, 2, 18) !== 2 || header[0] !== 1 || header[1] !== 1) {
      throw new Error('Expected DELETE journal mode.');
    }
  } finally { closeSync(fd); }
  return path;
}

function snapshots<T>(
  input: Paths, sources: Source[], write: boolean,
  fn: (cloud: DatabaseSync, registry: DatabaseSync, legacy: DatabaseSync[]) => T,
): T {
  if (!sources.length || new Set(sources.map(s => s.source)).size !== sources.length ||
      sources.some(s => !s.source || s.source.trim() !== s.source || s.legacyOwner?.trim() === '')) {
    throw new Error('Each source needs a unique stable label.');
  }
  const devices = standalone(join(input.accessDir, 'remote-devices.sqlite'));
  const projects = standalone(join(input.accessDir, 'remote-projects.sqlite'));
  const target = standalone(input.cloudFile);
  const legacy = sources.map(s => standalone(s.file));
  const paths = [devices, projects, target, ...legacy];
  if (new Set(paths.map(file => {
    const stat = lstatSync(file, { bigint: true });
    return stat.dev + '/' + stat.ino;
  })).size !== paths.length) throw new Error('Database roles may not alias.');
  const connections: DatabaseSync[] = [];
  const { DatabaseSync } = load('node:sqlite') as typeof import('node:sqlite');
  function hold(path: string, writable = false) {
    const db = new DatabaseSync(path, { readOnly: !writable });
    connections.push(db);
    db.exec('PRAGMA busy_timeout=2000; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF');
    if (path === devices) db.prepare('ATTACH DATABASE ? AS projects_db').run(projects);
    db.exec(writable ? 'PRAGMA synchronous=FULL; BEGIN IMMEDIATE' : 'PRAGMA query_only=ON; BEGIN');
    db.prepare('SELECT COUNT(*) FROM sqlite_master').get();
    if (path === devices) db.prepare('SELECT COUNT(*) FROM projects_db.projects').get();
    return db;
  }
  try {
    // Hold read locks on identity, grants and every source through the cloud commit.
    const registry = hold(devices);
    const copies = legacy.map(file => hold(file));
    const cloud = hold(target, write);
    const result = fn(cloud, registry, copies);
    if (write) cloud.exec('COMMIT');
    return result;
  } finally {
    for (const db of connections.reverse()) db.close();
  }
}

function review<T>(input: PersonalImport, write: boolean, fn: (scope: ClaimInput) => T): T {
  return snapshots(input, input.sources, write, (target, registry, copies) => {
    const records = input.sources.flatMap((s, i) => readClaimSnapshot(copies[i], s.source, s.legacyOwner));
    return fn({ target, registry, records, review: input.review });
  });
}

/** Read-only. Return source references and digests without exporting memory text or server owners. */
export function previewPersonalImport(input: PersonalImport) {
  return review(input, false, scope => {
    const result = previewImport(scope);
    const refs = new Map(scope.records.map(r => [claimKey(r.source, r.memory.id), { source: r.source, id: r.memory.id }]));
    return { ...result, rows: result.rows.map(({ ownerId: _owner, ...row }) => ({ ...row, ...refs.get(row.key)! })) };
  });
}

/** Recompute the reviewed plan under lock. Keep the original checkpoint on every retry. */
export function applyPersonalImport(input: PersonalImport, approval: ClaimApproval) {
  return review(input, true, scope => {
    const result = commitImport(scope, approval);
    const db = scope.target;
    const { accountId, personId, batchId } = approval;
    if (result.replayed) return { ...result, checkpoint: savedCheckpoint(db, batchId) };
    const checkpoint = capturePersonalCheckpoint({ cloud: db, registry: scope.registry, accountId, personId, batchId });
    const serialized = JSON.stringify(checkpoint);
    db.prepare('UPDATE remote_personal_batches SET checkpoint=?, checkpoint_hash=? WHERE batch_id=?')
      .run(serialized, claimDigest([result.digest, serialized]), batchId);
    return { ...result, checkpoint };
  });
}

function recovery(input: PersonalRecovery, cloud: DatabaseSync, registry: DatabaseSync, local: DatabaseSync) {
  return { cloud, registry, local, accountId: input.accountId, personId: input.personId, deviceId: input.deviceId,
    batchId: input.batchId, checkpoint: input.checkpoint, source: input.source.source, legacyOwner: input.source.legacyOwner };
}

/** Freeze personal writes, keep a verified read device, then inspect the proposed copy. */
export function previewPersonalReturn(input: PersonalRecovery) {
  return snapshots(input, [input.source], false, (cloud, registry, [local]) =>
    previewReturn(recovery(input, cloud, registry, local)));
}

/** Create a private administrative copy of the entire source, retaining unrelated
 * records unchanged. Never hand out this file as a per-user export. */
export function restorePersonalCopy(input: PersonalRecovery, previewDigest: string, recoveryRoot: string) {
  return snapshots(input, [input.source], false, (cloud, registry, [source]) => {
    const expected = previewReturn(recovery(input, cloud, registry, source));
    if (expected.digest !== previewDigest) throw new Error('Stale recovery approval.');
    const directory = mkdtempSync(join(copyPath(recoveryRoot), 'personal-recovery-'));
    const file = join(directory, 'memorix.db');
    try {
      // Closing another file descriptor for the same inode can release POSIX
      // locks. Do not reopen the header here. Finish the copy before letting go
      // of the source and recheck its contents inside the destination transaction.
      const path = source.prepare('PRAGMA database_list').get()?.file;
      if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Missing source snapshot.');
      copyFileSync(path, file, constants.COPYFILE_EXCL);
      const { DatabaseSync } = load('node:sqlite') as typeof import('node:sqlite');
      const local = new DatabaseSync(file);
      try {
        local.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
        const result = applyReturn(recovery(input, cloud, registry, local), previewDigest);
        if (local.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' ||
            local.prepare('PRAGMA foreign_key_check').get()) throw new Error('Invalid recovered copy.');
        local.exec('COMMIT');
        return { ...result, file };
      } finally { local.close(); }
    } catch (error) {
      rmSync(directory, { recursive: true, force: true });
      throw error;
    }
  });
}
