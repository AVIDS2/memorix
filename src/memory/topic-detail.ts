import { getObservationStore } from '../store/obs-store.js';
import type { ObservationReader } from '../types.js';
import { containsCredential, redactCredentials } from './secret-filter.js';
import { canReadObservation, resolveObservationVisibility } from './visibility.js';

export function validateTopicKey(key: string): string {
  if (!key.trim() || key !== key.trim() || /[\r\n\0]/.test(key) || containsCredential(key)) {
    throw new Error('Use a nonempty, single-line topic key without surrounding whitespace or credentials.');
  }
  return key;
}

/** A direct, project-bound read of a saved observation. No ranking or automatic delivery. */
export async function readTopicDetail(projectId: string, key: string, reader: ObservationReader) {
  validateTopicKey(key);
  if (!projectId || reader.projectId !== projectId) return;
  const row = await getObservationStore().findByTopicKey(projectId, key);
  const now = Date.now();
  if (!row || row.projectId !== projectId || row.topicKey !== key || !canReadObservation(row, reader)
    || row.status !== 'active' || row.supersededBy != null
    || (row.validFrom && !(Date.parse(row.validFrom) <= now))
    || (row.validUntil && !(now < Date.parse(row.validUntil)))) return;

  const document = {
    observationId: row.id, projectId, topicKey: key, revisionCount: row.revisionCount ?? 1,
    visibility: resolveObservationVisibility(row), type: row.type, updatedAt: row.updatedAt,
    admissionState: row.admissionState, title: redactCredentials(row.title),
    narrative: redactCredentials(row.narrative), facts: row.facts.map(redactCredentials),
  };
  const formatted = [
    '#' + row.id + ' ' + document.title,
    'Topic: ' + key + ' | Revision: ' + document.revisionCount + ' | Visibility: ' + document.visibility,
    ...(row.admissionState ? ['Admission: ' + row.admissionState] : []),
    document.narrative, ...document.facts.map(fact => '- ' + fact),
  ].join('\n');
  return { document, formatted };
}
