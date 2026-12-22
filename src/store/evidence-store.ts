import { randomUUID } from 'node:crypto';
import { currentSourcePin, latestSourceEvent, observationHash } from './source-policy.js';
import type { ObservationStore } from './obs-store.js';
import type { Observation } from '../types.js';
import { rowToObs } from './sqlite-store.js';
import { getDatabase } from './sqlite-db.js';
import { retrySqliteBusySync } from './sqlite-reliability.js';

export type EvidenceCandidateKind = 'observation' | 'code' | 'git' | 'test' | 'document' | 'workflow' | 'graph';
export type EvidenceVerification = 'unverified' | 'verified' | 'conflicted';
export type EvidenceFreshness = 'current' | 'stale' | 'unknown';

export interface EvidenceCardRecord {
  id: string;
  projectId: string;
  candidateKind: EvidenceCandidateKind;
  candidateId: string;
  title: string;
  summary: string;
  entityName?: string;
  sourceKind: string;
  sourceRef: string;
  locator?: string;
  capturedHash?: string;
  sessionId?: string;
  status: string;
  verification: EvidenceVerification;
  freshness: EvidenceFreshness;
  staleReason?: string;
  files: string[];
  relatedEntities: string[];
  createdAt: string;
  updatedAt: string;
}

export interface EvidenceCardEvent {
  id: string;
  projectId: string;
  cardId: string;
  kind: string;
  detail?: string;
  createdAt: string;
}

function safeJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value.length === 0) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function rowToCard(row: any): EvidenceCardRecord {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    candidateKind: row.candidate_kind,
    candidateId: String(row.candidate_id),
    title: String(row.title),
    summary: String(row.summary ?? ''),
    ...(row.entity_name ? { entityName: String(row.entity_name) } : {}),
    sourceKind: String(row.source_kind),
    sourceRef: String(row.source_ref),
    ...(row.locator ? { locator: String(row.locator) } : {}),
    ...(row.captured_hash ? { capturedHash: String(row.captured_hash) } : {}),
    ...(row.session_id ? { sessionId: String(row.session_id) } : {}),
    status: String(row.status ?? 'active'),
    verification: row.verification,
    freshness: row.freshness,
    ...(row.stale_reason ? { staleReason: String(row.stale_reason) } : {}),
    files: safeJson(row.files_json, []),
    relatedEntities: safeJson(row.related_entities_json, []),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function sourceKind(observation: Observation): string {
  if (observation.source === 'git' || observation.sourceDetail === 'git-ingest') return 'git';
  if (observation.sourceDetail === 'hook') return 'hook';
  return observation.source ?? 'agent';
}

// Cards are asynchronous projections. A visibility change or deletion can
// precede a projection update, so authorize from SQLite before applying LIMIT.
const sharedCard = `(evidence_cards.candidate_kind <> 'observation' OR EXISTS (
  SELECT 1 FROM observations o
  WHERE o.id = evidence_cards.candidate_id AND o.projectId = evidence_cards.project_id
    AND (o.visibility IS NULL OR o.visibility = 'project')
))`;

/** SQLite-backed provenance cards used by MCP, CLI, and Dashboard surfaces. */
export class EvidenceCardStore {
  private db: any = null;

  async init(dataDir: string): Promise<void> {
    this.db = retrySqliteBusySync(() => getDatabase(dataDir), 'EvidenceCardStore init');
  }

  private requireDb(): any {
    if (!this.db) throw new Error('EvidenceCardStore is not initialized.');
    return this.db;
  }

  upsertObservation(observation: Observation): EvidenceCardRecord {
    const db = this.requireDb();
    const now = new Date().toISOString();
    const card: EvidenceCardRecord = {
      id: `evidence:observation:${observation.projectId}:${observation.id}`,
      projectId: observation.projectId,
      candidateKind: 'observation',
      candidateId: String(observation.id),
      title: observation.title,
      summary: observation.narrative.slice(0, 500),
      entityName: observation.entityName,
      sourceKind: sourceKind(observation),
      sourceRef: `observation:${observation.id}`,
      locator: observation.filesModified?.join(', ') || `observation:${observation.id}`,
      capturedHash: observationHash(observation),
      ...(observation.sessionId ? { sessionId: observation.sessionId } : {}),
      status: observation.status ?? 'active',
      verification: db.prepare(`
        SELECT CASE WHEN recall_hold IS NOT NULL THEN 'conflicted'
          WHEN verified_hash IS NOT NULL THEN 'verified' ELSE 'unverified' END AS verdict
        FROM memory_feedback_states WHERE project_id = ? AND candidate_kind = 'observation' AND candidate_id = ?
      `).get(observation.projectId, String(observation.id))?.verdict
        ?? (observation.status === 'resolved' ? 'verified' : 'unverified'),
      freshness: 'current',
      files: observation.filesModified ?? [],
      relatedEntities: observation.relatedEntities ?? [],
      createdAt: observation.createdAt,
      updatedAt: now,
    };
    retrySqliteBusySync(() => {
      db.prepare(`
      INSERT INTO evidence_cards (
        id, project_id, candidate_kind, candidate_id, title, summary, entity_name,
        source_kind, source_ref, locator, captured_hash, session_id, status,
        verification, freshness, stale_reason, files_json, related_entities_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
      ON CONFLICT(project_id, candidate_kind, candidate_id) DO UPDATE SET
        title = excluded.title,
        summary = excluded.summary,
        entity_name = excluded.entity_name,
        source_kind = excluded.source_kind,
        source_ref = excluded.source_ref,
        locator = excluded.locator,
        captured_hash = excluded.captured_hash,
        session_id = excluded.session_id,
        status = excluded.status,
        freshness = CASE WHEN evidence_cards.captured_hash = excluded.captured_hash
          THEN evidence_cards.freshness ELSE 'current' END,
        stale_reason = CASE WHEN evidence_cards.captured_hash = excluded.captured_hash
          THEN evidence_cards.stale_reason ELSE NULL END,
        files_json = excluded.files_json,
        related_entities_json = excluded.related_entities_json,
        updated_at = excluded.updated_at
    `).run(
        card.id,
        card.projectId,
        card.candidateKind,
        card.candidateId,
        card.title,
        card.summary,
        card.entityName ?? null,
        card.sourceKind,
        card.sourceRef,
        card.locator ?? null,
        card.capturedHash ?? null,
        card.sessionId ?? null,
        card.status,
        card.verification,
        card.freshness,
        JSON.stringify(card.files),
        JSON.stringify(card.relatedEntities),
        card.createdAt,
        card.updatedAt,
      );
    }, 'EvidenceCardStore upsertObservation');
    return this.get(card.projectId, card.candidateKind, card.candidateId) ?? card;
  }

  get(projectId: string, candidateKind: EvidenceCandidateKind, candidateId: string): EvidenceCardRecord | undefined {
    const row = this.requireDb().prepare(`
      SELECT * FROM evidence_cards WHERE project_id = ? AND candidate_kind = ? AND candidate_id = ? AND ${sharedCard}
    `).get(projectId, candidateKind, candidateId);
    return row ? rowToCard(row) : undefined;
  }

  list(projectId: string, options: { limit?: number; freshness?: EvidenceFreshness; status?: string } = {}): EvidenceCardRecord[] {
    const limit = Math.min(100, Math.max(1, Math.floor(options.limit ?? 20)));
    const clauses = ['project_id = ?', sharedCard];
    const args: unknown[] = [projectId];
    if (options.freshness) { clauses.push('freshness = ?'); args.push(options.freshness); }
    if (options.status) { clauses.push('status = ?'); args.push(options.status); }
    args.push(limit);
    const rows = this.requireDb().prepare(`
      SELECT * FROM evidence_cards WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT ?
    `).all(...args);
    return rows.map(rowToCard);
  }

  syncObservations(observations: Observation[]): EvidenceCardRecord[] {
    return observations.filter(o => (o.visibility ?? 'project') === 'project')
      .map(observation => this.upsertObservation(observation));
  }

  /** Bound memory for explicit CLI/MCP sync, including large lazy projects. */
  async syncProject(store: ObservationStore, projectId: string, preview = 0) {
    const previewIds: string[] = [];
    let synced = 0;
    let afterId = 0;
    for (;;) {
      const page = await store.loadByProject(projectId, { afterId, limit: 128 });
      for (const observation of page) {
        afterId = observation.id;
        if (observation.projectId !== projectId || (observation.visibility ?? 'project') !== 'project') continue;
        const card = this.upsertObservation(observation);
        synced++;
        if (previewIds.length < preview) previewIds.push(card.candidateId);
      }
      if (page.length < 128) break;
    }
    // Recheck after all asynchronous pages in case a preview row became private.
    const cards = previewIds.flatMap(id => this.get(projectId, 'observation', id) ?? []);
    return { synced, cards };
  }

  markStaleForPaths(projectId: string, paths: string[], reason = 'source file changed'): number {
    const normalized = new Set(paths.map((value) => value.replace(/\\/g, '/').toLowerCase()));
    if (normalized.size === 0) return 0;
    const db = this.requireDb();
    const page = db.prepare(`SELECT id, files_json FROM evidence_cards
      WHERE project_id = ? AND freshness != 'stale' AND id > ? AND ${sharedCard}
      ORDER BY id LIMIT 128`);
    const update = db.prepare(`
      UPDATE evidence_cards SET freshness = 'stale', stale_reason = ?, updated_at = ?
      WHERE id = ?
    `);
    const now = new Date().toISOString();
    const run = db.transaction(() => {
      let changed = 0;
      let cursor = '';
      for (;;) {
        const rows = page.all(projectId, cursor);
        for (const row of rows) {
          cursor = row.id;
          const files = safeJson<string[]>(row.files_json, []);
          if (!files.some(file => normalized.has(file.replace(/\\/g, '/').toLowerCase()))) continue;
          update.run(reason, now, row.id);
          changed++;
        }
        if (rows.length < 128) return changed;
      }
    });
    return retrySqliteBusySync(() => run(), 'EvidenceCardStore markStaleForPaths');
  }

  /**
   * Idempotently mark an observation's evidence card as stale without mutating
   * the canonical observation record. Returns true only when state changed.
   */
  markObservationStale(
    observation: Observation,
    reason: string,
    eventKind = 'sleep-reflection-stale',
  ): boolean {
    const existing = this.get(observation.projectId, 'observation', String(observation.id))
      ?? this.upsertObservation(observation);
    if (existing.freshness === 'stale' && existing.staleReason === reason) {
      return false;
    }
    const db = this.requireDb();
    const now = new Date().toISOString();
    const run = db.transaction(() => {
      db.prepare(`
        UPDATE evidence_cards SET freshness = 'stale', stale_reason = ?, updated_at = ?
        WHERE project_id = ? AND id = ?
      `).run(reason, now, observation.projectId, existing.id);
      db.prepare(`
        INSERT INTO evidence_card_events (id, project_id, card_id, kind, detail, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(randomUUID(), observation.projectId, existing.id, eventKind, reason.slice(0, 2_000), now);
    });
    retrySqliteBusySync(() => run(), 'EvidenceCardStore markObservationStale');
    return true;
  }

  /** Remove an evidence card (and cascaded events) when its canonical record is deleted. */
  deleteByCandidate(projectId: string, candidateKind: EvidenceCandidateKind, candidateId: string): boolean {
    const result = retrySqliteBusySync(
      () => this.requireDb().prepare(`
        DELETE FROM evidence_cards WHERE project_id = ? AND candidate_kind = ? AND candidate_id = ?
      `).run(projectId, candidateKind, candidateId),
      'EvidenceCardStore deleteByCandidate',
    );
    return Number(result.changes) > 0;
  }

  setVerification(projectId: string, cardId: string, verification: EvidenceVerification): void {
    retrySqliteBusySync(() => {
      this.requireDb().prepare(`
        UPDATE evidence_cards SET verification = ?, updated_at = ? WHERE project_id = ? AND id = ?
      `).run(verification, new Date().toISOString(), projectId, cardId);
    }, 'EvidenceCardStore setVerification');
  }

  /** Start at policy events, never the full project corpus. Only read rows that
   * still match the pin and are shared with this exact workspace. */
  *refreshSources(projectId: string, workspace: string): Generator<Observation> {
    const db = this.requireDb();
    const page = db.prepare(`
      SELECT DISTINCT card_id FROM evidence_card_events
      WHERE project_id = ? AND kind = 'source-policy' AND card_id > ?
      ORDER BY card_id LIMIT 64
    `);
    const source = db.prepare(`
      SELECT o.* FROM evidence_cards c JOIN observations o ON o.id = c.candidate_id AND o.projectId = c.project_id
      WHERE c.id = ? AND c.project_id = ? AND c.candidate_kind = 'observation'
        AND c.captured_hash = ? AND (o.visibility IS NULL OR o.visibility = 'project') AND o.status = 'active'
    `);
    let cursor = '';
    for (;;) {
      const rows = page.all(projectId, cursor);
      for (const { card_id: id } of rows) {
        cursor = id;
        const pin = this.sourcePin(projectId, id)?.pin;
        if (pin?.onRefresh !== true || pin.workspace !== workspace) continue;
        const row = source.get(id, projectId, pin.observation);
        if (!row) continue;
        const observation = rowToObs(row);
        if (observationHash(observation) === pin.observation) yield observation;
      }
      if (rows.length < 64) return;
    }
  }

  lastCheck(projectId: string, cardId: string, workspace: string) {
    return latestSourceEvent(this.requireDb(), projectId, cardId, 'source-check:' + workspace);
  }

  recordSourceCheck(projectId: string, cardId: string, workspace: string, pinId: string,
    previous: string | undefined, detail: string, automatic: boolean): void {
    const commit = this.requireDb().transaction(() => {
      // An older asynchronous read must never clear a newer hold or displace a new pin.
      if (this.sourcePin(projectId, cardId)?.id !== pinId) throw new Error('Source pin changed during review.');
      const last = this.lastCheck(projectId, cardId, workspace);
      if (automatic && last?.detail === detail) return;
      if (last?.id !== previous) throw new Error('Concurrent source review. Repeat the check.');
      this.recordEvent(projectId, cardId, 'source-check:' + workspace, detail);
    });
    retrySqliteBusySync(() => commit(), 'EvidenceCardStore recordSourceCheck');
  }

  sourcePin(projectId: string, cardId: string) {
    return currentSourcePin(this.requireDb(), projectId, cardId);
  }

  recordEvent(projectId: string, cardId: string, kind: string, detail?: string): EvidenceCardEvent {
    const event: EvidenceCardEvent = {
      id: randomUUID(),
      projectId,
      cardId,
      kind,
      ...(detail ? { detail: detail.slice(0, 2_000) } : {}),
      createdAt: new Date().toISOString(),
    };
    retrySqliteBusySync(() => {
      this.requireDb().prepare(`
        INSERT INTO evidence_card_events (id, project_id, card_id, kind, detail, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(event.id, event.projectId, event.cardId, event.kind, event.detail ?? null, event.createdAt);
    }, 'EvidenceCardStore recordEvent');
    return event;
  }

  listEvents(cardId: string, limit = 50): EvidenceCardEvent[] {
    const rows = this.requireDb().prepare(`
      SELECT e.* FROM evidence_card_events e JOIN evidence_cards
        ON evidence_cards.id = e.card_id AND evidence_cards.project_id = e.project_id
      WHERE e.card_id = ? AND ${sharedCard} ORDER BY e.created_at DESC, e.rowid DESC LIMIT ?
    `).all(cardId, Math.min(200, Math.max(1, Math.floor(limit))));
    return rows.map((row: any) => ({
      id: String(row.id), projectId: String(row.project_id), cardId: String(row.card_id),
      kind: String(row.kind), ...(row.detail ? { detail: String(row.detail) } : {}),
      createdAt: String(row.created_at),
    }));
  }
}

export function buildEvidenceCardId(projectId: string, candidateKind: EvidenceCandidateKind, candidateId: string): string {
  return `evidence:${candidateKind}:${projectId}:${candidateId}`;
}
