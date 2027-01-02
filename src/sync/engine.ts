/**
 * Sync engine — orchestrates push and pull against any `SyncRemote`.
 *
 * Local-first and off the hot path: the engine reads the local store, ships a
 * change journal, pulls remote batches, and applies them through the pure merge
 * policy. All identity/versioning lives in `sync_row_state`; the engine only
 * moves data between that state, the observation store, and the remote.
 */
import { isHookCapture } from '../memory/hook-captures.js';
import type { Observation } from '../types.js';
import { isCleanupMarker, SyncHistoryGapError, SyncStaleReplicaError } from './cleanup.js';
import { computeChanges, contentHash, nowIso } from './journal.js';
import { compareVersion, mergeOne } from './merge.js';
import {
  eligibleObservations, syncEligibility, isHeldCapture, isUnwantedCapture, NO_CAPTURES,
  type CaptureLevel, type CaptureSharing, type SyncScope,
} from './policy.js';
import { isSafeSyncDeviceId, sourceProjectIdFromSyncKey } from './namespace.js';
import { redactObservation, restoreOriginals } from './redact.js';
import type {
  ChangeBatch,
  SyncConflict,
  SyncDecision,
  SyncCursor,
  SyncPendingBatch,
  SyncRemote,
  SyncReport,
  SyncRowState,
} from './types.js';
import { createHash } from 'node:crypto';

/**
 * Everything the engine needs from the local side. The SQLite binding lives in
 * `store-port.ts`; tests supply an in-memory fake.
 */
export interface SyncStorePort {
  projectId(): string;
  scope(): SyncScope;
  /** Projects this device may exchange; undefined means no restriction. */
  allowedProjects?(): ReadonlySet<string> | undefined;
  /** Automatic captures this device exchanges; undefined means none. */
  captures?(): CaptureSharing;
  namespace(): string;
  /** Stable device id for this replica. */
  deviceId(): string;
  /** Refuse writes when this data directory was copied to another machine. */
  assertCanPublish(): void;
  /** Rotate a cloned installation onto a new device identity. */
  rotateDevice(): string;
  /** Current local cursor for this project/remote namespace. */
  loadCursor(): Promise<SyncCursor>;
  saveCursor(cursor: SyncCursor): Promise<void>;
  /** Current project observations only. */
  loadAll(): Promise<Observation[]>;
  /** Recorded sync state, keyed by syncKey. */
  loadState(): Promise<Map<string, SyncRowState>>;
  /** Upsert sync-state rows. */
  saveState(rows: SyncRowState[]): Promise<void>;
  /** Reserve and return a fresh local observation id (for imports). */
  allocateId(): Promise<number>;
  /** Insert an imported observation and its sync state atomically. */
  applyInsert(row: Observation, state: SyncRowState): Promise<void>;
  /** Update an existing observation and its sync state atomically. */
  applyUpdate(row: Observation, state: SyncRowState, expectedLocal?: Observation): Promise<void>;
  /** Remove an observation and persist its tombstone state atomically. */
  applyRemove(id: number, state: SyncRowState): Promise<void>;
  getById(id: number): Promise<Observation | undefined>;
  recordConflict(conflict: SyncConflict): Promise<void>;
  loadPendingBatches(): Promise<SyncPendingBatch[]>;
  enqueueBatch(pending: SyncPendingBatch): Promise<void>;
  markBatchShipped(sequence: number): Promise<void>;
  /** Next monotonic batch sequence for this device. */
  nextSequence(): Promise<number>;
  /** Newest sequence handed out so far, without reserving one. */
  lastSequence(): Promise<number>;
}

export class UnshippedLocalChangeError extends Error {
  constructor() {
    super('[memorix] pull paused to protect an unshipped local change');
    this.name = 'UnshippedLocalChangeError';
  }
}

const PULL_PAGE_SIZE = 100;
const MAX_BATCH_BYTES = 750_000;

export interface RunOptions {
  deviceId: string;
  dryRun: boolean;
  /** When false, only pull (no local changes shipped). */
  push: boolean;
  /** When false, only push (no remote changes applied). */
  pull: boolean;
  /** Tell the relay what this device has applied, for acknowledged cleanup. */
  acknowledge?: boolean;
}

export async function runSync(
  store: SyncStorePort,
  remote: SyncRemote,
  opts: RunOptions,
): Promise<SyncReport> {
  const report: SyncReport = {
    remote: remote.kind,
    namespace: remote.namespace,
    projectId: store.projectId(),
    scope: store.scope(),
    deviceId: opts.deviceId,
    pushed: 0,
    pulledBatches: 0,
    applied: 0,
    skipped: 0,
    tombstoned: 0,
    eligible: 0,
    excluded: 0,
    redacted: 0,
    withheld: 0,
    capturesSkipped: 0,
    conflicts: 0,
    pending: 0,
    dryRun: opts.dryRun,
    decisions: [],
  };

  const allowed = store.allowedProjects?.();
  const captures = store.captures?.() ?? NO_CAPTURES;

  if (remote.namespace !== store.namespace()) {
    throw new Error('[memorix] sync refused: store and remote namespaces do not match');
  }
  if (store.deviceId() !== opts.deviceId) {
    throw new Error('[memorix] sync refused: requested device does not match the local replica identity');
  }
  try {
    // Check the local replica before a remote init can create a branch, table,
    // or bucket prefix. A copied data directory must not gain write access by
    // merely starting a sync run.
    if (opts.push && !opts.dryRun) store.assertCanPublish();
    if (opts.acknowledge && !remote.join) {
      throw new Error(`[memorix] the ${remote.kind} relay does not support MEMORIX_SYNC_CLEANUP`);
    }
    const record = opts.pull && !opts.dryRun;
    // A copied data directory must not acknowledge in the name of the original.
    if (opts.acknowledge && record) store.assertCanPublish();
    await remote.init({ create: opts.push && !opts.dryRun });
    if (opts.acknowledge) {
      // Only the cursor committed by earlier runs is acknowledged. A crash can
      // therefore delay an acknowledgement but never send one too early.
      const applied = opts.pull ? (await store.loadCursor()).applied : undefined;
      const queued = await store.loadPendingBatches();
      // A queued batch may be sent again, so the relay has to keep its first copy.
      if (applied?.[opts.deviceId] !== undefined && queued.length > 0) {
        applied[opts.deviceId] = Math.min(applied[opts.deviceId], ...queued.map(({ batch }) => batch.sequence - 1));
      }
      await remote.join!({ deviceId: opts.deviceId, applied, sequence: await store.lastSequence(), record });
    }

    // ── Push ──────────────────────────────────────────────────────────
    if (opts.push) {
      let pending = await store.loadPendingBatches();
      report.pending = pending.length;
      if (!opts.dryRun && await replaceUnredactedBatches(store, pending, opts.deviceId)) {
        pending = await store.loadPendingBatches();
      }
      if (!opts.dryRun) {
        for (const pendingBatch of pending) {
          validateBatches([pendingBatch.batch], store.projectId(), remote.namespace, store.scope());
          if (pendingBatch.batch.deviceId !== opts.deviceId) {
            throw new Error('[memorix] sync outbox rejected: batch belongs to another device');
          }
          if (
            !pendingBatch.batch.entries.every((entry) => isAllowedEntry(entry, allowed)
              && (!entry.row || entry.row.sourceDetail !== 'hook'
                || (isHookCapture(entry.row) && !isHeldCapture(entry.row, captures, Date.now()))))
            || await holdsUnshareableRow(store, pendingBatch, allowed, captures)
          ) {
            await withdrawBatch(store, pendingBatch);
            continue;
          }
          await remote.push(pendingBatch.batch);
          await store.saveState(pendingBatch.states);
          await store.markBatchShipped(pendingBatch.batch.sequence);
          report.pushed += pendingBatch.batch.entries.length;
        }
        report.pending = 0;
      }
      const current = await store.loadAll();
      const now = Date.now();
      const heldCaptures = new Set(current.filter((row) => isHeldCapture(row, captures, now)).map((row) => row.id));
      const shareable = current.filter((row) => !heldCaptures.has(row.id) && (!allowed || allowed.has(row.projectId)));
      const filtered = eligibleObservations(shareable, store.projectId(), store.scope(), captures.level);
      report.eligible = filtered.eligible.length;
      report.excluded = filtered.excluded + current.length - shareable.length;
      report.redacted = filtered.eligible.filter((row) => redactObservation(row) !== row).length;
      const state = await store.loadState();
      if (allowed) {
        // Without this, rows of a project that is not allowed would look
        // deleted and be shipped as tombstones.
        const hidden = new Set(current.filter((row) => !allowed.has(row.projectId)).map((row) => row.id));
        for (const [syncKey, row] of state) {
          if (!isAllowedKey(syncKey, allowed) || (row.obsId != null && hidden.has(row.obsId))) state.delete(syncKey);
        }
      }
      // The same applies to captures that were sent earlier but are held back now.
      for (const [syncKey, row] of state) {
        if (row.obsId != null && heldCaptures.has(row.obsId)) state.delete(syncKey);
      }
      const changes = computeChanges({
        current: filtered.eligible,
        state,
        deviceId: opts.deviceId,
        projectId: store.projectId(),
      });
      if (changes.length > 0) {
        const chunks = chunkChanges(changes, {
          formatVersion: 3,
          namespace: remote.namespace,
          projectId: store.projectId(),
          deviceId: opts.deviceId,
          sequence: 0,
          producedAt: nowIso(),
          entries: [],
        });
        for (const chunk of chunks) {
          const sequence = opts.dryRun ? 0 : await store.nextSequence();
          const batch: ChangeBatch = {
            formatVersion: 3,
            namespace: remote.namespace,
            projectId: store.projectId(),
            deviceId: opts.deviceId,
            sequence,
            producedAt: nowIso(),
            entries: chunk.map((c) => c.entry),
          };
          if (!opts.dryRun) validateBatches([batch], store.projectId(), remote.namespace, store.scope());
          report.pushed += chunk.length;
          if (!opts.dryRun) {
            const states = chunk.map((c) => ({ ...c.nextState, shippedSeq: sequence }));
            await store.enqueueBatch({ batch, states });
            await remote.push(batch);
            await store.saveState(states);
            await store.markBatchShipped(sequence);
          }
        }
      }
    }

    // ── Pull ──────────────────────────────────────────────────────────
    if (opts.pull) {
      const cursor = await store.loadCursor();
      const state = await store.loadState();
      const pullSince = { ...cursor.applied };
      const unsent = new Map(opts.acknowledge
        ? (await store.loadPendingBatches()).map(({ batch }) => [batch.sequence, batch] as const)
        : []);
      let pageToken: string | undefined;
      let hasMore = true;
      while (hasMore) {
        // Keep the baseline fixed for every page. Adapters use pageToken to
        // advance through one logical pull; passing the mutating cursor here
        // can skip later rows after page one.
        const page = await remote.pull(pullSince, PULL_PAGE_SIZE, pageToken);
        if (page.batches.some(isCleanupMarker)) throw new SyncHistoryGapError();
        report.pulledBatches += page.batches.length;
        validateBatches(page.batches, store.projectId(), remote.namespace, store.scope());

        for (const batch of page.batches) {
          if (batch.deviceId === opts.deviceId) {
            // A restored database can reuse a number for a different event.
            // Skipping the relay's event here would lose it for good.
            const queued = unsent.get(batch.sequence);
            if (queued && JSON.stringify(queued) !== JSON.stringify(batch)) throw new SyncStaleReplicaError();
            cursor.applied[batch.deviceId] = Math.max(cursor.applied[batch.deviceId] ?? 0, batch.sequence);
            continue;
          }
          for (const entry of batch.entries) {
            if (!isAllowedEntry(entry, allowed)) {
              report.withheld++;
              continue;
            }
            if (isUnwantedEntry(entry, captures.level)) {
              report.capturesSkipped++;
              continue;
            }
            const local = state.get(entry.syncKey);
            const incomingHash = entry.row ? contentHash(entry.row) : '';
            if (entry.contentHash !== incomingHash) {
              throw new Error('[memorix] sync batch rejected: content hash mismatch');
            }
            if (
              local
              && compareVersion(entry.version, { revision: local.revision, writer: local.writer }) === 0
              && local.contentHash !== incomingHash
            ) {
              throw new Error('[memorix] sync batch rejected: same version has different content');
            }
            const { decision, action } = mergeOne({ incoming: entry, local, incomingHash });
            recordDecision(report, decision);
            const concurrent = local !== undefined
              && entry.version.revision === local.revision
              && entry.version.writer !== local.writer;
            if (local && concurrent) {
              const currentRow = local.obsId == null ? undefined : await store.getById(local.obsId);
              if (opts.dryRun) report.conflicts++;
              else await recordConflict(store, report, local, entry, action.type === 'noop' ? entry.row : currentRow, 'concurrent versions shared the same logical revision');
            }
            if (opts.dryRun || action.type === 'noop') {
              if (!opts.dryRun && action.type === 'noop' && decision.outcome === 'apply') {
                const next: SyncRowState = {
                  projectId: store.projectId(),
                  syncKey: entry.syncKey,
                  obsId: null,
                  revision: entry.version.revision,
                  writer: entry.version.writer,
                  kind: 'tombstone',
                  contentHash: '',
                  shippedSeq: local?.shippedSeq ?? 0,
                };
                state.set(entry.syncKey, next);
                await store.saveState([next]);
              }
              continue;
            }

            let next: SyncRowState;
            if (action.type === 'insert') {
              const newId = await store.allocateId();
              const row = { ...entry.row!, id: newId };
              next = { projectId: store.projectId(), syncKey: entry.syncKey, obsId: newId, revision: action.version.revision, writer: action.version.writer, kind: 'upsert', contentHash: action.contentHash, shippedSeq: local?.shippedSeq ?? 0 };
              await store.applyInsert(row, next);
            } else if (action.type === 'update') {
              const currentRow = await store.getById(action.obsId);
              const restored = currentRow
                ? restoreOriginals(entry.row!, currentRow)
                : { row: entry.row!, lostOriginal: false };
              // A concurrent conflict has already kept the local row above.
              if (local && restored.lostOriginal && !concurrent) {
                await recordConflict(store, report, local, entry, currentRow, 'incoming version replaced local text that was only shared redacted');
              }
              const row = { ...restored.row, id: action.obsId };
              next = { projectId: store.projectId(), syncKey: entry.syncKey, obsId: action.obsId, revision: action.version.revision, writer: action.version.writer, kind: 'upsert', contentHash: action.contentHash, shippedSeq: local?.shippedSeq ?? 0 };
              await store.applyUpdate(row, next, currentRow);
            } else {
              next = { projectId: store.projectId(), syncKey: entry.syncKey, obsId: null, revision: action.version.revision, writer: action.version.writer, kind: 'tombstone', contentHash: '', shippedSeq: local?.shippedSeq ?? 0 };
              await store.applyRemove(action.obsId, next);
            }
            state.set(entry.syncKey, next);
            await store.saveState([next]);
          }
          cursor.applied[batch.deviceId] = Math.max(cursor.applied[batch.deviceId] ?? 0, batch.sequence);
        }
        hasMore = page.hasMore;
        pageToken = page.nextPageToken;
        if (!opts.dryRun && page.batches.length > 0) await store.saveCursor(cursor);
        if (page.batches.length === 0 && !page.nextPageToken) hasMore = false;
        if (hasMore && !page.nextPageToken) throw new Error('[memorix] sync remote returned an unpaged continuation');
      }
    }
    return report;
  } finally {
    await remote.close();
  }
}

function isAllowedKey(syncKey: string, allowed: ReadonlySet<string> | undefined): boolean {
  if (!allowed) return true;
  const projectId = sourceProjectIdFromSyncKey(syncKey);
  return projectId !== undefined && allowed.has(projectId);
}

function isAllowedEntry(entry: ChangeBatch['entries'][number], allowed: ReadonlySet<string> | undefined): boolean {
  if (!allowed) return true;
  return isAllowedKey(entry.syncKey, allowed) && (!entry.row || allowed.has(entry.row.projectId));
}

/** True when a queued note was deleted or may no longer be shared since it was queued. */
async function holdsUnshareableRow(
  store: SyncStorePort,
  pending: SyncPendingBatch,
  allowed: ReadonlySet<string> | undefined,
  captures: CaptureSharing,
): Promise<boolean> {
  for (const state of pending.states) {
    if (state.kind !== 'upsert' || state.obsId == null) continue;
    const row = await store.getById(state.obsId);
    if (!row || (allowed && !allowed.has(row.projectId))) return true;
    if (row.sourceDetail === 'hook' && (!isHookCapture(row) || isHeldCapture(row, captures, Date.now()))) return true;
    if (!syncEligibility(row, store.projectId(), store.scope(), captures.level).eligible) return true;
  }
  return false;
}

function isUnwantedEntry(entry: ChangeBatch['entries'][number], level: CaptureLevel): boolean {
  return entry.row !== undefined && isUnwantedCapture(entry.row, level);
}

/**
 * Drop a queued batch that holds a project or capture no longer allowed. The
 * relay may already have it, so its versions stay used; the empty hash marks
 * the rows as changed and the next push ships them under a newer version.
 */
async function withdrawBatch(store: SyncStorePort, pending: SyncPendingBatch): Promise<void> {
  const state = await store.loadState();
  await store.saveState(pending.states.map((next) => ({
    // A deletion is detected from the live state it replaces, so keep that.
    ...(next.kind === 'tombstone' ? state.get(next.syncKey) ?? next : next),
    revision: next.revision,
    writer: next.writer,
    contentHash: '',
  })));
  await store.markBatchShipped(pending.batch.sequence);
}

function validateBatches(batches: ChangeBatch[], projectId: string, namespace: string, scope: SyncScope = 'project'): void {
  for (const batch of batches) {
    if (batch.formatVersion !== 3 || batch.projectId !== projectId || batch.namespace !== namespace) {
      throw new Error('[memorix] sync batch rejected: wrong format, project, or remote namespace');
    }
    if (
      !isSafeSyncDeviceId(batch.deviceId)
      || !Number.isSafeInteger(batch.sequence)
      || batch.sequence < 1
      || !Array.isArray(batch.entries)
      || Buffer.byteLength(JSON.stringify(batch), 'utf8') > MAX_BATCH_BYTES
    ) {
      throw new Error('[memorix] sync batch rejected: malformed envelope');
    }
    for (const entry of batch.entries) {
      if (
        !entry.syncKey
        || (entry.kind !== 'upsert' && entry.kind !== 'tombstone')
        || !entry.version
        || !Number.isSafeInteger(entry.version.revision)
        || entry.version.revision < 1
        || !entry.version.writer
        || typeof entry.contentHash !== 'string'
        || (entry.kind === 'tombstone' && (entry.row !== undefined || entry.contentHash !== ''))
        || (entry.kind === 'upsert' && (!/^[a-f0-9]{64}$/.test(entry.contentHash) || entry.row === undefined))
      ) {
        throw new Error('[memorix] sync batch rejected: malformed change entry');
      }
      if (
        entry.kind === 'upsert'
        && (!Number.isSafeInteger(entry.row!.id) || entry.row!.id < 1 || !eligibleObservations([entry.row!], projectId, scope, 'all').eligible.length)
      ) {
        throw new Error('[memorix] sync batch rejected: ineligible observation payload');
      }
      const incomingHash = entry.row ? contentHash(entry.row) : '';
      if (entry.contentHash !== incomingHash) {
        throw new Error('[memorix] sync batch rejected: content hash mismatch');
      }
    }
  }
}

/** Split changes so that each batch fits the relay limit together with its envelope. */
function chunkChanges<T extends { entry: ChangeBatch['entries'][number] }>(changes: T[], envelope: ChangeBatch): T[][] {
  const envelopeBytes = Buffer.byteLength(
    JSON.stringify({ ...envelope, sequence: Number.MAX_SAFE_INTEGER, entries: [] }),
    'utf8',
  );
  const chunks: T[][] = [];
  let current: T[] = [];
  let currentBytes = envelopeBytes;
  for (const change of changes) {
    const bytes = Buffer.byteLength(JSON.stringify(change.entry), 'utf8') + 1;
    if (envelopeBytes + bytes > MAX_BATCH_BYTES) throw new Error('[memorix] one sync event is too large for the relay');
    if (current.length > 0 && currentBytes + bytes > MAX_BATCH_BYTES) {
      chunks.push(current);
      current = [];
      currentBytes = envelopeBytes;
    }
    current.push(change);
    currentBytes += bytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Batches queued before redaction existed may still hold credentials. They may
 * also have reached the relay already, so their replacement gets a new sequence
 * and newer row versions instead of changing the payload of an existing one.
 */
async function replaceUnredactedBatches(
  store: SyncStorePort,
  pending: SyncPendingBatch[],
  deviceId: string,
): Promise<boolean> {
  let replaced = false;
  for (const { batch, states } of pending) {
    if (batch.deviceId !== deviceId) continue; // rejected by the push loop
    if (!batch.entries.some((entry) => entry.row && redactObservation(entry.row) !== entry.row)) continue;
    const stateByKey = new Map(states.map((state) => [state.syncKey, state]));
    const changes = batch.entries.map((entry) => {
      const row = entry.row && redactObservation(entry.row);
      const version = { ...entry.version, revision: entry.version.revision + 1 };
      const hash = row ? contentHash(row) : '';
      const state = stateByKey.get(entry.syncKey);
      return {
        entry: { ...entry, version, contentHash: hash, ...(row ? { row } : {}) },
        state: state && { ...state, revision: version.revision, contentHash: hash },
      };
    });
    for (const chunk of chunkChanges(changes, batch)) {
      const sequence = await store.nextSequence();
      await store.enqueueBatch({
        batch: { ...batch, sequence, producedAt: nowIso(), entries: chunk.map((change) => change.entry) },
        states: chunk.flatMap(({ state }) => (state ? [{ ...state, shippedSeq: sequence }] : [])),
      });
    }
    // Drop the original last: an interruption repeats the replacement with
    // identical row versions instead of losing it.
    await store.markBatchShipped(batch.sequence);
    replaced = true;
  }
  return replaced;
}

async function recordConflict(
  store: SyncStorePort,
  report: SyncReport,
  local: SyncRowState,
  incoming: ChangeBatch['entries'][number],
  localRow: Observation | undefined,
  reason: string,
): Promise<void> {
  const incomingWins = compareVersion(incoming.version, { revision: local.revision, writer: local.writer }) > 0;
  const loser = incomingWins ? { revision: local.revision, writer: local.writer } : incoming.version;
  const loserRow = incomingWins ? localRow : incoming.row;
  const id = createHash('sha256')
    .update(`${store.projectId()}|${incoming.syncKey}|${local.revision}|${local.writer}|${incoming.version.revision}|${incoming.version.writer}`)
    .digest('hex');
  await store.recordConflict({
    id,
    projectId: store.projectId(),
    syncKey: incoming.syncKey,
    winner: incomingWins ? incoming.version : { revision: local.revision, writer: local.writer },
    loser,
    loserKind: incomingWins ? local.kind : incoming.kind,
    loserRow,
    createdAt: nowIso(),
    reason,
  });
  report.conflicts++;
}

function recordDecision(report: SyncReport, decision: SyncDecision): void {
  report.decisions.push(decision);
  if (decision.outcome === 'apply') {
    if (decision.kind === 'tombstone') report.tombstoned++;
    else report.applied++;
  } else {
    report.skipped++;
  }
}
