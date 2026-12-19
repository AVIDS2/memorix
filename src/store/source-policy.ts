import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { Observation } from '../types.js';

export function observationHash(observation: Observation): string {
  return createHash('sha256')
    .update(JSON.stringify({
      projectId: observation.projectId,
      id: observation.id,
      title: observation.title,
      narrative: observation.narrative,
      facts: observation.facts,
      files: observation.filesModified,
      relatedEntities: observation.relatedEntities,
    }))
    .digest('hex');
}

export const sourcePolicyKind = 'source-policy';
export type SourceHold = 'source-unchecked' | 'source-changed' | 'source-missing' | 'source-unavailable';
export type SourceFingerprint = { digest: string; printed?: string; symbol?: string; signature?: string };
export type SourcePin = {
  action: 'pin';
  onRefresh?: true;
  workspace: string;
  observation: string;
  snapshot: string;
  files: SourceFingerprint[];
};

export function sourceDigest(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function workspaceKey(root: string): string {
  return sourceDigest(resolve(root));
}

export function latestSourceEvent(db: any, project: string, card: string, kind: string): { id: string; detail: string } | undefined {
  return db.prepare(`
    SELECT id, detail FROM evidence_card_events
    WHERE card_id = ? AND project_id = ? AND kind = ?
    ORDER BY rowid DESC LIMIT 1
  `).get(card, project, kind);
}

export function currentSourcePin(db: any, project: string, card: string) {
  const event = latestSourceEvent(db, project, card, sourcePolicyKind);
  if (!event) return;
  const pin = JSON.parse(event.detail);
  if (pin.action === 'unpin') return;
  if (pin.action !== 'pin' || !Array.isArray(pin.files)) throw new Error('Invalid source pin.');
  return { id: String(event.id), pin: pin as SourcePin };
}

/** Never inspect the repository on the prompt path. A new pin supersedes all earlier checks. */
export function sourceHold(db: any, project: string, card: string, candidate: string, captured: string, root?: string): SourceHold | undefined {
  const current = currentSourcePin(db, project, card);
  if (!current) return;
  if (!root || current.pin.observation !== captured) return 'source-unchecked';
  // The card projection can lag a committed edit. Check only enrolled candidates.
  const row = db.prepare(`
    SELECT id, projectId, title, narrative, facts, filesModified, relatedEntities
    FROM observations WHERE id = ? AND projectId = ?
  `).get(candidate, project);
  if (!row || observationHash({
    ...row, facts: JSON.parse(row.facts), filesModified: JSON.parse(row.filesModified),
    relatedEntities: row.relatedEntities ? JSON.parse(row.relatedEntities) : undefined,
  }) !== captured) return 'source-unchecked';
  const workspace = workspaceKey(root);
  const event = latestSourceEvent(db, project, card, 'source-check:' + workspace);
  const check = event && JSON.parse(event.detail);
  if (check?.pin !== current.id) return current.pin.workspace === workspace ? undefined : 'source-unchecked';
  if (check.status === 'match' && check.snapshot === current.pin.snapshot) return;
  if (check.status === 'missing') return 'source-missing';
  if (check.status === 'changed') return 'source-changed';
  return 'source-unavailable';
}
