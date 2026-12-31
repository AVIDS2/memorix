import type { DatabaseSync } from 'node:sqlite';
import { sanitizeCredentials } from '../memory/secret-filter.js';

type ProjectReadInput =
  | { action: 'search'; query: string; limit: number }
  | { action: 'detail'; ids: number[] };

export interface ProjectObservation {
  id: number;
  title: string;
  narrative: string;
  revision: number;
}

type Row = Record<string, unknown>;

function projectObservation(row: Row | undefined, now: number): ProjectObservation | undefined {
  if (!row || row.status !== 'active' || row.supersededBy != null) return;
  if (row.visibility != null && row.visibility !== 'project') return;
  if (row.admissionState != null && row.admissionState !== 'qualified') return;
  if (row.valueCategory === 'ephemeral') return;
  // Do not treat malformed or targeted audiences as project-wide.
  if (row.sharedWithAgentIds != null && !/^\s*\[\s*\]\s*$/.test(String(row.sharedWithAgentIds))) return;
  if (row.entityName === 'companion' || (typeof row.topicKey === 'string' && row.topicKey.startsWith('companion/v1/'))) return;
  if (row.validFrom != null && !(Date.parse(String(row.validFrom)) <= now)) return;
  if (row.validUntil != null && !(Date.parse(String(row.validUntil)) > now)) return;
  if (!Number.isSafeInteger(row.id) || typeof row.title !== 'string' || typeof row.narrative !== 'string') return;
  return {
    id: row.id as number,
    title: sanitizeCredentials(row.title),
    narrative: sanitizeCredentials(row.narrative),
    revision: Number.isSafeInteger(row.revisionCount) && Number(row.revisionCount) > 0 ? Number(row.revisionCount) : 1,
  };
}

const columns = 'id, title, narrative, revisionCount, status, supersededBy, visibility, sharedWithAgentIds, '
  + 'admissionState, valueCategory, validFrom, validUntil, entityName, topicKey';

export function* visibleSnapshot(db: DatabaseSync, projectId: string) {
  const hasType = db.prepare("SELECT 1 FROM pragma_table_info('observations') WHERE name = 'type'").get();
  const rows = db.prepare(`SELECT ${columns}${hasType ? ', type' : ''} FROM observations
    WHERE projectId = ? AND status = 'active' ORDER BY id DESC`).iterate(projectId);
  const now = Date.now();
  for (const row of rows) {
    const item = projectObservation(row, now);
    if (item) yield { ...item, projectId, type: typeof row.type === 'string' ? row.type : undefined };
  }
}

/** Read only the authorized project's durable, project-visible observations. */
export function readProjectPage(db: DatabaseSync, projectId: string, input: ProjectReadInput): ProjectObservation[] {
  const now = Date.now();
  const data: ProjectObservation[] = [];
  if (input.action === 'search') {
    const query = input.query.toLowerCase();
    const rows = db.prepare(`
      SELECT ${columns} FROM observations WHERE projectId = ? AND status = 'active'
        AND (instr(lower(title), lower(?)) OR instr(lower(narrative), lower(?)))
      ORDER BY id DESC
    `).iterate(projectId, input.query, input.query);
    for (const row of rows) {
      const item = projectObservation(row, now);
      // The SQL prefilter also sees legacy unredacted data. Require a visible match.
      if (!item || !(item.title.toLowerCase().includes(query) || item.narrative.toLowerCase().includes(query))) continue;
      data.push(item);
      if (data.length >= input.limit) break;
    }
  } else {
    const select = db.prepare(`SELECT ${columns} FROM observations WHERE projectId = ? AND id = ?`);
    for (const id of new Set(input.ids)) {
      const item = projectObservation(select.get(projectId, id), now);
      if (item) data.push(item);
    }
  }
  return data;
}
