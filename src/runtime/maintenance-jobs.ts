import { randomUUID } from 'node:crypto';

import { assertMaintenanceProgress, type MaintenanceProgress, type MaintenanceResult } from '../core/maintenance-result.js';
import { getDatabase } from '../store/sqlite-db.js';
import { sanitizeCredentials } from '../memory/secret-filter.js';

export type { MaintenanceProgress } from '../core/maintenance-result.js';

export const MAINTENANCE_JOB_KINDS = [
  'vector-backfill',
  'media-video-generation',
  'media-audio-transcription',
  'retention-archive',
  'consolidation',
  'codegraph-refresh',
  'observation-qualify',
  'observation-project',
  'claim-derive',
  'claim-requalification',
  'knowledge-compile',
  'knowledge-lint',
  'workflow-index',
  'long-term-maintenance',
  'sleep-reflection',
] as const;

export type MaintenanceJobKind = typeof MAINTENANCE_JOB_KINDS[number];
export type MaintenanceJobStatus = 'pending' | 'running' | 'retry' | 'completed' | 'failed';

export interface MaintenanceJob {
  id: string;
  projectId: string;
  kind: MaintenanceJobKind;
  dedupeKey: string;
  payload: Record<string, unknown>;
  status: MaintenanceJobStatus;
  attempts: number;
  maxAttempts: number;
  runAfter: number;
  leaseOwner?: string;
  leaseExpiresAt?: number;
  lastError?: string;
  progress?: MaintenanceProgress;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

export interface EnqueueMaintenanceJobInput {
  projectId: string;
  kind: MaintenanceJobKind;
  dedupeKey?: string;
  payload?: Record<string, unknown>;
  maxAttempts?: number;
  runAfter?: number;
  now?: number;
}

export interface ClaimMaintenanceJobOptions {
  workerId: string;
  projectId?: string;
  /** Limit this worker to compatible job kinds without claiming other work. */
  kinds?: readonly MaintenanceJobKind[];
  leaseMs?: number;
  now?: number;
}

export interface MaintenanceJobSummary {
  total: number;
  pending: number;
  running: number;
  retrying: number;
  completed: number;
  failed: number;
}

export type MaintenanceJobRunResult = MaintenanceResult;

export type MaintenanceJobHandler = (
  job: MaintenanceJob,
) => Promise<MaintenanceJobRunResult | void>;

const DEFAULT_MAX_ATTEMPTS = 8;
const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const MAX_ERROR_LENGTH = 1_000;
const DEFAULT_COMPLETED_HISTORY_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
export const DEFAULT_FAILED_HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;

function parsePayload(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function rowToJob(row: any): MaintenanceJob {
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind as MaintenanceJobKind,
    dedupeKey: row.dedupe_key,
    payload: parsePayload(row.payload_json),
    status: row.status as MaintenanceJobStatus,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    runAfter: Number(row.run_after),
    ...(row.lease_owner ? { leaseOwner: row.lease_owner } : {}),
    ...(row.lease_expires_at != null ? { leaseExpiresAt: Number(row.lease_expires_at) } : {}),
    ...(row.last_error ? { lastError: row.last_error } : {}),
    ...(Number(row.progress_recorded ?? 0) === 1
      ? { progress: {
        attempted: Number(row.attempted ?? 0),
        succeeded: Number(row.succeeded ?? 0),
        failed: Number(row.failed ?? 0),
        remaining: Number(row.remaining ?? 0),
      } }
      : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    ...(row.completed_at != null ? { completedAt: Number(row.completed_at) } : {}),
  };
}

function clampPositiveInteger(value: number | undefined, fallback: number): number {
  if (!Number.isFinite(value) || value == null) return fallback;
  return Math.max(1, Math.floor(value));
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return sanitizeCredentials(text).slice(0, MAX_ERROR_LENGTH);
}

function normalizedKinds(kinds: readonly MaintenanceJobKind[] | undefined): MaintenanceJobKind[] | undefined {
  if (!kinds) return undefined;
  return [...new Set(kinds.filter((kind) => MAINTENANCE_JOB_KINDS.includes(kind)))];
}

/** Retry delay grows slowly enough for a local control plane but never spins. */
export function getMaintenanceRetryDelayMs(attempts: number): number {
  return Math.min(60_000, 1_000 * (2 ** Math.max(0, attempts - 1)));
}

/**
 * A refresh that ran out its whole time limit will most likely do so again, and
 * each attempt competes for the shared database. Space the attempts out instead.
 */
export function getMaintenanceTimeoutRetryDelayMs(attempts: number): number {
  return Math.min(60 * 60_000, 5 * 60_000 * (2 ** Math.max(0, attempts - 1)));
}

export class MaintenanceTimeoutError extends Error {}

export class GraphRefreshPaused extends Error {
  constructor() { super('Graph refresh paused before publication.'); }
}

/**
 * Persistent queue for work that must never run inside an MCP tool handler.
 * SQLite leases make recovery deterministic when a process exits mid-job.
 */
export class MaintenanceJobStore {
  private readonly db: any;

  constructor(dataDir: string) {
    this.db = getDatabase(dataDir);
  }

  enqueue(input: EnqueueMaintenanceJobInput): MaintenanceJob {
    const now = input.now ?? Date.now();
    const dedupeKey = input.dedupeKey ?? input.kind;
    const runAfter = input.runAfter ?? now;
    const maxAttempts = clampPositiveInteger(input.maxAttempts, DEFAULT_MAX_ATTEMPTS);
    const payloadJson = JSON.stringify(input.payload ?? {});

    this.begin();
    try {
      this.pruneCompletedHistory({ now });
      const existing = this.db.prepare(`
        SELECT * FROM maintenance_jobs
        WHERE project_id = ? AND kind = ? AND dedupe_key = ?
          AND status IN ('pending', 'running', 'retry')
        LIMIT 1
      `).get(input.projectId, input.kind, dedupeKey);

      if (existing) {
        // A vector backfill in cooldown is a circuit-breaker state. A new MCP
        // process must not pull it forward and recreate the original retry storm.
        if (input.kind === 'vector-backfill' && existing.status === 'retry') {
          this.commit();
          return rowToJob(existing);
        }
        if (existing.status === 'running') {
          this.db.prepare(`
            UPDATE maintenance_jobs
            SET rerun_requested = 1, payload_json = ?, updated_at = ?
            WHERE id = ?
          `).run(payloadJson, now, existing.id);
          const updated = this.getRow(existing.id)!;
          this.commit();
          return rowToJob(updated);
        }
        // Every file edit queues a refresh. It must not cut a failed one's retry delay short.
        const nextRunAfter = input.kind === 'codegraph-refresh' && existing.status === 'retry'
          ? Number(existing.run_after)
          : Math.min(Number(existing.run_after), runAfter);
        this.db.prepare(`
          UPDATE maintenance_jobs
          SET payload_json = ?, run_after = ?, updated_at = ?
          WHERE id = ?
        `).run(payloadJson, nextRunAfter, now, existing.id);
        const updated = this.getRow(existing.id)!;
        this.commit();
        return rowToJob(updated);
      }

      // Older releases exhausted vector jobs on transient provider/index errors.
      // Reuse one failed record so the next healthy session recovers work instead
      // of adding another permanent failure row for the same project.
      if (input.kind === 'vector-backfill') {
        const failed = this.db.prepare(`
          SELECT * FROM maintenance_jobs
          WHERE project_id = ? AND kind = ? AND dedupe_key = ? AND status = 'failed'
          ORDER BY updated_at DESC
          LIMIT 1
        `).get(input.projectId, input.kind, dedupeKey);
        if (failed) {
          this.db.prepare(`
            UPDATE maintenance_jobs
            SET status = 'pending', attempts = 0, max_attempts = ?, run_after = ?,
                payload_json = ?, lease_owner = NULL, lease_expires_at = NULL,
                last_error = NULL, completed_at = NULL, updated_at = ?
            WHERE id = ?
          `).run(maxAttempts, runAfter, payloadJson, now, failed.id);
          const revived = this.getRow(failed.id)!;
          this.commit();
          return rowToJob(revived);
        }
      }

      const id = randomUUID();
      this.db.prepare(`
        INSERT INTO maintenance_jobs (
          id, project_id, kind, dedupe_key, payload_json, status, attempts,
          max_attempts, run_after, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)
      `).run(id, input.projectId, input.kind, dedupeKey, payloadJson, maxAttempts, runAfter, now, now);
      const created = this.getRow(id)!;
      this.commit();
      return rowToJob(created);
    } catch (error) {
      this.rollback();
      throw error;
    }
  }

  get(id: string): MaintenanceJob | undefined {
    const row = this.getRow(id);
    return row ? rowToJob(row) : undefined;
  }

  list(options: { projectId?: string; status?: MaintenanceJobStatus; limit?: number } = {}): MaintenanceJob[] {
    const limit = Math.min(500, clampPositiveInteger(options.limit, 100));
    const clauses: string[] = [];
    const values: unknown[] = [];
    if (options.projectId) {
      clauses.push('project_id = ?');
      values.push(options.projectId);
    }
    if (options.status) {
      clauses.push('status = ?');
      values.push(options.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`
      SELECT * FROM maintenance_jobs
      ${where}
      ORDER BY run_after ASC, created_at ASC
      LIMIT ?
    `).all(...values, limit);
    return rows.map(rowToJob);
  }

  summary(projectId?: string): MaintenanceJobSummary {
    const row = projectId
      ? this.db.prepare(`
          SELECT
            COUNT(*) AS total,
            SUM(status = 'pending') AS pending,
            SUM(status = 'running') AS running,
            SUM(status = 'retry') AS retrying,
            SUM(status = 'completed') AS completed,
            SUM(status = 'failed') AS failed
          FROM maintenance_jobs WHERE project_id = ?
        `).get(projectId)
      : this.db.prepare(`
          SELECT
            COUNT(*) AS total,
            SUM(status = 'pending') AS pending,
            SUM(status = 'running') AS running,
            SUM(status = 'retry') AS retrying,
            SUM(status = 'completed') AS completed,
            SUM(status = 'failed') AS failed
          FROM maintenance_jobs
        `).get();
    return {
      total: Number(row?.total ?? 0),
      pending: Number(row?.pending ?? 0),
      running: Number(row?.running ?? 0),
      retrying: Number(row?.retrying ?? 0),
      completed: Number(row?.completed ?? 0),
      failed: Number(row?.failed ?? 0),
    };
  }

  /**
   * Completed jobs are useful recent operator history, not permanent data.
   * Failed diagnostics are retained longer, but are still bounded so a
   * permanently failing job kind cannot grow the database forever.
   */
  pruneCompletedHistory(options: { now?: number; maxAgeMs?: number; failedMaxAgeMs?: number } = {}): number {
    const now = options.now ?? Date.now();
    const maxAgeMs = Number.isFinite(options.maxAgeMs)
      ? Math.max(0, Math.floor(options.maxAgeMs!))
      : DEFAULT_COMPLETED_HISTORY_RETENTION_MS;
    const failedMaxAgeMs = Number.isFinite(options.failedMaxAgeMs)
      ? Math.max(0, Math.floor(options.failedMaxAgeMs!))
      : DEFAULT_FAILED_HISTORY_RETENTION_MS;
    const result = this.db.prepare(`
      DELETE FROM maintenance_jobs
      WHERE (status = 'completed'
        AND completed_at IS NOT NULL
        AND completed_at < ?)
        OR (status = 'failed'
        AND updated_at < ?)
    `).run(now - maxAgeMs, now - failedMaxAgeMs);
    return Number(result.changes ?? 0);
  }

  claimNext(options: ClaimMaintenanceJobOptions): MaintenanceJob | undefined {
    const now = options.now ?? Date.now();
    const leaseMs = clampPositiveInteger(options.leaseMs, DEFAULT_LEASE_MS);
    const kinds = normalizedKinds(options.kinds);

    this.begin();
    try {
      // A dead worker leaves a leased row behind. Make it retryable before
      // selecting the next candidate, while respecting its retry budget.
      this.db.prepare(`
        UPDATE maintenance_jobs
        SET
          status = CASE WHEN attempts >= max_attempts AND rerun_requested = 0 THEN 'failed' ELSE 'retry' END,
          run_after = CASE WHEN attempts >= max_attempts AND rerun_requested = 0 THEN run_after ELSE ? END,
          attempts = CASE WHEN rerun_requested = 1 AND attempts >= max_attempts THEN 0 ELSE attempts END,
          rerun_requested = 0,
          graph_stop_requested = 0, lease_owner = NULL,
          lease_expires_at = NULL,
          last_error = COALESCE(last_error, 'worker lease expired'),
          updated_at = ?
        WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
      `).run(now, now, now);
      this.db.prepare(`
        UPDATE maintenance_jobs
        SET status = 'failed', updated_at = ?
        WHERE status IN ('pending', 'retry') AND attempts >= max_attempts
      `).run(now);

      if (options.kinds && kinds?.length === 0) {
        this.commit();
        return undefined;
      }
      const projectClause = options.projectId ? 'AND project_id = ?' : '';
      const kindClause = kinds?.length
        ? `AND kind IN (${kinds.map(() => '?').join(', ')})`
        : '';
      const values = [
        now,
        ...(kinds ?? []),
        ...(options.projectId ? [options.projectId] : []),
      ];
      const candidate = this.db.prepare(`
        SELECT * FROM maintenance_jobs
        WHERE status IN ('pending', 'retry') AND run_after <= ?
        ${kindClause}
        ${projectClause}
        ORDER BY run_after ASC, created_at ASC
        LIMIT 1
      `).get(...values);

      if (!candidate) {
        this.commit();
        return undefined;
      }

      const leaseExpiresAt = now + leaseMs;
      this.db.prepare(`
        UPDATE maintenance_jobs
        SET status = 'running', attempts = attempts + 1, lease_owner = ?, graph_stop_requested = 0,
            lease_expires_at = ?, updated_at = ?
        WHERE id = ?
      `).run(options.workerId, leaseExpiresAt, now, candidate.id);
      const claimed = this.getRow(candidate.id)!;
      this.commit();
      return rowToJob(claimed);
    } catch (error) {
      this.rollback();
      throw error;
    }
  }

  /** Ask the isolated graph reader to yield. It still owns its lease until it exits. */
  requestGraphStop(id: string, workerId: string): boolean {
    const result = this.db.prepare(`
      UPDATE maintenance_jobs SET graph_stop_requested = 1
      WHERE id = ? AND lease_owner = ? AND kind = 'codegraph-refresh' AND status = 'running'
    `).run(id, workerId);
    return result.changes === 1;
  }

  graphCheckpoint(job: MaintenanceJob): () => void {
    const read = this.db.prepare(`
      SELECT graph_stop_requested FROM maintenance_jobs
      WHERE id = ? AND project_id = ? AND kind = 'codegraph-refresh'
        AND status = 'running' AND lease_owner = ?
    `);
    return () => {
      const row = read.get(job.id, job.projectId, job.leaseOwner);
      if (!row) throw new Error('Graph refresh lease no longer belongs to this worker.');
      if (row.graph_stop_requested) throw new GraphRefreshPaused();
    };
  }

  /**
   * Extend a running job's lease. A worker may only renew its own lease, so a
   * stale worker cannot reclaim work that was already recovered elsewhere.
   */
  renewLease(id: string, workerId: string, leaseMs = DEFAULT_LEASE_MS, now = Date.now()): boolean {
    const expiresAt = now + clampPositiveInteger(leaseMs, DEFAULT_LEASE_MS);
    const result = this.db.prepare(`
      UPDATE maintenance_jobs
      SET lease_expires_at = ?, updated_at = ?
      WHERE id = ? AND status = 'running' AND lease_owner = ?
    `).run(expiresAt, now, id, workerId);
    return Number(result.changes) > 0;
  }

  complete(id: string, workerId: string, now = Date.now(), progress?: MaintenanceProgress): MaintenanceJob | undefined {
    assertMaintenanceProgress(progress);
    this.begin();
    try {
      const current = this.db.prepare(`
        SELECT rerun_requested FROM maintenance_jobs
        WHERE id = ? AND status = 'running' AND lease_owner = ?
      `).get(id, workerId);
      if (!current) {
        this.commit();
        return undefined;
      }
      if (Number(current.rerun_requested) === 1) {
        this.db.prepare(`
          UPDATE maintenance_jobs
          SET status = 'pending', attempts = 0, run_after = ?,
              rerun_requested = 0, graph_stop_requested = 0, lease_owner = NULL, lease_expires_at = NULL,
              attempted = 0, succeeded = 0, failed = 0, remaining = 0,
              progress_recorded = 0, last_error = NULL, completed_at = NULL,
              updated_at = ?
          WHERE id = ?
        `).run(now, now, id);
      } else {
        this.db.prepare(`
          UPDATE maintenance_jobs
          SET status = 'completed', graph_stop_requested = 0, lease_owner = NULL, lease_expires_at = NULL,
              attempted = COALESCE(?, attempted), succeeded = COALESCE(?, succeeded),
              failed = COALESCE(?, failed), remaining = COALESCE(?, remaining),
              progress_recorded = CASE WHEN ? THEN 1 ELSE progress_recorded END,
              completed_at = ?, updated_at = ?
          WHERE id = ?
        `).run(
          progress?.attempted ?? null,
          progress?.succeeded ?? null,
          progress?.failed ?? null,
          progress?.remaining ?? null,
          progress ? 1 : 0,
          now,
          now,
          id,
        );
      }
      const updated = this.get(id);
      this.commit();
      return updated;
    } catch (error) {
      this.rollback();
      throw error;
    }
  }

  reschedule(
    id: string,
    workerId: string,
    options: {
      delayMs: number;
      resetAttempts?: boolean;
      payload?: Record<string, unknown>;
      status?: 'pending' | 'retry';
      lastError?: string;
      clearLastError?: boolean;
      progress?: MaintenanceProgress;
      now?: number;
    },
  ): MaintenanceJob | undefined {
    const now = options.now ?? Date.now();
    const delayMs = Number.isFinite(options.delayMs) ? Math.max(0, Math.floor(options.delayMs)) : 0;
    const payloadJson = options.payload === undefined ? null : JSON.stringify(options.payload);
    const status = options.status === 'retry' ? 'retry' : 'pending';
    const hasLastError = options.lastError !== undefined;
    const lastError = hasLastError ? errorText(options.lastError) : null;
    const progress = options.progress;
    assertMaintenanceProgress(progress);
    this.db.prepare(`
      UPDATE maintenance_jobs
      SET status = ?,
          run_after = CASE WHEN rerun_requested = 1 AND ? = 0 THEN ? ELSE ? END,
          attempts = CASE
            WHEN rerun_requested = 1 AND ? = 0 THEN 0
            WHEN ? THEN 0
            WHEN graph_stop_requested = 1 AND kind = 'codegraph-refresh' THEN MAX(0, attempts - 1)
            ELSE attempts END,
          graph_stop_requested = 0,
          payload_json = CASE WHEN rerun_requested = 1 THEN payload_json ELSE COALESCE(?, payload_json) END,
          attempted = COALESCE(?, attempted), succeeded = COALESCE(?, succeeded),
          failed = COALESCE(?, failed), remaining = COALESCE(?, remaining),
          progress_recorded = CASE WHEN ? THEN 1 ELSE progress_recorded END,
          last_error = CASE
            WHEN ? THEN NULL
            WHEN ? THEN ?
            ELSE last_error
          END,
          rerun_requested = 0, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
      WHERE id = ? AND status = 'running' AND lease_owner = ?
    `).run(
      status,
      status === 'retry' ? 1 : 0,
      now,
      now + delayMs,
      status === 'retry' ? 1 : 0,
      options.resetAttempts ? 1 : 0,
      payloadJson,
      progress?.attempted ?? null,
      progress?.succeeded ?? null,
      progress?.failed ?? null,
      progress?.remaining ?? null,
      progress ? 1 : 0,
      options.clearLastError ? 1 : 0,
      hasLastError ? 1 : 0,
      lastError,
      now,
      id,
      workerId,
    );
    return this.get(id);
  }

  resolveFailedVectorBackfills(projectId: string, dedupeKey = 'vector-backfill', now = Date.now()): number {
    const result = this.db.prepare(`
      UPDATE maintenance_jobs
      SET status = 'completed', completed_at = ?, updated_at = ?
      WHERE project_id = ? AND kind = 'vector-backfill' AND dedupe_key = ? AND status = 'failed'
    `).run(now, now, projectId, dedupeKey);
    return Number(result.changes ?? 0);
  }

  /** A successful foreground projection can acknowledge its pending outbox row. */
  acknowledgePending(
    projectId: string,
    kind: MaintenanceJobKind,
    dedupeKey: string,
    now = Date.now(),
  ): number {
    const result = this.db.prepare(`
      UPDATE maintenance_jobs
      SET status = 'completed', completed_at = ?, updated_at = ?
      WHERE project_id = ? AND kind = ? AND dedupe_key = ? AND status = 'pending'
    `).run(now, now, projectId, kind, dedupeKey);
    return Number(result.changes ?? 0);
  }

  fail(id: string, workerId: string, error: unknown, now = Date.now()): MaintenanceJob | undefined {
    this.begin();
    try {
      const current = this.db.prepare(`
        SELECT * FROM maintenance_jobs
        WHERE id = ? AND status = 'running' AND lease_owner = ?
      `).get(id, workerId);
      if (!current) {
        this.commit();
        return undefined;
      }

      const attempts = Number(current.attempts);
      const rerunRequested = Number(current.rerun_requested) === 1;
      const exhausted = attempts >= Number(current.max_attempts) && !rerunRequested;
      const status: MaintenanceJobStatus = exhausted ? 'failed' : 'retry';
      const timedOut = current.kind === 'codegraph-refresh' && error instanceof MaintenanceTimeoutError;
      const retryDelay = timedOut ? getMaintenanceTimeoutRetryDelayMs(attempts) : getMaintenanceRetryDelayMs(attempts);
      const runAfter = exhausted ? Number(current.run_after) : now + retryDelay;
      const nextAttempts = rerunRequested && attempts >= Number(current.max_attempts) ? 0 : attempts;
      this.db.prepare(`
        UPDATE maintenance_jobs
        SET status = ?, run_after = ?, attempts = ?, rerun_requested = 0,
            graph_stop_requested = 0, lease_owner = NULL, lease_expires_at = NULL,
            last_error = ?, updated_at = ?
        WHERE id = ?
      `).run(status, runAfter, nextAttempts, errorText(error), now, id);
      const updated = this.getRow(id)!;
      this.commit();
      return rowToJob(updated);
    } catch (caught) {
      this.rollback();
      throw caught;
    }
  }

  private getRow(id: string): any {
    return this.db.prepare(`SELECT * FROM maintenance_jobs WHERE id = ?`).get(id);
  }

  private begin(): void {
    this.db.prepare('BEGIN IMMEDIATE').run();
  }

  private commit(): void {
    this.db.prepare('COMMIT').run();
  }

  private rollback(): void {
    try { this.db.prepare('ROLLBACK').run(); } catch { /* transaction already closed */ }
  }
}

export class MaintenanceJobWorker {
  private readonly workerId: string;
  private readonly leaseMs: number;
  private readonly pollIntervalMs: number;
  private readonly projectId?: string;
  private readonly kinds?: readonly MaintenanceJobKind[];
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  get busy(): boolean { return this.running; }
  private activeGraphId?: string;

  constructor(
    private readonly store: MaintenanceJobStore,
    private readonly handler: MaintenanceJobHandler,
    options: {
      workerId?: string;
      leaseMs?: number;
      pollIntervalMs?: number;
      projectId?: string;
      kinds?: readonly MaintenanceJobKind[];
    } = {},
  ) {
    this.workerId = options.workerId ?? `memorix-${process.pid}-${randomUUID().slice(0, 8)}`;
    this.leaseMs = clampPositiveInteger(options.leaseMs, DEFAULT_LEASE_MS);
    this.pollIntervalMs = clampPositiveInteger(options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS);
    this.projectId = options.projectId;
    this.kinds = options.kinds;
  }

  async runOnce(now = Date.now()): Promise<{ state: 'idle' | 'busy' | 'completed' | 'rescheduled' | 'failed'; job?: MaintenanceJob }> {
    if (this.running) return { state: 'busy' };
    this.running = true;
    try {
      const job = this.store.claimNext({
        workerId: this.workerId,
        projectId: this.projectId,
        kinds: this.kinds,
        now,
        leaseMs: this.leaseMs,
      });
      if (!job) return { state: 'idle' };

      if (job.kind === 'codegraph-refresh') this.activeGraphId = job.id;
      const startedAt = Date.now();
      const heartbeatMs = Math.max(10, Math.floor(this.leaseMs / 3));
      let leaseLost = false;
      const heartbeat = setInterval(() => {
        try {
          leaseLost = !this.store.renewLease(job.id, this.workerId, this.leaseMs);
        } catch {
          // The next heartbeat can recover from a transient SQLite error. The
          // job itself still has its prior lease until it expires.
        }
      }, heartbeatMs);
      heartbeat.unref?.();

      try {
        const result = await this.handler(job);
        if (leaseLost) {
          return { state: 'failed', job: this.store.get(job.id) };
        }
        if (result?.action === 'reschedule') {
          const updated = this.store.reschedule(job.id, this.workerId, {
            delayMs: result.delayMs,
            resetAttempts: result.resetAttempts,
            payload: result.payload,
            status: result.status,
            lastError: result.lastError,
            clearLastError: result.clearLastError,
            progress: result.progress,
            now,
          });
          return { state: 'rescheduled', job: updated };
        }
        if (result?.progress && result.progress.remaining > 0) {
          throw new Error('maintenance job reported completion with remaining work');
        }
        const updated = this.store.complete(job.id, this.workerId, now, result?.progress);
        return { state: updated?.status === 'pending' ? 'rescheduled' : 'completed', job: updated };
      } catch (error) {
        // Count the retry delay from the failure, not from when the job was claimed.
        const updated = this.store.fail(job.id, this.workerId, error, now + (Date.now() - startedAt));
        return { state: 'failed', job: updated };
      } finally {
        clearInterval(heartbeat);
      }
    } finally {
      this.activeGraphId = undefined;
      this.running = false;
    }
  }

  start(): void {
    if (this.timer) return;
    void this.runOnce().catch(() => {});
    this.timer = setInterval(() => { void this.runOnce().catch(() => {}); }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop(options: { pauseGraph?: boolean } = {}): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (options.pauseGraph && this.activeGraphId) {
      try {
        this.store.requestGraphStop(this.activeGraphId, this.workerId);
      } catch {
        // A busy or closed store falls back to draining the job with its original lease.
      }
    }
  }
}
