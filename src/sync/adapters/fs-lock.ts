/**
 * The lock that acknowledgements and cleanup of a filesystem relay share.
 *
 * It is a write transaction on an empty SQLite file, so the operating system
 * releases it when a process dies and there is no stale lock to break. Such a
 * lock is only dependable between processes on one running system and a local
 * disk. Each device therefore records where it ran, and cleanup refuses to run
 * when that differs or is unknown.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath as realpathCallback } from 'node:fs';
import { mkdir, readFile, statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { createDatabase } from '../../store/bun-sqlite-compat.js';

const WAIT_MS = 30_000;
const RETRY_MS = 25;

/** Runs one operation while no other process on this machine holds the lock. */
export async function withRelayLock<T>(file: string, operation: () => Promise<T>): Promise<T> {
  await mkdir(path.dirname(file), { recursive: true });
  let db: any;
  try {
    db = createDatabase(file);
    // Waiting inside SQLite would block the event loop.
    db.pragma('busy_timeout = 0');
    await begin(db);
    try {
      return await operation();
    } finally {
      db.exec('ROLLBACK');
    }
  } finally {
    // The file stays: removing it could split the lock.
    db?.close();
  }
}

async function begin(db: any): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    try {
      db.exec('BEGIN IMMEDIATE');
      return;
    } catch (error) {
      if (!isBusy(error)) {
        throw new Error('[memorix] this relay directory does not support the lock that MEMORIX_SYNC_CLEANUP needs', { cause: error });
      }
      if (Date.now() >= deadline) {
        throw new Error('[memorix] another process is still using the relay cleanup lock; try again later');
      }
    }
    await new Promise<void>((resolve) => setTimeout(resolve, RETRY_MS));
  }
}

/** The drivers report contention differently; node:sqlite only has the number. */
function isBusy(error: unknown): boolean {
  const { code, errcode } = (error ?? {}) as { code?: unknown; errcode?: unknown };
  if (code === 'ERR_SQLITE_ERROR') return typeof errcode === 'number' && (errcode & 0xff) === 5;
  return typeof code === 'string' && /^SQLITE_BUSY(?:_|$)/.test(code);
}

let current: Promise<string | null> | undefined;

/** Identifies the system whose processes share locks on this directory, or null when that is unknown. */
export async function lockDomain(directory: string): Promise<string | null> {
  return await isLocalDisk(directory).catch(() => false) ? currentMachine() : null;
}

// ext, XFS, Btrfs, tmpfs, ZFS, overlayfs, F2FS, bcachefs
const LOCAL_LINUX = new Set([0xef53, 0x58465342, 0x9123683e, 0x01021994, 0x2fc12fc1, 0x794c7630, 0xf2f52010, 0xca451a4e]);

/** Unknown filesystems count as shared: that only postpones cleanup. */
async function isLocalDisk(directory: string): Promise<boolean> {
  if (process.platform === 'linux') return LOCAL_LINUX.has((await statfs(directory)).type >>> 0);
  if (process.platform === 'darwin') {
    const { stdout } = await promisify(execFile)('/bin/df', ['-P', directory], { timeout: 10_000 });
    return stdout.split('\n')[1]?.startsWith('/dev/') ?? false;
  }
  // The native call turns a mapped network drive into its UNC path.
  if (process.platform === 'win32') return /^[a-z]:/i.test(await promisify(realpathCallback.native)(directory));
  return false;
}

function currentMachine(): Promise<string | null> {
  current ??= readMachine().then(
    (id) => id ? createHash('sha256').update(id).digest('hex').slice(0, 32) : null,
    () => null,
  );
  return current;
}

async function readMachine(): Promise<string | undefined> {
  const run = async (command: string, args: string[]) =>
    (await promisify(execFile)(command, args, { windowsHide: true, timeout: 10_000 })).stdout;
  // Containers on one kernel share both the boot id and the locks.
  if (process.platform === 'linux') return (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  if (process.platform === 'darwin') return (await run('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'])).trim();
  if (process.platform === 'win32') {
    const reg = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe');
    const output = await run(reg, ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid']);
    const guid = /MachineGuid\s+REG_SZ\s+(\S+)/.exec(output)?.[1];
    return guid && `${guid}|${os.hostname()}`;
  }
  return undefined;
}
