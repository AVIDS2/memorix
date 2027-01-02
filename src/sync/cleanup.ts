/**
 * Acknowledged relay cleanup: which relay events every participating device
 * has applied, and how a device notices that events it still needs are gone.
 *
 * A device acknowledges by sending the cursor it has already committed to its
 * own database. Acknowledgements only decide what may be deleted; they are
 * never used to decide what a device has to pull.
 */
import type { ChangeBatch, SyncCompactReport, SyncRemote } from './types.js';

export type SyncCleanupMode = 'off' | 'acknowledge' | 'auto';

/** Cleanup is opt-in: without the setting nothing is acknowledged or deleted. */
export function syncCleanupMode(env: NodeJS.ProcessEnv = process.env): SyncCleanupMode {
  const value = env.MEMORIX_SYNC_CLEANUP?.trim().toLowerCase();
  if (!value || value === 'off') return 'off';
  if (value === 'acknowledge' || value === 'auto') return value;
  throw new Error('[memorix] MEMORIX_SYNC_CLEANUP must be one of: off, acknowledge, auto');
}

/** The local replica as it introduces itself to a relay. */
export interface SyncMember {
  deviceId: string;
  /** Committed local cursor; absent on push-only runs, which apply nothing. */
  applied?: Record<string, number>;
  /** Newest sequence this database has handed out; lower than the relay's after a restore. */
  sequence: number;
  /** Store the cursor as this device's acknowledgement. */
  record: boolean;
}

export interface SyncRelayDevice {
  deviceId: string;
  applied: Record<string, number>;
  retired: boolean;
  seenAt: string;
  /** Its position can change while this relay deletes, so nothing may be deleted. */
  separateLock?: boolean;
}

/** Events the relay holds from one device. */
export interface SyncRelayOrigin {
  deviceId: string;
  first: number;
  last: number;
  /** Acknowledged cleanup removed events up to this sequence; 0 when it never did. */
  compactedThrough: number;
}

export interface SyncRelayDevices {
  devices: SyncRelayDevice[];
  origins: SyncRelayOrigin[];
}

export interface SyncCleanupBlocker {
  reason: 'never-acknowledged' | 'behind' | 'too-few-devices' | 'separate-lock';
  deviceId?: string;
  seenAt?: string;
  /** Devices whose events are kept because of this one. */
  waitingFor?: string[];
}

export interface SyncCleanupPlan {
  /** Device -> highest sequence that every participating device has applied. */
  through: Record<string, number>;
  blockers: SyncCleanupBlocker[];
}

/** A refusal the operator has to act on. The message never holds credentials. */
export class SyncRefusedError extends Error {}

export class SyncHistoryGapError extends SyncRefusedError {
  constructor() {
    super(
      '[memorix] sync refused: relay cleanup already removed events that this device has not applied. '
      + 'Send unsent local notes with `memorix sync store push --push-only`, back up this data directory, replace it '
      + 'with a copy from an up-to-date device that uses the same sync settings, run `memorix sync store device rotate`, '
      + 'sync, and then retire the previous device id',
    );
    this.name = 'SyncHistoryGapError';
  }
}

/** The relay syncs, but it cannot take part in acknowledged cleanup yet. */
export class SyncCleanupUnavailableError extends SyncRefusedError {
  constructor() {
    super(
      '[memorix] this Cloudflare relay is not ready for MEMORIX_SYNC_CLEANUP: run the current schema.sql on its database '
      + 'and deploy the current Worker, or unset MEMORIX_SYNC_CLEANUP to sync without cleanup',
    );
    this.name = 'SyncCleanupUnavailableError';
  }
}

export class SyncStaleReplicaError extends SyncRefusedError {
  constructor() {
    super(
      '[memorix] sync refused: the relay is already past the event numbers this database uses, so it was probably '
      + 'restored from a backup. Run `memorix sync store device rotate`, sync, and then retire the previous device id',
    );
    this.name = 'SyncStaleReplicaError';
  }
}

/**
 * Cleanup replaces the newest event it removes with this marker. A device that
 * still needs removed events always finds it, including one running a release
 * without cleanup support, which rejects the unknown format.
 */
export function cleanupMarker(namespace: string, deviceId: string, sequence: number): object {
  return { formatVersion: 0, compacted: true, namespace, deviceId, sequence, entries: [] };
}

export function isCleanupMarker(batch: ChangeBatch | undefined): boolean {
  return (batch as { formatVersion?: unknown } | undefined)?.formatVersion === 0;
}

/** Why this replica must not continue with the events the relay still holds. */
export function findRefusal(origins: SyncRelayOrigin[], member: SyncMember): SyncRefusedError | undefined {
  const own = origins.find((origin) => origin.deviceId === member.deviceId);
  // Pull skips a device's own events, so a restored database would never get them back.
  if (own && own.last > member.sequence) return new SyncStaleReplicaError();
  // A push-only run reads nothing, so missing history does not matter to it.
  const { applied } = member;
  if (applied && origins.some((origin) => origin.compactedThrough > (applied[origin.deviceId] ?? 0))) {
    return new SyncHistoryGapError();
  }
  return undefined;
}

export function planCleanup({ devices, origins }: SyncRelayDevices): SyncCleanupPlan {
  const active = devices.filter((device) => !device.retired);
  const known = new Set(devices.map((device) => device.deviceId));
  const blockers: SyncCleanupBlocker[] = origins
    .filter((origin) => !known.has(origin.deviceId))
    .map((origin) => ({ reason: 'never-acknowledged', deviceId: origin.deviceId }));
  for (const { deviceId } of active.filter((device) => device.separateLock)) blockers.push({ reason: 'separate-lock', deviceId });
  // One device alone would empty the relay before a second one has joined.
  if (active.length < 2) blockers.push({ reason: 'too-few-devices' });

  const through: Record<string, number> = {};
  if (blockers.length === 0) {
    for (const origin of origins) {
      const cutoff = Math.min(...active.map((device) => device.applied[origin.deviceId] ?? 0));
      // The second condition finishes a cleanup that was interrupted.
      if (cutoff > origin.compactedThrough || origin.first < origin.compactedThrough) through[origin.deviceId] = cutoff;
    }
  }
  for (const device of active) {
    const waitingFor = origins
      .filter((origin) => (device.applied[origin.deviceId] ?? 0) < origin.last)
      .map((origin) => origin.deviceId);
    if (waitingFor.length > 0) blockers.push({ reason: 'behind', deviceId: device.deviceId, seenAt: device.seenAt, waitingFor });
  }
  return { through, blockers };
}

export interface SyncCleanupReport extends SyncCleanupPlan, SyncCompactReport {
  dryRun: boolean;
}

/** Remove what every participating device has acknowledged, or only preview it. */
export async function runCleanup(remote: SyncRemote, options: { dryRun: boolean }): Promise<SyncCleanupReport> {
  if (!remote.devices) throw new Error(`[memorix] the ${remote.kind} relay does not support acknowledged cleanup`);
  const plan = planCleanup(await remote.devices());
  const result = Object.keys(plan.through).length > 0
    ? await remote.compact(plan.through, { dryRun: options.dryRun, acknowledged: true })
    : { candidates: 0, deleted: 0 };
  return { ...plan, ...result, dryRun: options.dryRun };
}

export function describeBlocker(blocker: SyncCleanupBlocker): string {
  if (blocker.reason === 'too-few-devices') return 'fewer than two devices acknowledge what they applied';
  if (blocker.reason === 'never-acknowledged') {
    return `${blocker.deviceId} sent events but never acknowledged any; set MEMORIX_SYNC_CLEANUP there, or retire it if it is gone`;
  }
  if (blocker.reason === 'separate-lock') {
    return `${blocker.deviceId} does not verifiably share a lock with this process; a filesystem relay is only cleaned up `
      + 'when it is on a local disk, every device last synced on this machine since it started, and no file synchronization tool copies it';
  }
  return `${blocker.deviceId} has not acknowledged all events from ${blocker.waitingFor?.join(', ')} (last seen ${blocker.seenAt || 'never'})`;
}
