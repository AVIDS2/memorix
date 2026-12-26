import type { Observation, ObservationReader } from '../types.js';
import { loadTopicHistoryRows, type ObservationRevisionSnapshot } from '../store/observation-history-store.js';
import { rowToObs } from '../store/sqlite-store.js';
import { canReadObservation } from './visibility.js';
import { isEligibleForAutomaticDelivery } from './admission.js';
import { sanitizeCredentials } from './secret-filter.js';

/** A project-scoped, readable version of a topic-key observation. */
export interface ObservationRevisionView {
  observationId: number;
  projectId: string;
  topicKey: string;
  revision: number;
  revisionAt: string;
  title: string;
  narrative: string;
  facts: string[];
  filesModified: string[];
  concepts: string[];
}

export interface ObservationRevisionReadInput {
  dataDir: string;
  projectId: string;
  observationId: number;
  reader?: ObservationReader;
}

/**
 * Lists retained topic-key revisions and the current readable version, oldest
 * first. Both the current row and each historical snapshot are checked against
 * the requested project and the normal observation visibility policy.
 */
export function listObservationRevisions({
  dataDir,
  projectId,
  observationId,
  reader,
}: ObservationRevisionReadInput): ObservationRevisionView[] {
  if (!isValidRequest(projectId, observationId)) return [];

  const rows = loadTopicHistoryRows(dataDir, projectId, observationId);
  if (!rows.currentRow) return [];

  const current = rowToObs(rows.currentRow);
  const effectiveReader = reader ?? { projectId };
  if (!isReadableTopicObservation(current, projectId, effectiveReader)) return [];

  const revisions: ObservationRevisionView[] = [];
  for (const row of rows.revisions) {
    if (row.project_id !== projectId || row.observation_id !== observationId) continue;
    const snapshot = parseSnapshot(row.snapshot_json);
    if (!snapshot || snapshot.id !== observationId || snapshot.projectId !== projectId) continue;
    if (snapshot.topicKey !== current.topicKey || isCompanionRecord(snapshot)) continue;
    if (!isReadableRevisionSnapshot(snapshot, effectiveReader)) continue;

    revisions.push(toView(snapshot, row.revision, row.revision_at));
  }

  revisions.sort((left, right) => left.revision - right.revision);
  revisions.push(toView(current, positiveRevision(current.revisionCount), current.updatedAt ?? current.createdAt));
  return revisions;
}

/** Returns the latest readable topic-key version whose revision time is <= asOf. */
export function readObservationRevisionAsOf(
  input: ObservationRevisionReadInput & { asOf: string },
): ObservationRevisionView | undefined {
  const asOfTime = Date.parse(input.asOf);
  if (!Number.isFinite(asOfTime)) throw new Error('asOf must be a valid date and time.');

  const revisions = listObservationRevisions(input);
  for (let index = revisions.length - 1; index >= 0; index -= 1) {
    if (Date.parse(revisions[index].revisionAt) <= asOfTime) return revisions[index];
  }
  return undefined;
}

function isValidRequest(projectId: string, observationId: number): boolean {
  return typeof projectId === 'string' && projectId.trim().length > 0
    && Number.isSafeInteger(observationId) && observationId > 0;
}

function isReadableTopicObservation(
  observation: Observation,
  projectId: string,
  reader: ObservationReader,
): boolean {
  if (observation.projectId !== projectId || !observation.topicKey || isCompanionRecord(observation)) return false;
  if ((observation.status ?? 'active') !== 'active' || observation.supersededBy != null) return false;
  if (!isEligibleForAutomaticDelivery(observation)) return false;

  const now = Date.now();
  if (observation.validFrom !== undefined) {
    const validFrom = Date.parse(observation.validFrom);
    if (!Number.isFinite(validFrom) || validFrom > now) return false;
  }
  if (observation.validUntil !== undefined) {
    const validUntil = Date.parse(observation.validUntil);
    if (!Number.isFinite(validUntil) || validUntil <= now) return false;
  }

  return canReadObservation(observation, reader);
}

function isReadableRevisionSnapshot(
  snapshot: ObservationRevisionSnapshot,
  reader: ObservationReader,
): boolean {
  if ((snapshot.status ?? 'active') !== 'active' || snapshot.supersededBy != null) return false;
  if (!isEligibleForAutomaticDelivery(snapshot)) return false;
  const now = Date.now();
  if (snapshot.validFrom !== undefined) {
    const validFrom = Date.parse(snapshot.validFrom);
    if (!Number.isFinite(validFrom) || validFrom > now) return false;
  }
  if (snapshot.validUntil !== undefined) {
    const validUntil = Date.parse(snapshot.validUntil);
    if (!Number.isFinite(validUntil) || validUntil <= now) return false;
  }
  return canReadObservation(snapshot, reader);
}

function parseSnapshot(snapshotJson: string): ObservationRevisionSnapshot | undefined {
  try {
    const value: unknown = JSON.parse(snapshotJson);
    if (!value || typeof value !== 'object') return undefined;
    const snapshot = value as Partial<ObservationRevisionSnapshot>;
    if (!Number.isSafeInteger(snapshot.id) || typeof snapshot.projectId !== 'string'
      || typeof snapshot.topicKey !== 'string' || typeof snapshot.title !== 'string'
      || typeof snapshot.narrative !== 'string') return undefined;
    return {
      ...(snapshot as ObservationRevisionSnapshot),
      facts: stringArray(snapshot.facts),
      filesModified: stringArray(snapshot.filesModified),
      concepts: stringArray(snapshot.concepts),
    };
  } catch {
    return undefined;
  }
}

function toView(
  observation: Pick<Observation, 'id' | 'projectId' | 'topicKey' | 'title' | 'narrative' | 'facts' | 'filesModified' | 'concepts'>,
  revision: number,
  revisionAt: string,
): ObservationRevisionView {
  return {
    observationId: observation.id,
    projectId: observation.projectId,
    topicKey: observation.topicKey!,
    revision,
    revisionAt,
    title: sanitizeCredentials(observation.title),
    narrative: sanitizeCredentials(observation.narrative),
    facts: stringArray(observation.facts).map(sanitizeCredentials),
    filesModified: stringArray(observation.filesModified).map(sanitizeCredentials),
    concepts: stringArray(observation.concepts).map(sanitizeCredentials),
  };
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function positiveRevision(value: number | undefined): number {
  return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : 1;
}

function isCompanionRecord(observation: Pick<Observation, 'entityName' | 'topicKey'>): boolean {
  return observation.entityName === 'companion' || observation.topicKey?.startsWith('companion/v1/') === true;
}
