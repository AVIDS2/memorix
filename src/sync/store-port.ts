/**
 * Binds the sync engine's `SyncStorePort` to the real Memorix store: the
 * canonical `ObservationStore` for rows, plus the additive `sync_row_state` /
 * `sync_meta` tables (created here, never altering `observations`).
 *
 * This is the only place the engine touches persistence in production.
 */
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { isHookCapture } from '../memory/hook-captures.js';
import type { Observation } from '../types.js';
import type { ObservationStore } from '../store/obs-store.js';
import { getDatabase } from '../store/sqlite-db.js';
import { redactObservation } from './redact.js';
import { contentHash, CREATE_SYNC_TABLES } from './journal.js';
import { sourceProjectIdFromSyncKey, syncNamespace, userSyncNamespace, USER_SYNC_SCOPE_ID } from './namespace.js';
import { UnshippedLocalChangeError, type SyncStorePort } from './engine.js';
import type { SyncConflict, SyncCursor, SyncPendingBatch, SyncRowState } from './types.js';
import { allowedSyncProjects, captureSharing, type SyncScope } from './policy.js';

const SEQ_KEY = 'local_sequence';
const DEVICE_KEY = 'device_id';
const FINGERPRINT_KEY = 'device_fingerprint';
const LEGACY_PROJECT_ID = '';
/** Automatic cleanup costs relay requests, so it does not run on every sync. */
const CLEANUP_INTERVAL_MS = 6 * 3_600_000;

export interface SqliteSyncStore extends SyncStorePort {
  /** Stable device id for this store (generated once, persisted in sync_meta). */
  deviceId(): string;
  /** True at most once per interval; records that this device cleans up now. */
  claimCleanup(now?: number): boolean;
}

export function createSqliteSyncStore(
  dataDir: string,
  store: ObservationStore,
  projectId: string,
  options: { scope?: SyncScope } = {},
): SqliteSyncStore {
  const db = getDatabase(dataDir);
  const scope: SyncScope = options.scope ?? 'project';
  const scopeId = scope === 'user' ? USER_SYNC_SCOPE_ID : projectId;
  const allowedProjects = allowedSyncProjects();
  const captures = captureSharing();
  ensureSyncSchema(db, scope === 'user' ? LEGACY_PROJECT_ID : projectId);
  const getMeta = db.prepare('SELECT value FROM sync_meta WHERE key = ?');
  const setMeta = db.prepare('INSERT OR REPLACE INTO sync_meta (key, value) VALUES (?, ?)');
  const selState = db.prepare('SELECT projectId, syncKey, obsId, revision, writer, kind, contentHash, shippedSeq FROM sync_row_state WHERE projectId = ?');
  const getState = db.prepare('SELECT obsId, kind, contentHash FROM sync_row_state WHERE projectId = ? AND syncKey = ?');
  const upState = db.prepare(
    `INSERT INTO sync_row_state (projectId, syncKey, obsId, revision, writer, kind, contentHash, shippedSeq)
     VALUES (@projectId, @syncKey, @obsId, @revision, @writer, @kind, @contentHash, @shippedSeq)
     ON CONFLICT(projectId, syncKey) DO UPDATE SET
       obsId = excluded.obsId,
       revision = excluded.revision,
       writer = excluded.writer,
       kind = excluded.kind,
       contentHash = excluded.contentHash,
       shippedSeq = excluded.shippedSeq`,
  );
  const insertConflict = db.prepare(
    `INSERT OR IGNORE INTO sync_conflicts (id, projectId, syncKey, winnerJson, loserJson, createdAt, reason)
     VALUES (@id, @projectId, @syncKey, @winnerJson, @loserJson, @createdAt, @reason)`,
  );
  const selPending = db.prepare(
    `SELECT batchJson, statesJson FROM sync_outbox
     WHERE projectId = ? AND namespace = ? AND deviceId = ? ORDER BY sequence ASC`,
  );
  const insertPending = db.prepare(
    `INSERT OR IGNORE INTO sync_outbox
     (projectId, namespace, deviceId, sequence, batchJson, statesJson, createdAt)
     VALUES (@projectId, @namespace, @deviceId, @sequence, @batchJson, @statesJson, @createdAt)`,
  );
  const deletePending = db.prepare(
    `DELETE FROM sync_outbox WHERE projectId = ? AND namespace = ? AND deviceId = ? AND sequence = ?`,
  );
  const pendingForDevice = db.prepare(
    `SELECT projectId, namespace, sequence, batchJson
     FROM sync_outbox WHERE deviceId = ? ORDER BY projectId, namespace, sequence`,
  );
  const rewritePendingDevice = db.prepare(
    `UPDATE sync_outbox
        SET deviceId = ?, batchJson = ?
      WHERE projectId = ? AND namespace = ? AND deviceId = ? AND sequence = ?`,
  );

  // Run inside the same write transaction as the remote update/delete.
  // A content change or a missing row can be a local edit made after the push
  // scan (or on a pull-only replica). Never discard it or advance its cursor.
  function protectLocalChange(existing: Observation | undefined, incoming: SyncRowState): void {
    const prior = getState.get(incoming.projectId, incoming.syncKey) as Pick<SyncRowState, 'obsId' | 'kind' | 'contentHash'> | undefined;
    if (!prior || prior.kind !== 'upsert' || prior.obsId == null) return;
    if (!existing && incoming.kind === 'tombstone') return; // Both sides deleted it.
    if (!existing) throw new UnshippedLocalChangeError();
    if (isHookCapture(existing) && existing.status !== 'active') {
      // Retiring a capture is never shipped, so it is not an unshipped edit.
      // Compare the row as it was exchanged; nothing else edits a capture.
      const { validUntil: _validUntil, updatedAt: _updatedAt, ...exchanged } = existing;
      existing = { ...exchanged, status: 'active' };
    }
    const hash = contentHash(existing);
    if (hash === prior.contentHash || hash === incoming.contentHash) return;
    // New journals fingerprint the transmitted copy. Older entries can still
    // have the raw hash, which is why the exact comparison above comes first.
    const shared = redactObservation(existing);
    if (shared !== existing && contentHash(shared) === prior.contentHash) return;
    throw new UnshippedLocalChangeError();
  }

  const namespace = scope === 'user' ? userSyncNamespace() : syncNamespace(projectId);
  const deviceFingerprint = process.env.MEMORIX_SYNC_DEVICE_FINGERPRINT?.trim()
    || `${process.platform}|${os.hostname()}|${os.homedir()}`;

  function ensureDevice(): string {
    const row = getMeta.get(DEVICE_KEY) as { value: string } | undefined;
    if (row?.value) return row.value;
    const id = `dev_${randomUUID().replaceAll('-', '')}`;
    setMeta.run(DEVICE_KEY, id);
    setMeta.run(FINGERPRINT_KEY, deviceFingerprint);
    return id;
  }

  function assertCanPublish(): void {
    const device = getMeta.get(DEVICE_KEY) as { value: string } | undefined;
    if (!device?.value) {
      ensureDevice();
      return;
    }
    const row = getMeta.get(FINGERPRINT_KEY) as { value: string } | undefined;
    if (!row?.value) throw new Error('[memorix] sync device identity is unknown; run `memorix sync store device rotate` before publishing');
    if (row?.value && row.value !== deviceFingerprint) {
      throw new Error(
        '[memorix] sync device clone detected; run `memorix sync store device rotate` before publishing from this data directory',
      );
    }
  }

  function cursorKey(): string {
    // Captures skipped at one level must still arrive when it is raised later.
    const suffix = captures.level === 'off' ? '' : `:captures-${captures.level}`;
    if (!allowedProjects) return `cursor:${namespace}${suffix}`;
    // A cursor only covers the projects it was read with. Each list gets its
    // own, so a project allowed later is read from the start of the relay.
    const list = createHash('sha256').update(JSON.stringify([...allowedProjects].sort())).digest('hex');
    return `cursor:${namespace}:${list}${suffix}`;
  }

  return {
    projectId: () => scopeId,
    scope: () => scope,
    allowedProjects: () => allowedProjects,
    captures: () => captures,
    namespace: () => namespace,
    deviceId: ensureDevice,
    assertCanPublish,
    rotateDevice: () => {
      const previous = ensureDevice();
      const id = `dev_${randomUUID().replaceAll('-', '')}`;
      const pending = pendingForDevice.all(previous) as Array<{
        projectId: string;
        namespace: string;
        sequence: number;
        batchJson: string;
      }>;
      const rotate = db.transaction(() => {
        setMeta.run(DEVICE_KEY, id);
        setMeta.run(FINGERPRINT_KEY, deviceFingerprint);
        // Pending batches were created before the clone was detected. Keep
        // them and move their transport identity to the new replica; deleting
        // them here would silently lose successfully recorded local memory.
        for (const item of pending) {
          const batch = JSON.parse(item.batchJson) as { deviceId?: string } & Record<string, unknown>;
          rewritePendingDevice.run(
            id,
            JSON.stringify({ ...batch, deviceId: id }),
            item.projectId,
            item.namespace,
            previous,
            item.sequence,
          );
        }
      });
      rotate();
      return id;
    },

    async loadCursor(): Promise<SyncCursor> {
      const row = getMeta.get(cursorKey()) as { value: string } | undefined;
      if (!row) return { applied: {} };
      try {
        const value = JSON.parse(row.value) as SyncCursor;
        return value && typeof value.applied === 'object' ? value : { applied: {} };
      } catch {
        return { applied: {} };
      }
    },

    async saveCursor(cursor: SyncCursor): Promise<void> {
      setMeta.run(cursorKey(), JSON.stringify(cursor));
    },

    async loadPendingBatches(): Promise<SyncPendingBatch[]> {
      return (selPending.all(scopeId, namespace, ensureDevice()) as Array<{ batchJson: string; statesJson: string }>).map((row) => ({
        batch: JSON.parse(row.batchJson),
        states: JSON.parse(row.statesJson),
      } as SyncPendingBatch));
    },

    async enqueueBatch(pending: SyncPendingBatch): Promise<void> {
      insertPending.run({
        projectId: scopeId,
        namespace,
        deviceId: pending.batch.deviceId,
        sequence: pending.batch.sequence,
        batchJson: JSON.stringify(pending.batch),
        statesJson: JSON.stringify(pending.states),
        createdAt: pending.batch.producedAt,
      });
    },

    async markBatchShipped(sequence: number): Promise<void> {
      deletePending.run(scopeId, namespace, ensureDevice(), sequence);
    },

    async loadAll(): Promise<Observation[]> {
      return scope === 'user' ? store.loadAll() : store.loadByProject(projectId);
    },

    async loadState(): Promise<Map<string, SyncRowState>> {
      const rows = selState.all(scopeId) as SyncRowState[];
      const map = new Map<string, SyncRowState>();
      for (const r of rows) map.set(r.syncKey, r);
      return map;
    },

    async saveState(rows: SyncRowState[]): Promise<void> {
      const tx = db.transaction((batch: SyncRowState[]) => {
        for (const r of batch) upState.run(r);
      });
      tx(rows);
    },

    async allocateId(): Promise<number> {
      return store.atomic(async (tx) => {
        const nextId = await tx.loadIdCounter();
        // Direct imports and legacy migrations may not have advanced the
        // counter. Reconcile it with the table while the same write lock is
        // held so a sync pull cannot reuse an occupied local id.
        const maxId = Number(db.prepare('SELECT COALESCE(MAX(id), 0) AS maxId FROM observations').get()?.maxId ?? 0);
        const allocated = Math.max(nextId, maxId + 1);
        await tx.saveIdCounter(allocated + 1);
        return allocated;
      });
    },

    async applyInsert(row: Observation, state: SyncRowState): Promise<void> {
      await store.atomic(async (tx) => {
        const existing = await tx.getById(row.id);
        if (existing) {
          if (existing.projectId !== row.projectId) {
            throw new Error('[memorix] sync refused to overwrite an observation from another project');
          }
          throw new Error('[memorix] sync insert collided with an existing local observation id');
        }
        await tx.insert(row);
        upState.run(state);
      });
    },

    async applyUpdate(row: Observation, state: SyncRowState, expectedLocal?: Observation): Promise<void> {
      await store.atomic(async (tx) => {
        const existing = await tx.getById(row.id);
        if (existing && existing.projectId !== row.projectId) {
          throw new Error('[memorix] sync refused to overwrite an observation from another project');
        }
        // A concurrent edit to a secret can leave the shared hash unchanged.
        // Only restore originals from the version we actually inspected.
        if (expectedLocal && existing && contentHash(expectedLocal) !== contentHash(existing)) {
          throw new UnshippedLocalChangeError();
        }
        protectLocalChange(existing, state);
        if (existing) await tx.update(row);
        else await tx.insert(row);
        upState.run(state);
      });
    },

    async applyRemove(id: number, state: SyncRowState): Promise<void> {
      await store.atomic(async (tx) => {
        const existing = await tx.getById(id);
        const expectedProjectId = scope === 'user'
          ? sourceProjectIdFromSyncKey(state.syncKey)
          : state.projectId;
        if (!expectedProjectId) {
          throw new Error('[memorix] sync refused to remove an observation without a project-scoped sync key');
        }
        if (existing && existing.projectId !== expectedProjectId) {
          throw new Error('[memorix] sync refused to remove an observation from another project');
        }
        protectLocalChange(existing, state);
        await tx.remove(id);
        upState.run(state);
      });
    },

    async getById(id: number): Promise<Observation | undefined> {
      return store.getById(id);
    },

    async recordConflict(conflict: SyncConflict): Promise<void> {
      insertConflict.run({
        id: conflict.id,
        projectId: conflict.projectId,
        syncKey: conflict.syncKey,
        winnerJson: JSON.stringify(conflict.winner),
        loserJson: JSON.stringify({ version: conflict.loser, kind: conflict.loserKind, row: conflict.loserRow }),
        createdAt: conflict.createdAt,
        reason: conflict.reason,
      });
    },

    async nextSequence(): Promise<number> {
      const row = getMeta.get(SEQ_KEY) as { value: string } | undefined;
      const next = (row ? parseInt(row.value, 10) : 0) + 1;
      setMeta.run(SEQ_KEY, String(next));
      return next;
    },

    async lastSequence(): Promise<number> {
      const row = getMeta.get(SEQ_KEY) as { value: string } | undefined;
      return row ? parseInt(row.value, 10) : 0;
    },

    claimCleanup(now = Date.now()): boolean {
      const key = `cleanup:${namespace}`;
      const last = Number((getMeta.get(key) as { value: string } | undefined)?.value ?? 0);
      if (now >= last && now - last < CLEANUP_INTERVAL_MS) return false;
      setMeta.run(key, String(now));
      return true;
    },
  };
}

/** Which of these local rows came from another device and were never sent from here. */
export function importedObservationIds(dataDir: string, ids: number[]): Set<number> {
  if (ids.length === 0) return new Set();
  const db = getDatabase(dataDir);
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_row_state'").get()) return new Set();
  const rows = db.prepare(
    `SELECT obsId FROM sync_row_state
     WHERE kind = 'upsert' AND shippedSeq = 0 AND obsId IN (SELECT value FROM json_each(?))`,
  ).all(JSON.stringify(ids)) as Array<{ obsId: number }>;
  return new Set(rows.map((row) => row.obsId));
}

function ensureSyncSchema(db: any, projectId: string): void {
  db.exec(CREATE_SYNC_TABLES);
  const columns = db.prepare('PRAGMA table_info(sync_row_state)').all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === 'projectId')) {
    // #277 created this table with syncKey as the only primary key. Adding a
    // nullable-by-default project column keeps old stores readable while the
    // composite unique index enables the scoped v3 writer.
    db.exec("ALTER TABLE sync_row_state ADD COLUMN projectId TEXT NOT NULL DEFAULT ''");
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS sync_row_state_project_key ON sync_row_state(projectId, syncKey)');
  db.exec('CREATE INDEX IF NOT EXISTS sync_row_state_project_idx ON sync_row_state(projectId)');
  db.exec('CREATE INDEX IF NOT EXISTS sync_row_state_obs_idx ON sync_row_state(obsId)');
  db.exec('CREATE INDEX IF NOT EXISTS sync_outbox_project_idx ON sync_outbox(projectId, namespace, deviceId, sequence)');

  // Attach legacy live rows to the project they already belong to. Legacy
  // tombstones have no surviving observation from which a project can be
  // inferred, so they remain quarantined under the empty project ID.
  const legacy = db.prepare(
    `SELECT s.syncKey, s.obsId FROM sync_row_state s
     JOIN observations o ON o.id = s.obsId
     WHERE s.projectId = '' AND o.projectId = ?`,
  ).all(projectId) as Array<{ syncKey: string; obsId: number }>;
  const update = db.prepare('UPDATE sync_row_state SET projectId = ? WHERE syncKey = ? AND projectId = ?');
  for (const row of legacy) update.run(projectId, row.syncKey, LEGACY_PROJECT_ID);
}
