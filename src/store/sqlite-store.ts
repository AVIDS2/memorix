/**
 * SqliteBackend — ObservationStore implementation backed by better-sqlite3.
 *
 * Features:
 *   - WAL mode for concurrent read performance
 *   - storage_generation counter for cross-process freshness detection
 *   - next_id counter in meta table (replaces counter.json)
 *   - One-time migration from observations.json on first init
 *   - Dynamic require of better-sqlite3 (optionalDependencies)
 *
 * Array fields (facts, filesModified, concepts, relatedCommits, relatedEntities)
 * are stored as JSON strings in SQLite columns.
 *
 * Uses the shared database handle from sqlite-db.ts so that observations,
 * mini-skills, and sessions all share one connection and one DB file.
 */

import { reviewEditedObservation } from '../memory/feedback-replay.js';
import { randomUUID } from 'node:crypto';
import type { Observation } from '../types.js';
import type { ExactTitleSearchOptions, ObservationStore, PersistentBrowseOptions, StoreTransaction, VectorRevision } from './obs-store.js';
import { getDatabase, closeDatabase } from './sqlite-db.js';
import { capturePriorTopicRevision } from './observation-history-store.js';
import { retrySqliteBusy } from './sqlite-reliability.js';
import {
  hookCaptureClauses,
  isObservationLexicalIndexEnabled,
  rebuildObservationLexicalIndex,
  searchObservationLexically,
  type SqliteLexicalSearchOptions,
} from './sqlite-fts.js';
import type { LexicalSearchHit } from './obs-store.js';
import path from 'node:path';
import fs from 'node:fs';
import { withFileLock } from './file-lock.js';

// ── Row ↔ Observation serialization ────────────────────────────────

function obsToRow(obs: Observation): Record<string, unknown> {
  return {
    id: obs.id,
    entityName: obs.entityName,
    type: obs.type,
    title: obs.title,
    narrative: obs.narrative,
    facts: JSON.stringify(obs.facts ?? []),
    filesModified: JSON.stringify(obs.filesModified ?? []),
    concepts: JSON.stringify(obs.concepts ?? []),
    tokens: obs.tokens ?? 0,
    createdAt: obs.createdAt,
    updatedAt: obs.updatedAt ?? null,
    projectId: obs.projectId,
    hasCausalLanguage: obs.hasCausalLanguage ? 1 : 0,
    topicKey: obs.topicKey ?? null,
    revisionCount: obs.revisionCount ?? 1,
    sessionId: obs.sessionId ?? null,
    status: obs.status ?? 'active',
    supersededBy: obs.supersededBy ?? null,
    validFrom: obs.validFrom ?? null,
    validUntil: obs.validUntil ?? null,
    progress: obs.progress ? JSON.stringify(obs.progress) : null,
    source: obs.source ?? 'agent',
    commitHash: obs.commitHash ?? null,
    relatedCommits: obs.relatedCommits ? JSON.stringify(obs.relatedCommits) : null,
    relatedEntities: obs.relatedEntities ? JSON.stringify(obs.relatedEntities) : null,
    attachments: obs.attachments ? JSON.stringify(obs.attachments) : null,
    sourceDetail: obs.sourceDetail ?? null,
    valueCategory: obs.valueCategory ?? null,
    admissionState: obs.admissionState ?? null,
    admissionReason: obs.admissionReason ?? null,
    visibility: obs.visibility ?? null,
    sharedWithAgentIds: obs.sharedWithAgentIds ? JSON.stringify(obs.sharedWithAgentIds) : null,
    createdByAgentId: obs.createdByAgentId ?? null,
    writeGeneration: obs.writeGeneration ?? 0,
    spatialContext: obs.spatialContext ? JSON.stringify(obs.spatialContext) : null,
    executionOutcome: obs.executionOutcome ? JSON.stringify(obs.executionOutcome) : null,
  };
}

export function rowToObs(row: any): Observation {
  return {
    id: row.id,
    entityName: row.entityName,
    type: row.type,
    title: row.title,
    narrative: row.narrative,
    facts: safeJsonParse(row.facts, []),
    filesModified: safeJsonParse(row.filesModified, []),
    concepts: safeJsonParse(row.concepts, []),
    tokens: row.tokens,
    createdAt: row.createdAt,
    ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
    projectId: row.projectId,
    hasCausalLanguage: !!row.hasCausalLanguage,
    ...(row.topicKey ? { topicKey: row.topicKey } : {}),
    revisionCount: row.revisionCount ?? 1,
    ...(row.sessionId ? { sessionId: row.sessionId } : {}),
    status: row.status ?? 'active',
    ...(row.supersededBy != null ? { supersededBy: Number(row.supersededBy) } : {}),
    ...(row.validFrom ? { validFrom: row.validFrom } : {}),
    ...(row.validUntil ? { validUntil: row.validUntil } : {}),
    ...(row.progress ? { progress: safeJsonParse(row.progress, undefined) } : {}),
    ...(row.source ? { source: row.source } : {}),
    ...(row.commitHash ? { commitHash: row.commitHash } : {}),
    ...(row.relatedCommits ? { relatedCommits: safeJsonParse(row.relatedCommits, []) } : {}),
    ...(row.relatedEntities ? { relatedEntities: safeJsonParse(row.relatedEntities, []) } : {}),
    ...(row.attachments ? { attachments: safeJsonParse(row.attachments, []) } : {}),
    ...(row.sourceDetail ? { sourceDetail: row.sourceDetail } : {}),
    ...(row.valueCategory ? { valueCategory: row.valueCategory } : {}),
    ...(row.admissionState ? { admissionState: row.admissionState } : {}),
    ...(row.admissionReason ? { admissionReason: row.admissionReason } : {}),
    ...(row.visibility ? { visibility: row.visibility } : {}),
    ...(row.sharedWithAgentIds ? { sharedWithAgentIds: safeJsonParse(row.sharedWithAgentIds, []) } : {}),
    ...(row.createdByAgentId ? { createdByAgentId: row.createdByAgentId } : {}),
    ...(row.writeGeneration ? { writeGeneration: row.writeGeneration } : {}),
    ...(row.spatialContext ? { spatialContext: safeJsonParse(row.spatialContext, undefined) } : {}),
    ...(row.executionOutcome ? { executionOutcome: safeJsonParse(row.executionOutcome, undefined) } : {}),
  } as Observation;
}

function safeJsonParse(val: string | null | undefined, fallback: any): any {
  if (val == null || val === '') return fallback;
  try { return JSON.parse(val); } catch { return fallback; }
}

const OBSERVATION_INSERT_SQL = `
      INSERT INTO observations
        (id, entityName, type, title, narrative, facts, filesModified, concepts, tokens,
         createdAt, updatedAt, projectId, hasCausalLanguage, topicKey, revisionCount,
         sessionId, status, supersededBy, validFrom, validUntil, progress, source, commitHash, relatedCommits, relatedEntities,
         attachments, sourceDetail, valueCategory, admissionState, admissionReason, visibility, sharedWithAgentIds,
         createdByAgentId, writeGeneration, spatialContext, executionOutcome)
      VALUES
        (@id, @entityName, @type, @title, @narrative, @facts, @filesModified, @concepts, @tokens,
         @createdAt, @updatedAt, @projectId, @hasCausalLanguage, @topicKey, @revisionCount,
         @sessionId, @status, @supersededBy, @validFrom, @validUntil, @progress, @source, @commitHash, @relatedCommits, @relatedEntities,
         @attachments, @sourceDetail, @valueCategory, @admissionState, @admissionReason, @visibility, @sharedWithAgentIds,
         @createdByAgentId, @writeGeneration, @spatialContext, @executionOutcome)
      ON CONFLICT(id) DO UPDATE SET
        entityName = excluded.entityName,
        type = excluded.type,
        title = excluded.title,
        narrative = excluded.narrative,
        facts = excluded.facts,
        filesModified = excluded.filesModified,
        concepts = excluded.concepts,
        tokens = excluded.tokens,
        createdAt = excluded.createdAt,
        updatedAt = excluded.updatedAt,
        projectId = excluded.projectId,
        hasCausalLanguage = excluded.hasCausalLanguage,
        topicKey = excluded.topicKey,
        revisionCount = excluded.revisionCount,
        sessionId = excluded.sessionId,
        status = excluded.status,
        supersededBy = excluded.supersededBy,
        validFrom = excluded.validFrom,
        validUntil = excluded.validUntil,
        progress = excluded.progress,
        source = excluded.source,
        commitHash = excluded.commitHash,
        relatedCommits = excluded.relatedCommits,
        relatedEntities = excluded.relatedEntities,
        attachments = excluded.attachments,
        sourceDetail = excluded.sourceDetail,
        valueCategory = excluded.valueCategory,
        admissionState = excluded.admissionState,
        admissionReason = excluded.admissionReason,
        visibility = excluded.visibility,
        sharedWithAgentIds = excluded.sharedWithAgentIds,
        createdByAgentId = excluded.createdByAgentId,
        writeGeneration = excluded.writeGeneration,
        spatialContext = excluded.spatialContext,
        executionOutcome = excluded.executionOutcome
    `;

export function writeObservationInTransaction(db: any, obs: Observation, prepared?: {
  insert: any; selectById: any; verifiedHash: any;
}): void {
  if (obs.topicKey) {
    const row = (prepared?.selectById ?? db.prepare(`SELECT * FROM observations WHERE id = ?`)).get(obs.id);
    const existingObservation = row ? rowToObs(row) : undefined;
    if (existingObservation) capturePriorTopicRevision(db, existingObservation, obs);
  }
  (prepared?.insert ?? db.prepare(OBSERVATION_INSERT_SQL)).run(obsToRow(obs));
  const id = String(obs.id);
  const previousHash = (prepared?.verifiedHash ?? db.prepare(`
      SELECT verified_hash FROM memory_feedback_states
      WHERE project_id = ? AND candidate_kind = 'observation' AND candidate_id = ? AND verified_hash IS NOT NULL
    `)).get(obs.projectId, id);
  if (previousHash) reviewEditedObservation(db, obs.projectId, id, previousHash.verified_hash);
}

export function enqueueMaintenanceInTransaction(
  db: any, input: Parameters<NonNullable<StoreTransaction['enqueueMaintenanceJob']>>[0],
): void {
  const payloadJson = JSON.stringify(input.payload ?? {});
  const now = Date.now();
  const existing = db.prepare(`
    SELECT id, status FROM maintenance_jobs
    WHERE project_id = ? AND kind = ? AND dedupe_key = ?
      AND status IN ('pending', 'running', 'retry')
    LIMIT 1
  `).get(input.projectId, input.kind, input.dedupeKey);
  if (existing) {
    if (existing.status === 'running') {
      db.prepare(`
        UPDATE maintenance_jobs
        SET rerun_requested = 1, payload_json = ?, updated_at = ?
        WHERE id = ?
      `).run(payloadJson, now, existing.id);
    } else if (existing.status === 'pending') {
      // Keep latest payload (e.g. update -> delete transition) without losing dedupe.
      db.prepare(`
        UPDATE maintenance_jobs
        SET payload_json = ?, updated_at = ?
        WHERE id = ?
      `).run(payloadJson, now, existing.id);
    } else if (existing.status === 'retry' && input.kind !== 'vector-backfill') {
      // Preserve retry cooldown for vector-backfill, but refresh non-vector payloads.
      db.prepare(`
        UPDATE maintenance_jobs
        SET payload_json = ?, updated_at = ?
        WHERE id = ?
      `).run(payloadJson, now, existing.id);
    }
    return;
  }
  if (input.kind === 'vector-backfill') {
    const failed = db.prepare(`
      SELECT id FROM maintenance_jobs
      WHERE project_id = ? AND kind = ? AND dedupe_key = ? AND status = 'failed'
      ORDER BY updated_at DESC LIMIT 1
    `).get(input.projectId, input.kind, input.dedupeKey);
    if (failed) {
      db.prepare(`
        UPDATE maintenance_jobs
        SET status = 'pending', attempts = 0, payload_json = ?, run_after = ?,
            lease_owner = NULL, lease_expires_at = NULL, last_error = NULL,
            rerun_requested = 0, updated_at = ?
        WHERE id = ?
      `).run(payloadJson, now, now, failed.id);
      return;
    }
  }
  db.prepare(`
    INSERT INTO maintenance_jobs (
      id, project_id, kind, dedupe_key, payload_json, status, attempts,
      max_attempts, run_after, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'pending', 0, 8, ?, ?, ?)
  `).run(randomUUID(), input.projectId, input.kind, input.dedupeKey, payloadJson, now, now, now);
}

// ── SqliteBackend ──────────────────────────────────────────────────

export class SqliteBackend implements ObservationStore {
  private db: any = null;
  private dataDir: string = '';
  private knownGeneration: number = 0;

  // Async mutex for serializing atomic() calls on the single connection
  private _atomicQueue: Promise<unknown> = Promise.resolve();

  // Prepared statements (lazy-initialized after db open)
  private stmtInsert: any = null;
  private stmtVerifiedHash: any = null;
  private stmtSetStatus: any = null;
  private stmtSetStatusIfCurrent: any = null;
  private stmtDelete: any = null;
  private stmtSelectAll: any = null;
  private stmtSelectById: any = null;
  private stmtSelectByProject: any = null;
  private stmtSelectByProjectStatus: any = null;
  private stmtSelectByProjectAfterId: any = null;
  private stmtSelectByProjectStatusAfterId: any = null;
  private stmtSelectByProjectNewest: any = null;
  private stmtSelectByProjectStatusNewest: any = null;
  private stmtCountByProject: any = null;
  private stmtCountByProjectStatus: any = null;
  private stmtCountByProjectVisible: any = null;
  private stmtCountByProjectStatusVisible: any = null;
  private stmtCountAll: any = null;
  private stmtSelectByTopicKey: any = null;
  private stmtSelectGeneration: any = null;
  private stmtBumpGeneration: any = null;
  private stmtGetMeta: any = null;
  private stmtSetMeta: any = null;

  async init(dataDir: string): Promise<void> {
    this.dataDir = dataDir;

    // Use shared database handle (opens DB, creates all tables, sets pragmas)
    this.db = getDatabase(dataDir);

    // Prepare statements
    this.stmtInsert = this.db.prepare(OBSERVATION_INSERT_SQL);
    this.stmtVerifiedHash = this.db.prepare(`
      SELECT verified_hash FROM memory_feedback_states
      WHERE project_id = ? AND candidate_kind = 'observation' AND candidate_id = ? AND verified_hash IS NOT NULL
    `);
    this.stmtSetStatus = this.db.prepare(`
      UPDATE observations
      SET status = ?,
          validUntil = CASE WHEN ? IN ('resolved', 'archived') THEN COALESCE(validUntil, ?) ELSE NULL END,
          supersededBy = CASE WHEN ? = 'active' THEN NULL ELSE supersededBy END
      WHERE id = ?
    `);
    this.stmtSetStatusIfCurrent = this.db.prepare(`
      UPDATE observations
      SET status = ?,
          validUntil = CASE WHEN ? IN ('resolved', 'archived') THEN COALESCE(validUntil, ?) ELSE NULL END,
          supersededBy = CASE WHEN ? = 'active' THEN NULL ELSE supersededBy END
      WHERE id = ? AND status = ?
    `);
    this.stmtDelete = this.db.prepare(`DELETE FROM observations WHERE id = ?`);
    this.stmtSelectAll = this.db.prepare(`SELECT * FROM observations`);
    this.stmtSelectById = this.db.prepare(`SELECT * FROM observations WHERE id = ?`);
    this.stmtSelectByProject = this.db.prepare(`
      SELECT * FROM observations WHERE projectId = ?
      ORDER BY id ASC LIMIT ? OFFSET ?
    `);
    this.stmtSelectByProjectStatus = this.db.prepare(`
      SELECT * FROM observations WHERE projectId = ? AND status = ?
      ORDER BY id ASC LIMIT ? OFFSET ?
    `);
    this.stmtSelectByProjectAfterId = this.db.prepare(`
      SELECT * FROM observations WHERE projectId = ? AND id > ?
      ORDER BY id ASC LIMIT ?
    `);
    this.stmtSelectByProjectStatusAfterId = this.db.prepare(`
      SELECT * FROM observations WHERE projectId = ? AND status = ? AND id > ?
      ORDER BY id ASC LIMIT ?
    `);
    this.stmtSelectByProjectNewest = this.db.prepare(`
      SELECT * FROM observations WHERE projectId = ?
      ORDER BY createdAt DESC, id DESC LIMIT ? OFFSET ?
    `);
    this.stmtSelectByProjectStatusNewest = this.db.prepare(`
      SELECT * FROM observations WHERE projectId = ? AND status = ?
      ORDER BY createdAt DESC, id DESC LIMIT ? OFFSET ?
    `);
    this.stmtCountByProject = this.db.prepare(
      `SELECT COUNT(*) AS count FROM observations WHERE projectId = ?`,
    );
    this.stmtCountByProjectStatus = this.db.prepare(
      `SELECT COUNT(*) AS count FROM observations WHERE projectId = ? AND status = ?`,
    );
    this.stmtCountByProjectVisible = this.db.prepare(
      `SELECT COUNT(*) AS count FROM observations WHERE projectId = ? AND (visibility IS NULL OR visibility = 'project')`,
    );
    this.stmtCountByProjectStatusVisible = this.db.prepare(
      `SELECT COUNT(*) AS count FROM observations WHERE projectId = ? AND status = ? AND (visibility IS NULL OR visibility = 'project')`,
    );
    this.stmtCountAll = this.db.prepare(`SELECT COUNT(*) AS count FROM observations`);
    this.stmtSelectByTopicKey = this.db.prepare(
      `SELECT * FROM observations WHERE projectId = ? AND topicKey = ? ORDER BY id ASC LIMIT 1`,
    );
    this.stmtSelectGeneration = this.db.prepare(`SELECT value FROM meta WHERE key = 'storage_generation'`);
    this.stmtBumpGeneration = this.db.prepare(`UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'storage_generation'`);
    this.stmtGetMeta = this.db.prepare(`SELECT value FROM meta WHERE key = ?`);
    this.stmtSetMeta = this.db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`);

    // Existing keys cannot reveal an interrupted text edit. Record only the
    // latest edit in the same transaction, without retaining a copy of the text.
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS observation_vector_edit
      AFTER UPDATE OF title, narrative, facts, projectId ON observations
      WHEN old.title IS NOT new.title OR old.narrative IS NOT new.narrative
        OR old.facts IS NOT new.facts OR old.projectId IS NOT new.projectId
      BEGIN
        DELETE FROM meta WHERE key = 'vector-edit:' || hex(old.projectId) || ':' || old.id;
        INSERT INTO meta(key, value)
          SELECT 'vector-edit:' || hex(new.projectId) || ':' || new.id, hex(randomblob(16))
          WHERE old.title IS NOT new.title OR old.narrative IS NOT new.narrative OR old.facts IS NOT new.facts;
      END;
      CREATE TRIGGER IF NOT EXISTS observation_vector_delete AFTER DELETE ON observations
      BEGIN
        DELETE FROM meta WHERE key = 'vector-edit:' || hex(old.projectId) || ':' || old.id;
      END;
    `);

    // Read initial generation
    this.knownGeneration = this.readGeneration();

    // Migration: if observations table is empty but observations.json exists, import
    await this.migrateFromJsonIfNeeded();
  }

  // ── Internal helpers ─────────────────────────────────────────────

  private readGeneration(): number {
    const row = this.stmtSelectGeneration.get();
    return row ? parseInt(row.value, 10) : 0;
  }

  private bumpGeneration(): void {
    this.stmtBumpGeneration.run();
    this.knownGeneration = this.readGeneration();
  }

  private rawLoadAll(): Observation[] {
    const rows = this.stmtSelectAll.all();
    return rows.map(rowToObs);
  }

  private rawGetById(id: number): Observation | undefined {
    const row = this.stmtSelectById.get(id);
    return row ? rowToObs(row) : undefined;
  }

  private rawFindByTopicKey(projectId: string, topicKey: string): Observation | undefined {
    const row = this.stmtSelectByTopicKey.get(projectId, topicKey);
    return row ? rowToObs(row) : undefined;
  }

  private rawLoadIdCounter(): number {
    const row = this.stmtGetMeta.get('next_id');
    return row ? parseInt(row.value, 10) : 1;
  }

  private rawSaveIdCounter(nextId: number): void {
    this.stmtSetMeta.run('next_id', String(nextId));
  }

  // ── Migration ────────────────────────────────────────────────────

  private async migrateFromJsonIfNeeded(): Promise<void> {
    const jsonPath = path.join(this.dataDir, 'observations.json');
    if (!fs.existsSync(jsonPath)) return;

    await withFileLock(this.dataDir, async () => {
      // Re-check under the cross-process lock. Another initializer may have
      // completed the migration while this process was waiting.
      const count = this.db.prepare(`SELECT COUNT(*) AS cnt FROM observations`).get();
      if (count.cnt > 0) return;

      const raw = fs.readFileSync(jsonPath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        throw new Error('[memorix] observations.json migration refused: expected a JSON array');
      }
      const observations = parsed as Observation[];
      if (observations.length === 0) return;
      if (observations.some((obs) => !obs || !Number.isSafeInteger(obs.id) || obs.id < 1 || typeof obs.projectId !== 'string')) {
        throw new Error('[memorix] observations.json migration refused: invalid observation record');
      }

      console.error(`[memorix] Migrating ${observations.length} observations from JSON to SQLite...`);

      // The SQLite transaction makes the migration all-or-nothing. The JSON
      // source remains intact until an operator explicitly removes it.
      const insertMany = this.db.transaction((obsList: Observation[]) => {
        for (const obs of obsList) {
          this.writeObservation(obs);
        }

        const counterPath = path.join(this.dataDir, 'counter.json');
        let counterNextId: number | undefined;
        if (fs.existsSync(counterPath)) {
          const counterData = JSON.parse(fs.readFileSync(counterPath, 'utf-8')) as { nextId?: unknown; next_id?: unknown };
          const candidate = counterData.nextId ?? counterData.next_id;
          if (candidate !== undefined && (!Number.isSafeInteger(candidate) || Number(candidate) < 1)) {
            throw new Error('[memorix] counter.json migration refused: nextId must be a positive integer');
          }
          counterNextId = candidate === undefined ? undefined : Number(candidate);
        }
        const maxId = Math.max(...obsList.map((obs) => obs.id));
        this.rawSaveIdCounter(Math.max(counterNextId ?? 1, maxId + 1));
        this.bumpGeneration();
      });
      insertMany(observations);

      console.error(`[memorix] Migration complete. ${observations.length} observations now in SQLite.`);
    });
  }

  // ── Public read ──────────────────────────────────────────────────

  async loadAll(): Promise<Observation[]> {
    return this.rawLoadAll();
  }

  async loadByProject(
    projectId: string,
    options: { status?: string; limit?: number; offset?: number; afterId?: number; newestFirst?: boolean } = {},
  ): Promise<Observation[]> {
    const limit = options.limit == null ? -1 : Math.max(1, Math.floor(options.limit));
    const offset = options.offset == null ? 0 : Math.max(0, Math.floor(options.offset));
    const afterId = options.afterId == null ? null : Math.max(0, Math.floor(options.afterId));
    const newestFirst = options.newestFirst === true && afterId === null;
    const rows = afterId === null
      ? (newestFirst
        ? (options.status
          ? this.stmtSelectByProjectStatusNewest.all(projectId, options.status, limit, offset)
          : this.stmtSelectByProjectNewest.all(projectId, limit, offset))
        : (options.status
          ? this.stmtSelectByProjectStatus.all(projectId, options.status, limit, offset)
          : this.stmtSelectByProject.all(projectId, limit, offset)))
      : (options.status
        ? this.stmtSelectByProjectStatusAfterId.all(projectId, options.status, afterId, limit)
        : this.stmtSelectByProjectAfterId.all(projectId, afterId, limit));
    return rows.map(rowToObs);
  }

  consolidationProtectedIds(projectId: string, ids: number[]): Set<number> {
    if (!ids.length) return new Set();
    // Use this store's connection both during preview and under BEGIN IMMEDIATE.
    // The candidate IDs come from a single bounded project page.
    const rows = this.db.prepare(`
      WITH candidates(id) AS (SELECT value FROM json_each(@ids))
      SELECT r.id FROM candidates r
      LEFT JOIN memory_feedback_states f ON f.project_id = @projectId
        AND f.candidate_kind = 'observation' AND f.candidate_id = CAST(r.id AS TEXT)
      LEFT JOIN evidence_cards c ON c.project_id = @projectId
        AND c.candidate_kind = 'observation' AND c.candidate_id = CAST(r.id AS TEXT)
      WHERE f.candidate_id IS NOT NULL OR c.status <> 'active' OR c.freshness <> 'current'
        OR c.verification <> 'unverified'
        OR EXISTS (SELECT 1 FROM evidence_card_events e WHERE e.card_id = c.id AND e.kind = 'source-policy')
        OR EXISTS (SELECT 1 FROM observation_code_refs ref
          WHERE ref.projectId = @projectId AND ref.observationId = r.id)
        OR EXISTS (SELECT 1 FROM media_asset_links link
          WHERE link.project_id = @projectId AND link.observation_id = r.id)
        OR EXISTS (SELECT 1 FROM long_term_memory_evidence l WHERE l.kind = 'observation'
          AND l.referenceId = 'obs:' || @projectId || ':' || r.id)
      UNION
      SELECT CAST(substr(e.evidenceId, 13) AS INTEGER) FROM knowledge_claim_evidence e
        JOIN knowledge_claims k ON k.id = e.claimId
        WHERE k.projectId = @projectId AND e.evidenceKind = 'observation'
          AND e.evidenceId IN (SELECT 'observation:' || id FROM candidates)
      UNION
      SELECT s.value FROM mini_skills m, json_each(m.sourceObservationIds) s
        WHERE m.projectId = @projectId AND s.value IN (SELECT id FROM candidates)
    `).all({ ids: JSON.stringify(ids), projectId });
    return new Set(rows.map((row: { id: number }) => Number(row.id)));
  }

  visitSpatialEvents(projectId: string, entityName: string, visit: (event: Observation) => void): void {
    const page = this.db.prepare(`
      SELECT * FROM observations
      WHERE projectId = ? AND entityName = ? AND spatialContext IS NOT NULL AND id > ?
        AND (visibility IS NULL OR visibility = 'project')
      ORDER BY id LIMIT 64
    `);
    // Keep a single read snapshot even when another process appends late frames.
    this.db.transaction(() => {
      let afterId = 0;
      while (true) {
        const rows = page.all(projectId, entityName, afterId);
        for (const row of rows) visit(rowToObs(row));
        if (rows.length < 64) return;
        afterId = rows[rows.length - 1].id;
      }
    })();
  }

  timelinePage(anchor: Observation, direction: 'before' | 'after', limit: number): Observation[] {
    const comparison = direction === 'before' ? '<' : '>';
    const order = direction === 'before' ? 'DESC' : 'ASC';
    return this.db.prepare(`
      SELECT * FROM observations WHERE projectId = ? AND (createdAt, id) ${comparison} (?, ?)
      ORDER BY createdAt ${order}, id ${order} LIMIT ?
    `).all(anchor.projectId, anchor.createdAt, anchor.id, limit).map(rowToObs);
  }

  async listRecent(options: PersistentBrowseOptions = {}): Promise<Observation[]> {
    const projectIds = options.projectId == null
      ? undefined
      : (Array.isArray(options.projectId) ? options.projectId : [options.projectId]);
    if (projectIds && projectIds.length === 0) return [];

    const where: string[] = [];
    const params: unknown[] = [];
    if (projectIds) {
      where.push(`projectId IN (${projectIds.map(() => '?').join(', ')})`);
      params.push(...projectIds);
    }
    const status = options.status ?? 'active';
    if (status !== 'all') {
      where.push('status = ?');
      params.push(status);
    }
    if (options.type) {
      where.push('type = ?');
      params.push(options.type);
    } else if (options.excludeProbe) {
      where.push(`type <> 'probe'`);
    }
    if (options.source) {
      where.push('source = ?');
      params.push(options.source);
    }
    const captures = hookCaptureClauses(options);
    where.push(...captures.clauses);
    params.push(...captures.params);

    const requestedLimit = Number.isFinite(options.limit) ? Math.floor(options.limit!) : 20;
    const limit = Math.max(1, Math.min(requestedLimit, 100_000));
    params.push(limit);

    const rows = this.db.prepare(`
      SELECT * FROM observations
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY createdAt DESC, id DESC
      LIMIT ?
    `).all(...params);
    return rows.map(rowToObs);
  }

  async findByTopicKey(projectId: string, topicKey: string): Promise<Observation | undefined> {
    return this.rawFindByTopicKey(projectId, topicKey);
  }

  async getById(id: number): Promise<Observation | undefined> {
    return this.rawGetById(id);
  }

  async countByProject(projectId: string, options: { status?: string; visibility?: 'project' } = {}): Promise<number> {
    const row = options.visibility === 'project'
      ? (options.status
        ? this.stmtCountByProjectStatusVisible.get(projectId, options.status)
        : this.stmtCountByProjectVisible.get(projectId))
      : options.status
        ? this.stmtCountByProjectStatus.get(projectId, options.status)
        : this.stmtCountByProject.get(projectId);
    return Number(row?.count ?? 0);
  }

  async loadIdCounter(): Promise<number> {
    return this.rawLoadIdCounter();
  }

  async existingCommitHashes(projectId: string, hashes: readonly string[]): Promise<Set<string>> {
    const found = new Set<string>();
    const unique = [...new Set(hashes.filter(Boolean))];
    for (let offset = 0; offset < unique.length; offset += 500) {
      const batch = unique.slice(offset, offset + 500);
      const rows = this.db.prepare(`
        SELECT DISTINCT commitHash FROM observations
        WHERE projectId = ? AND commitHash IN (${batch.map(() => '?').join(',')})
      `).all(projectId, ...batch);
      for (const row of rows) found.add(row.commitHash);
    }
    return found;
  }

  projectIdPage(projectId: string, afterId: number, limit: number): number[] {
    return this.db.prepare('SELECT id FROM observations WHERE projectId = ? AND id > ? ORDER BY id LIMIT ?')
      .all(projectId, afterId, limit).map((row: {id:number}) => row.id);
  }

  async countAll(): Promise<number> {
    return Number(this.stmtCountAll.get()?.count ?? 0);
  }

  async listProjectIds(): Promise<string[]> {
    return (this.db.prepare('SELECT DISTINCT projectId FROM observations ORDER BY projectId').all() as Array<{ projectId?: string }>)
      .map((row) => row.projectId)
      .filter((projectId): projectId is string => Boolean(projectId));
  }

  async migrateProjectIds(aliasIds: readonly string[], canonicalId: string): Promise<number> {
    const sourceIds = [...new Set(aliasIds.filter((projectId) => projectId && projectId !== canonicalId))];
    if (sourceIds.length === 0) return 0;

    return retrySqliteBusy(async () => {
      const placeholders = sourceIds.map(() => '?').join(', ');
      const result = this.db.prepare(
        `UPDATE observations SET projectId = ? WHERE projectId IN (${placeholders})`,
      ).run(canonicalId, ...sourceIds);
      const migrated = Number(result.changes ?? 0);
      if (migrated > 0) this.bumpGeneration();
      return migrated;
    }, 'Migrate observation project IDs');
  }

  async searchLexical(options: SqliteLexicalSearchOptions): Promise<LexicalSearchHit[]> {
    return searchObservationLexically(this.db, options).map((hit) => ({
      observation: rowToObs(hit.row),
      score: hit.score,
    }));
  }

  async findExactTitle(options: ExactTitleSearchOptions): Promise<Observation[]> {
    const projectIds = options.projectId == null
      ? undefined
      : (Array.isArray(options.projectId) ? options.projectId : [options.projectId]);
    if (projectIds && projectIds.length === 0) return [];
    const clauses = ['title = ?'];
    const params: unknown[] = [options.query];
    if (projectIds) {
      clauses.push(`projectId IN (${projectIds.map(() => '?').join(', ')})`);
      params.push(...projectIds);
    }
    if (options.status && options.status !== 'all') {
      clauses.push('status = ?');
      params.push(options.status);
    }
    if (options.type) {
      clauses.push('type = ?');
      params.push(options.type);
    }
    if (options.source) {
      clauses.push("COALESCE(source, 'agent') = ?");
      params.push(options.source);
    }
    const limit = Math.max(1, Math.min(Math.floor(options.limit ?? 40), 10_000));
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    return this.db.prepare(`SELECT * FROM observations WHERE ${clauses.join(' AND ')}
      ORDER BY id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset).map(rowToObs);
  }

  hasLexicalIndex(): boolean {
    return isObservationLexicalIndexEnabled(this.db);
  }

  async rebuildLexicalIndex(): Promise<boolean> {
    return rebuildObservationLexicalIndex(this.db);
  }

  pendingVectorEdits(projectId?: string): Set<number> {
    const prefix = projectId === undefined ? 'vector-edit:' : `vector-edit:${Buffer.from(projectId).toString('hex').toUpperCase()}:`;
    const rows = this.db.prepare('SELECT key FROM meta WHERE key >= ? AND key < ?').all(prefix, prefix + '~');
    return new Set(rows.map(({ key }: { key: string }) => Number(key.slice(key.lastIndexOf(':') + 1))));
  }

  vectorRevision(observation: Observation): VectorRevision {
    const { projectId, id, title, narrative, status, visibility, createdByAgentId } = observation;
    const facts = JSON.stringify(observation.facts ?? []);
    const shared = JSON.stringify(observation.sharedWithAgentIds ?? []);
    const key = `vector-edit:${Buffer.from(projectId).toString('hex').toUpperCase()}:${id}`;
    let token = this.stmtGetMeta.get(key)?.value;
    const isCurrent = () => {
      const row = this.rawGetById(id);
      return !!row && row.projectId === projectId && row.title === title && row.narrative === narrative
        && JSON.stringify(row.facts) === facts && row.status === (status ?? 'active')
        && (row.visibility ?? 'project') === (visibility ?? 'project') && row.createdByAgentId === createdByAgentId
        && JSON.stringify(row.sharedWithAgentIds ?? []) === shared && this.stmtGetMeta.get(key)?.value === token;
    };
    return {
      isCurrent,
      markPersisted: () => {
        if (token && isCurrent()) {
          const result = this.db.prepare('DELETE FROM meta WHERE key = ? AND value = ?').run(key, token);
          if (result.changes) token = undefined;
        }
      },
    };
  }

  // ── Public write (each bumps generation) ─────────────────────────

  private writeObservation(obs: Observation) {
    writeObservationInTransaction(this.db, obs, {
      insert: this.stmtInsert, selectById: this.stmtSelectById, verifiedHash: this.stmtVerifiedHash,
    });
  }

  async insert(obs: Observation): Promise<void> {
    await retrySqliteBusy(async () => {
      this.db.transaction(() => {
        this.writeObservation(obs);
        this.bumpGeneration();
      })();
    }, 'Observation insert');
  }

  async update(obs: Observation): Promise<void> {
    await retrySqliteBusy(async () => {
      this.db.transaction(() => {
        this.writeObservation(obs);
        this.bumpGeneration();
      })();
    }, 'Observation update');
  }

  async remove(id: number): Promise<void> {
    await retrySqliteBusy(async () => {
      this.db.transaction(() => {
        this.stmtDelete.run(id);
        this.bumpGeneration();
      })();
    }, 'Observation remove');
  }

  async bulkReplace(obs: Observation[]): Promise<void> {
    await retrySqliteBusy(async () => {
      const run = this.db.transaction((obsList: Observation[]) => {
        this.db.prepare(`DELETE FROM observations`).run();
        for (const o of obsList) {
          this.writeObservation(o);
        }
        this.bumpGeneration();
      });
      run(obs);
    }, 'Observation bulkReplace');
  }

  async bulkRemoveByIds(ids: number[]): Promise<void> {
    if (ids.length === 0) return;
    await retrySqliteBusy(async () => {
      const run = this.db.transaction((idList: number[]) => {
        const stmt = this.db.prepare(`DELETE FROM observations WHERE id = ?`);
        for (const id of idList) {
          stmt.run(id);
        }
        this.bumpGeneration();
      });
      run(ids);
    }, 'Observation bulkRemoveByIds');
  }

  async saveIdCounter(nextId: number): Promise<void> {
    await retrySqliteBusy(async () => {
      this.rawSaveIdCounter(nextId);
    }, 'Observation saveIdCounter');
  }

  // ── Compound atomic operation ────────────────────────────────────

  async atomic<T>(fn: (tx: StoreTransaction) => Promise<T>): Promise<T> {
    // Serialize concurrent atomic() calls via an async queue.
    // better-sqlite3 is single-connection; nested BEGIN is illegal.
    const run = this._atomicQueue
      .catch(() => undefined)
      .then(async () => {
        await retrySqliteBusy(async () => {
          this.db.prepare('BEGIN IMMEDIATE').run();
        }, 'Observation atomic write');
        try {
          const tx: StoreTransaction = {
            enqueueMaintenanceJob: async (input) => { enqueueMaintenanceInTransaction(this.db, input); },
            loadAll: async () => this.rawLoadAll(),
            getById: async (id) => this.rawGetById(id),
            findByTopicKey: async (projectId, topicKey) => this.rawFindByTopicKey(projectId, topicKey),
            loadIdCounter: async () => this.rawLoadIdCounter(),
            insert: async (obs) => { this.writeObservation(obs); },
            update: async (obs) => { this.writeObservation(obs); },
            setStatus: async (id, status, expectedStatus) => {
              const nowIso = new Date().toISOString();
              const result = expectedStatus === undefined
                ? this.stmtSetStatus.run(status, status, nowIso, status, id)
                : this.stmtSetStatusIfCurrent.run(status, status, nowIso, status, id, expectedStatus);
              return Number(result.changes) > 0;
            },
            remove: async (id) => { this.stmtDelete.run(id); },
            saveAll: async (obs) => {
              this.db.prepare(`DELETE FROM observations`).run();
              for (const o of obs) {
                this.writeObservation(o);
              }
            },
            saveIdCounter: async (nextId) => this.rawSaveIdCounter(nextId),
            getGeneration: async () => this.readGeneration(),
          };
          const result = await fn(tx);
          this.bumpGeneration();
          this.db.prepare('COMMIT').run();
          return result;
        } catch (err) {
          try { this.db.prepare('ROLLBACK').run(); } catch { /* already rolled back */ }
          throw err;
        }
      });

    // Keep the queue alive after failures so one bad transaction does not poison
    // all future atomic() calls.
    this._atomicQueue = run.catch(() => undefined);
    return run;
  }

  // ── Freshness ────────────────────────────────────────────────────

  async ensureFresh(): Promise<boolean> {
    const remoteGen = this.readGeneration();
    if (remoteGen > this.knownGeneration) {
      this.knownGeneration = remoteGen;
      return true; // caller should reload observations[] + rebuild Orama
    }
    return false;
  }

  getGeneration(): number {
    return this.knownGeneration;
  }

  // ── Diagnostics ──────────────────────────────────────────────────

  close(): void {
    // Detach from the shared handle without closing it — other stores
    // (MiniSkillSqliteStore, SessionSqliteStore) may still be using it.
    // Use closeDatabase(dataDir) or closeAllDatabases() for full shutdown.
    this.db = null;
  }

  getBackendName(): 'sqlite' | 'degraded' {
    return 'sqlite';
  }
}
