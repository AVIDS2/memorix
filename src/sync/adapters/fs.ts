import { access, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ChangeBatch, SyncCompactReport, SyncPullPage, SyncRemote } from '../types.js';
import {
  cleanupMarker, findRefusal, isCleanupMarker, planCleanup, SyncStaleReplicaError,
  type SyncMember, type SyncRelayDevice, type SyncRelayDevices, type SyncRelayOrigin,
} from '../cleanup.js';
import { lockDomain, withRelayLock } from './fs-lock.js';
import { comparePageKey, decodePageCursor, encodePageCursor } from '../paging.js';
import { isSafeSyncDeviceId } from '../namespace.js';

export interface FsRemoteOptions {
  root: string;
  namespace: string;
  /** Where locks are shared; detected by default, null when they cannot be trusted. */
  machine?: string | null;
}

/** A device's position as stored in the relay directory. */
interface StoredDevice extends Omit<SyncRelayDevice, 'separateLock'> {
  machine?: string;
}

export class FsRemote implements SyncRemote {
  readonly kind = 'fs';
  readonly namespace: string;
  private member?: SyncMember;

  constructor(private readonly options: FsRemoteOptions) {
    this.namespace = options.namespace;
  }

  async init(options: { create?: boolean } = {}): Promise<void> {
    if (options.create === false) return;
    await Promise.all([
      mkdir(this.batchesPath, { recursive: true }),
    ]);
  }

  async push(batch: ChangeBatch): Promise<void> {
    assertBatchNamespace(batch, this.namespace);
    const directory = path.join(this.batchesPath, batch.deviceId);
    await mkdir(directory, { recursive: true });
    const target = path.join(directory, `${String(batch.sequence).padStart(20, '0')}.jsonl`);
    // Other devices are already past these sequences and would never read them.
    const newer = (await listSequences(directory)).filter((sequence) => sequence >= batch.sequence);
    for (const sequence of newer) {
      if (await isMarkerFile(batchFile(directory, sequence))) throw new SyncStaleReplicaError();
    }
    if (await exists(target)) {
      await assertSameBatch(target, batch);
      return;
    }
    if (this.member && newer.length > 0) throw new SyncStaleReplicaError();

    const lock = `${target}.lock`;
    for (;;) {
      try {
        await writeFile(lock, '', { flag: 'wx' });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (await exists(target)) return;
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
    }

    try {
      if (await exists(target)) await assertSameBatch(target, batch);
      else {
        await atomicWrite(target, batch);
        // A cleanup may have passed this number in the meantime. The next one
        // removes the file; the sender must not count it as delivered.
        for (const sequence of (await listSequences(directory)).filter((value) => value >= batch.sequence)) {
          if (await isMarkerFile(batchFile(directory, sequence))) throw new SyncStaleReplicaError();
        }
      }
    } finally {
      await rm(lock, { force: true });
    }
  }

  async pull(since: Record<string, number>, limit: number, pageToken?: string): Promise<SyncPullPage> {
    assertLimit(limit);
    const after = decodePageCursor(pageToken);
    const objects: Array<{ path: string; deviceId: string; sequence: number }> = [];
    let devices;
    try {
      devices = await readdir(this.batchesPath, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { batches: [], hasMore: false };
      throw error;
    }

    for (const device of devices) {
      if (!device.isDirectory()) continue;
      const directory = path.join(this.batchesPath, device.name);
      const files = await readdir(directory, { withFileTypes: true });
      for (const file of files) {
        if (!file.isFile() || !/^\d+\.jsonl$/.test(file.name)) continue;
        const sequence = Number.parseInt(file.name, 10);
        if (!Number.isSafeInteger(sequence) || sequence < 1) continue;
        if (sequence <= (since[device.name] ?? 0)) continue;
        if (after && comparePageKey({ deviceId: device.name, sequence }, after) <= 0) continue;
        objects.push({ path: path.join(directory, file.name), deviceId: device.name, sequence });
      }
    }

    const sorted = objects.sort((left, right) => {
      if (left.deviceId < right.deviceId) return -1;
      if (left.deviceId > right.deviceId) return 1;
      return left.sequence - right.sequence;
    });
    const batches: ChangeBatch[] = [];
    const pageObjects = sorted.slice(0, limit);
    for (const object of pageObjects) {
      const raw = await readFile(object.path, 'utf8');
      for (const line of raw.split(/\r?\n/).filter(Boolean)) batches.push(JSON.parse(line) as ChangeBatch);
    }
    const hasMore = sorted.length > pageObjects.length;
    return {
      batches,
      hasMore,
      nextPageToken: hasMore && pageObjects.length > 0
        ? encodePageCursor(pageObjects[pageObjects.length - 1])
        : undefined,
    };
  }

  async join(member: SyncMember): Promise<void> {
    this.member = member;
    // Cleanup holds the same lock from checking the positions to the last
    // removal, so it sees this position or this device sees its markers.
    if (member.record && member.applied) {
      await mkdir(this.projectPath, { recursive: true });
      await this.locked((machine) => this.introduce(member, machine));
    } else await this.introduce(member, await this.machine());
  }

  private async introduce(member: SyncMember, machine: string | null): Promise<void> {
    const { devices, origins } = await this.inspect(machine);
    const known = devices.find((device) => device.deviceId === member.deviceId);
    const refusal = findRefusal(origins, member);
    // A refused device must not start to hold back cleanup, but one that is
    // already waited for still has to report that it fell behind.
    if (member.record && member.applied && (!refusal || (known && !known.retired))) {
      await this.writeDevice({
        deviceId: member.deviceId, applied: member.applied, retired: false, seenAt: new Date().toISOString(),
        machine: machine ?? undefined,
      });
    }
    if (refusal) throw refusal;
  }

  async devices(): Promise<SyncRelayDevices> {
    return this.inspect(await this.machine());
  }

  private async inspect(machine: string | null): Promise<SyncRelayDevices> {
    const devices: SyncRelayDevice[] = [];
    const copied = new Set<string>();
    for (const file of await readdirIfPresent(this.devicesPath)) {
      if (!file.isFile() || !file.name.endsWith('.json')) continue;
      const device = JSON.parse(await readFile(path.join(this.devicesPath, file.name), 'utf8')) as StoredDevice;
      // A second copy comes from a file synchronization tool, so the position
      // may have been written where this lock does not reach.
      if (`${device.deviceId}.json` !== file.name) {
        copied.add(device.deviceId);
        continue;
      }
      const { machine: usedOn, ...known } = device;
      devices.push(machine && usedOn === machine ? known : { ...known, separateLock: true });
    }
    for (const device of devices) if (copied.has(device.deviceId)) device.separateLock = true;
    const origins: SyncRelayOrigin[] = [];
    for (const entry of await readdirIfPresent(this.batchesPath)) {
      if (!entry.isDirectory()) continue;
      const origin = await inspectOrigin(path.join(this.batchesPath, entry.name));
      if (origin.last > 0) origins.push({ deviceId: entry.name, ...origin });
    }
    return { devices, origins };
  }

  async retire(deviceId: string): Promise<void> {
    await this.locked(() => this.markRetired(deviceId));
  }

  private async markRetired(deviceId: string): Promise<void> {
    const { devices, origins } = await this.devices();
    const known = devices.find((device) => device.deviceId === deviceId);
    if (!known && !origins.some((origin) => origin.deviceId === deviceId)) {
      throw new Error('[memorix] this relay does not know that device id');
    }
    await this.writeDevice({ deviceId, applied: known?.applied ?? {}, retired: true, seenAt: known?.seenAt ?? '' });
  }

  async compact(
    through: Record<string, number>,
    options: { dryRun?: boolean; acknowledged?: boolean } = {},
  ): Promise<SyncCompactReport> {
    if (options.acknowledged) {
      if (options.dryRun) return this.compactAcknowledged(through, true, await this.machine());
      return this.locked((machine) => this.compactAcknowledged(through, false, machine));
    }
    let candidates = 0;
    const files: string[] = [];
    let devices: Array<import('node:fs').Dirent>;
    try {
      devices = await readdir(this.batchesPath, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { candidates: 0, deleted: 0 };
      throw error;
    }
    for (const device of devices) {
      if (!device.isDirectory()) continue;
      const cutoff = through[device.name];
      if (!Number.isSafeInteger(cutoff)) continue;
      const directory = path.join(this.batchesPath, device.name);
      for (const file of await readdir(directory, { withFileTypes: true })) {
        if (!file.isFile() || !/^\d+\.jsonl$/.test(file.name)) continue;
        const sequence = Number.parseInt(file.name, 10);
        if (sequence <= cutoff && !await isMarkerFile(path.join(directory, file.name))) {
          candidates++;
          files.push(path.join(directory, file.name));
        }
      }
    }
    if (!options.dryRun) for (const file of files) await rm(file, { force: true });
    return { candidates, deleted: options.dryRun ? 0 : files.length };
  }

  async close(): Promise<void> {}

  private async compactAcknowledged(
    through: Record<string, number>, dryRun: boolean, machine: string | null,
  ): Promise<SyncCompactReport> {
    const current = planCleanup(await this.inspect(machine)).through;
    let candidates = 0;
    let deleted = 0;
    for (const [deviceId, cutoff] of Object.entries(through)) {
      if (!isSafeSyncDeviceId(deviceId) || !Number.isSafeInteger(cutoff) || cutoff > (current[deviceId] ?? 0)) continue;
      const directory = path.join(this.batchesPath, deviceId);
      const files = (await listSequences(directory))
        .filter((sequence) => sequence <= cutoff)
        .map((sequence) => ({ sequence, file: batchFile(directory, sequence) }));
      const newest = files.pop();
      if (!newest) continue;
      // The marker is in place before anything disappears, and its position is
      // part of the file name, so an interrupted or a second cleanup can only
      // leave extra markers. Whoever needs a removed event still meets one.
      if (!await isMarkerFile(newest.file)) {
        candidates++;
        if (!dryRun) {
          try {
            await atomicWrite(newest.file, cleanupMarker(this.namespace, deviceId, newest.sequence));
            deleted++;
          } catch (error) {
            // Windows can refuse to replace a file that another cleanup just replaced.
            if (!await isMarkerFile(newest.file)) throw error;
          }
        }
      }
      for (const { file } of files) {
        if (!await isMarkerFile(file)) candidates++;
        if (!dryRun && await removeEvent(file)) deleted++;
      }
    }
    return { candidates, deleted };
  }

  private async machine(): Promise<string | null> {
    return this.options.machine === undefined ? lockDomain(this.projectPath) : this.options.machine;
  }

  /**
   * Without a dependable lock there is no cleanup either, so syncing goes on
   * without one. The operation gets the same answer the lock was chosen by.
   */
  private async locked<T>(operation: (machine: string | null) => Promise<T>): Promise<T> {
    const machine = await this.machine();
    if (!machine) return operation(null);
    return withRelayLock(path.join(this.projectPath, 'cleanup-lock.db'), () => operation(machine));
  }

  private async writeDevice(device: StoredDevice): Promise<void> {
    if (!isSafeSyncDeviceId(device.deviceId)) throw new Error('[memorix] sync device id is invalid');
    await mkdir(this.devicesPath, { recursive: true });
    await atomicWrite(path.join(this.devicesPath, `${device.deviceId}.json`), device);
  }

  private get batchesPath(): string {
    return path.join(this.projectPath, 'batches');
  }

  private get projectPath(): string {
    return path.join(this.options.root, 'projects', this.options.namespace);
  }

  private get devicesPath(): string {
    return path.join(this.projectPath, 'devices');
  }
}

function assertBatchNamespace(batch: ChangeBatch, namespace: string): void {
  if (batch.namespace !== namespace) {
    throw new Error('[memorix] sync batch namespace does not match the filesystem relay');
  }
  if (!isSafeSyncDeviceId(batch.deviceId)) {
    throw new Error('[memorix] sync batch has an invalid device id');
  }
}

function batchFile(directory: string, sequence: number): string {
  return path.join(directory, `${String(sequence).padStart(20, '0')}.jsonl`);
}

async function readdirIfPresent(directory: string): Promise<Array<import('node:fs').Dirent>> {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function listSequences(directory: string): Promise<number[]> {
  return (await readdirIfPresent(directory))
    .filter((file) => file.isFile() && /^\d+\.jsonl$/.test(file.name))
    .map((file) => Number.parseInt(file.name, 10))
    .filter((sequence) => Number.isSafeInteger(sequence) && sequence > 0)
    .sort((left, right) => left - right);
}

async function inspectOrigin(directory: string): Promise<Omit<SyncRelayOrigin, 'deviceId'>> {
  const sequences = await listSequences(directory);
  let compactedThrough = 0;
  for (const sequence of sequences) {
    if (await isMarkerFile(batchFile(directory, sequence))) compactedThrough = sequence;
  }
  return { first: sequences[0] ?? 0, last: sequences.at(-1) ?? 0, compactedThrough };
}

/** Markers are tiny, so real events are recognized without reading them. */
async function isMarkerFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).size < 1024 && isCleanupMarker(JSON.parse(await readFile(file, 'utf8')) as ChangeBatch);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Returns whether this call removed a real event. Another cleanup may have been
 * faster, and Windows refuses to remove a file in use; the next cleanup does it.
 */
async function removeEvent(file: string): Promise<boolean> {
  const marker = await isMarkerFile(file);
  try {
    await rm(file);
    return !marker;
  } catch (error) {
    if (['ENOENT', 'EPERM', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

function assertLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('[memorix] sync pull limit must be a positive integer');
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function atomicWrite(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value), { encoding: 'utf8', flag: 'wx' });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function assertSameBatch(file: string, expected: ChangeBatch): Promise<void> {
  const actual = JSON.parse(await readFile(file, 'utf8')) as ChangeBatch;
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error('[memorix] filesystem relay event path already contains a different payload');
  }
}
