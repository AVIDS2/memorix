import { createDeviceMemoryAnchor, type MemoryAnchor } from '../core/memory-anchor.js';
import type { ExecutionOutcome, Observation, SpatialContext } from '../types.js';
import type { ObservationStore } from '../store/obs-store.js';
import { canReadObservation } from './visibility.js';

export interface DeviceStateQuery {
  entityName: string;
  frameId: string;
  calibrationId: string;
  fixtureId?: string;
  asOf?: string;
}

export type DeviceState =
  | { status: 'reobserve'; reason: 'missing' | 'conflict' | 'invalid-event' | 'expired'
      | 'frame-changed' | 'calibration-changed' | 'fixture-changed' | 'not-visible' | 'unsuccessful' }
  | { status: 'observed'; observationId: number; validFrom: string; frameId: string; calibrationId: string;
      fixtureId?: string; location?: string; pose?: SpatialContext['pose']; correctedBy?: string };

function identifier(value: unknown): value is string {
  return typeof value === 'string' && !!value && value === value.trim();
}

// Device clocks must provide UTC with at most millisecond precision. Date.parse
// alone accepts local time and silently normalizes e.g. February 30.
function instant(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/.test(value)) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(value.slice(0, -1)) ? ms : NaN;
}

type DeviceEvent = {
  spatialContext?: SpatialContext;
  executionOutcome?: ExecutionOutcome;
  validFrom?: string;
  validUntil?: string;
  topicKey?: string;
};

function invalidField(event: DeviceEvent): string | undefined {
  const spatial = event.spatialContext;
  if (event.topicKey) return 'topicKey';
  if (!Number.isFinite(instant(event.validFrom))) return 'validFrom';
  if (event.validUntil !== undefined && !(instant(event.validUntil) > instant(event.validFrom))) return 'validUntil';
  if (!identifier(spatial?.frameId)) return 'frameId';
  if (!identifier(spatial?.calibrationId)) return 'calibrationId';
  if (spatial.fixtureId !== undefined && !identifier(spatial.fixtureId)) return 'fixtureId';
  if (typeof spatial.visible !== 'boolean') return 'visible';
  if (spatial.location !== undefined && !identifier(spatial.location)) return 'location';
  const pose = spatial.pose;
  if (pose !== undefined && (!pose || ![pose.x, pose.y, pose.z].every(Number.isFinite)
    || (pose.yaw !== undefined && !Number.isFinite(pose.yaw)))) return 'pose';
  if (spatial.visible && !spatial.location && !pose) return 'location or pose';
  const outcome = event.executionOutcome;
  if (outcome !== undefined && !['success', 'failure', 'partial', 'human_corrected'].includes(outcome?.status)) return 'status';
  if (outcome?.status === 'human_corrected' && !identifier(outcome.correctedBy)) return 'correctedBy';
}

/** Calibrated frames opt into append-only event semantics. Other memories keep their existing contract. */
export function validateDeviceEvent(event: DeviceEvent): void {
  if (event.spatialContext?.calibrationId === undefined) return;
  const field = invalidField(event);
  if (field) throw new Error(`Invalid device event field: ${field}`);
}

export function readDeviceState(
  store: ObservationStore, anchor: MemoryAnchor, query: DeviceStateQuery,
): DeviceState {
  if (anchor.kind !== 'device' || !anchor.deviceId || !anchor.environmentId) {
    throw new Error('Device state requires deviceId and environmentId.');
  }
  if (createDeviceMemoryAnchor({ deviceId: anchor.deviceId, environmentId: anchor.environmentId }).id !== anchor.id) {
    throw new Error('Device anchor does not match its scope.');
  }
  for (const key of ['entityName', 'frameId', 'calibrationId'] as const) {
    if (!identifier(query[key])) throw new Error(`Device state requires ${key}.`);
  }
  if (query.fixtureId !== undefined && !identifier(query.fixtureId)) throw new Error('Invalid fixtureId.');
  const asOf = query.asOf === undefined ? Date.now() : instant(query.asOf);
  if (!Number.isFinite(asOf)) throw new Error('Invalid asOf time.');
  if (!store.visitSpatialEvents) throw new Error('Device state requires SQLite.');

  // Select before checking compatibility. Filtering first would resurrect a
  // stale pose after a calibration change, expiration or loss of visibility.
  let latest: Observation | undefined;
  let time = -Infinity;
  let conflict = false;
  let invalidTime = false;
  store.visitSpatialEvents(anchor.id, query.entityName, row => {
    if (!canReadObservation(row, { projectId: anchor.id })) return;
    const from = instant(row.validFrom ?? row.createdAt);
    if (!Number.isFinite(from)) { invalidTime = true; return; }
    if (from > asOf || from < time) return;
    if (from === time) {
      const human = row.executionOutcome?.status === 'human_corrected';
      const previousHuman = latest?.executionOutcome?.status === 'human_corrected';
      if (human === previousHuman) { conflict = true; return; }
      if (!human) return;
    }
    latest = row;
    time = from;
    conflict = false;
  });
  if (invalidTime) return { status: 'reobserve', reason: 'invalid-event' };
  if (conflict) return { status: 'reobserve', reason: 'conflict' };
  if (!latest || latest.status === 'archived') return { status: 'reobserve', reason: 'missing' };
  if (invalidField(latest)) return { status: 'reobserve', reason: 'invalid-event' };
  if (latest.validUntil ? instant(latest.validUntil) <= asOf : latest.status !== 'active') {
    return { status: 'reobserve', reason: 'expired' };
  }
  const spatial = latest.spatialContext!;
  if (spatial.frameId !== query.frameId) return { status: 'reobserve', reason: 'frame-changed' };
  if (spatial.calibrationId !== query.calibrationId) return { status: 'reobserve', reason: 'calibration-changed' };
  if (spatial.fixtureId !== query.fixtureId) return { status: 'reobserve', reason: 'fixture-changed' };
  if (!spatial.visible) return { status: 'reobserve', reason: 'not-visible' };
  const outcome = latest.executionOutcome;
  if (outcome?.status === 'failure' || outcome?.status === 'partial') {
    return { status: 'reobserve', reason: 'unsuccessful' };
  }
  const pose = spatial.pose;
  return {
    status: 'observed', observationId: latest.id, validFrom: latest.validFrom!,
    frameId: query.frameId, calibrationId: query.calibrationId,
    ...(query.fixtureId ? { fixtureId: query.fixtureId } : {}),
    ...(spatial.location ? { location: spatial.location } : {}),
    ...(pose ? { pose: { x: pose.x, y: pose.y, z: pose.z, ...(pose.yaw !== undefined ? { yaw: pose.yaw } : {}) } } : {}),
    ...(outcome?.status === 'human_corrected' ? { correctedBy: outcome.correctedBy } : {}),
  };
}
