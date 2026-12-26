import { sanitizeCredentials } from '../memory/secret-filter.js';
import type { Observation } from '../types.js';
import { getDatabase } from './sqlite-db.js';

/** Maximum retained prior topic-key bodies per observation. */
export const MAX_TOPIC_REVISIONS = 50;

/** The fields needed to inspect and restore a prior topic body. */
export interface ObservationRevisionSnapshot {
  id: number;
  projectId: string;
  topicKey: string;
  entityName: string;
  type: Observation['type'];
  title: string;
  narrative: string;
  facts: string[];
  filesModified: string[];
  concepts: string[];
  createdAt: string;
  updatedAt?: string;
  revisionCount: number;
  status: Observation['status'];
  supersededBy?: number;
  validFrom?: string;
  validUntil?: string;
  visibility?: Observation['visibility'];
  sharedWithAgentIds?: string[];
  createdByAgentId?: string;
  admissionState?: Observation['admissionState'];
}

export interface StoredObservationRevision {
  observationId: number;
  projectId: string;
  revision: number;
  revisionAt: string;
  snapshot: ObservationRevisionSnapshot;
}

export interface RawTopicHistoryRows {
  currentRow?: Record<string, unknown>;
  revisions: Array<{
    observation_id: number;
    project_id: string;
    revision: number;
    revision_at: string;
    snapshot_json: string;
  }>;
}

/**
 * Persist the old topic-key body before its replacement is written. Callers
 * invoke this inside the same SQLite transaction as the observation upsert.
 */
export function capturePriorTopicRevision(db: any, previous: Observation, next: Observation): void {
  const sameTopic = Boolean(previous.topicKey)
    && previous.topicKey === next.topicKey
    && previous.projectId === next.projectId;

  if (!sameTopic || isCompanionRecord(previous) || isCompanionRecord(next)) {
    if (previous.topicKey && (previous.topicKey !== next.topicKey || previous.projectId !== next.projectId
      || isCompanionRecord(previous) || isCompanionRecord(next))) {
      deleteTopicRevisions(db, previous.id);
    }
    return;
  }

  const now = Date.now();
  if (!historyVisibleAt(previous, now) || !historyVisibleAt(next, now)) {
    deleteTopicRevisions(db, previous.id);
    return;
  }

  const previousRevision = positiveRevision(previous.revisionCount);
  const nextRevision = positiveRevision(next.revisionCount);

  // Topic-key upserts own revision numbers. A direct edit that leaves the
  // counter unchanged cannot claim the same revision id without replacing a
  // retained snapshot, so only counted upserts are captured here.
  if (nextRevision <= previousRevision) return;

  const revisionAt = previous.updatedAt ?? previous.createdAt;
  const snapshot = snapshotForStorage(previous, previousRevision);
  db.prepare(`
    INSERT OR IGNORE INTO observation_revisions
      (observation_id, project_id, revision, revision_at, snapshot_json)
    VALUES (?, ?, ?, ?, ?)
  `).run(previous.id, previous.projectId, previousRevision, revisionAt, JSON.stringify(snapshot));

  db.prepare(`
    DELETE FROM observation_revisions
    WHERE observation_id = ? AND project_id = ? AND revision NOT IN (
      SELECT revision FROM observation_revisions
      WHERE observation_id = ? AND project_id = ?
      ORDER BY revision DESC LIMIT ?
    )
  `).run(previous.id, previous.projectId, previous.id, previous.projectId, MAX_TOPIC_REVISIONS);
}

/** Load the current row and prior revisions under one read transaction. */
export function loadTopicHistoryRows(
  dataDir: string,
  projectId: string,
  observationId: number,
): RawTopicHistoryRows {
  const db = getDatabase(dataDir);
  return db.transaction(() => {
    const currentRow = db.prepare(`
      SELECT * FROM observations WHERE id = ? AND projectId = ?
    `).get(observationId, projectId) as Record<string, unknown> | undefined;
    if (!currentRow) return { revisions: [] };
    const revisions = db.prepare(`
      SELECT observation_id, project_id, revision, revision_at, snapshot_json
      FROM observation_revisions
      WHERE observation_id = ? AND project_id = ?
      ORDER BY revision ASC
    `).all(observationId, projectId) as RawTopicHistoryRows['revisions'];
    return { currentRow, revisions };
  })();
}

function snapshotForStorage(observation: Observation, revisionCount: number): ObservationRevisionSnapshot {
  return {
    id: observation.id,
    projectId: observation.projectId,
    topicKey: observation.topicKey!,
    entityName: sanitizeCredentials(observation.entityName),
    type: observation.type,
    title: sanitizeCredentials(observation.title),
    narrative: sanitizeCredentials(observation.narrative),
    facts: (observation.facts ?? []).map(sanitizeCredentials),
    filesModified: (observation.filesModified ?? []).map(sanitizeCredentials),
    concepts: (observation.concepts ?? []).map(sanitizeCredentials),
    createdAt: observation.createdAt,
    ...(observation.updatedAt ? { updatedAt: observation.updatedAt } : {}),
    revisionCount,
    status: observation.status ?? 'active',
    ...(observation.supersededBy !== undefined ? { supersededBy: observation.supersededBy } : {}),
    ...(observation.validFrom !== undefined ? { validFrom: observation.validFrom } : {}),
    ...(observation.validUntil !== undefined ? { validUntil: observation.validUntil } : {}),
    ...(observation.visibility !== undefined ? { visibility: observation.visibility } : {}),
    ...(observation.sharedWithAgentIds ? { sharedWithAgentIds: [...observation.sharedWithAgentIds] } : {}),
    ...(observation.createdByAgentId !== undefined ? { createdByAgentId: observation.createdByAgentId } : {}),
    ...(observation.admissionState !== undefined ? { admissionState: observation.admissionState } : {}),
  };
}

function historyVisibleAt(observation: Observation, now: number): boolean {
  if ((observation.status ?? 'active') !== 'active' || observation.supersededBy != null) return false;
  if (observation.validFrom !== undefined) {
    const validFrom = Date.parse(observation.validFrom);
    if (!Number.isFinite(validFrom) || validFrom > now) return false;
  }
  if (observation.validUntil !== undefined) {
    const validUntil = Date.parse(observation.validUntil);
    if (!Number.isFinite(validUntil) || validUntil <= now) return false;
  }
  return true;
}

function isCompanionRecord(observation: Observation): boolean {
  return observation.entityName === 'companion' || observation.topicKey?.startsWith('companion/v1/') === true;
}

function positiveRevision(value: number | undefined): number {
  return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : 1;
}

function deleteTopicRevisions(db: any, observationId: number): void {
  db.prepare('DELETE FROM observation_revisions WHERE observation_id = ?').run(observationId);
}
