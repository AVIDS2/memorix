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

// An optional, offline accelerator for scripts/index-remote-snapshot.sql.
// Probe at most 257 postings: common terms are cheaper on the existing path.
function indexedBodies(db: DatabaseSync, token: string, before: number): number[] | undefined {
  if (!/^[a-z0-9一-鿿]{3,64}$/.test(token)) return;
  try {
    const guards = db.prepare(`SELECT count(*) AS n FROM sqlite_schema
      WHERE type='trigger' AND tbl_name='observations'
        AND name IN ('remote_body_v1_ai','remote_body_v1_au','remote_body_v1_ad')`).get();
    if (guards?.n !== 3 || !db.prepare(`SELECT generation FROM remote_body_ready_v1
      WHERE generation = (SELECT schema_version FROM pragma_schema_version)`).get()) return;
    const hits = db.prepare(`SELECT rowid FROM remote_body_v1
      WHERE remote_body_v1 MATCH ? AND rowid < ? LIMIT 257`)
      .all(`body : "${token}" OR uncertain : "check"`, before);
    if (hits.length > 256) return;
    return hits.map(hit => Number(hit.rowid)).sort((a, b) => b - a);
  } catch {
    // Unsupported FTS5, incomplete snapshot or unreadable optional index.
    // Errors reading authoritative observations still propagate.
    return;
  }
}

export function* visibleSnapshot(db: DatabaseSync, projectId: string, tokens?: readonly string[], titleLimit?: number) {
  const hasType = db.prepare("SELECT 1 FROM pragma_table_info('observations') WHERE name = 'type'").get();
  // SQLite's lower() covers ASCII only. Keep rows with characters outside the
  // stable ASCII/Han set, including compatibility characters that NFKC may
  // turn into a match. Common punctuation cannot introduce a word token.
  // Redaction can introduce "REDACTED" even when it is absent from the row.
  const needles = tokens?.filter(Boolean) ?? [];
  const filter = needles.length > 0 && needles.length <= 8 &&
    !needles.some(token => '[redacted]'.includes(token.toLowerCase()));
  const unsafe = '*[^ -~\t\r\n一-鿿，。！？；：、（）【】“”‘’《》「」『』…·]*';
  const matches = needles.map(() => '(instr(lower(title), ?) > 0 OR instr(lower(narrative), ?) > 0)').join(' OR ');
  const parameters = needles.flatMap(token => [token, token]);
  // Dense matches would pay for both the SQL predicate and full JS scoring.
  // This bounded sample only chooses a plan; it never alters the result set.
  const dense = filter && Number(db.prepare(`SELECT count(*) AS hits FROM (
    SELECT title, narrative FROM observations WHERE projectId = ? AND status = 'active'
    ORDER BY id DESC LIMIT 16
  ) WHERE ${matches}`).get(projectId, ...parameters)?.hits) >= 8;
  const predicate = filter && !dense
    ? ` AND (${matches} OR title GLOB ? OR narrative GLOB ? OR instr(title, char(0)) > 0
        OR instr(narrative, char(0)) > 0)`
    : '';
  const args = predicate ? [projectId, ...parameters, unsafe, unsafe] : [projectId];
  const projection = columns + (hasType ? ', type' : '');
  const rows = db.prepare(`SELECT ${projection} FROM observations
    WHERE projectId = ? AND status = 'active'${predicate} ORDER BY id DESC`).iterate(...args);
  const now = Date.now();
  let titles = 0;
  for (const row of rows) {
    const item = projectObservation(row, now);
    if (!item) continue;
    yield { ...item, projectId, type: typeof row.type === 'string' ? row.type : undefined };
    if (!dense || !titleLimit || needles.length !== 1 ||
        !item.title.normalize('NFKC').toLowerCase().includes(needles[0]) || ++titles < titleLimit) continue;
    // Keep the first cursor open so both reads share a SQLite snapshot.
    // A later title tie cannot win. Preserve every possible body match,
    // including text that can't be normalized safely in SQL.
    const ids = indexedBodies(db, needles[0], item.id);
    if (ids) {
      const lookup = db.prepare(`SELECT ${projection} FROM observations WHERE id = ? AND projectId = ? AND status = 'active'`);
      for (const id of ids) {
        const other = lookup.get(id, projectId);
        const visible = projectObservation(other, now);
        if (visible && other) yield { ...visible, projectId, type: typeof other.type === 'string' ? other.type : undefined };
      }
      return;
    }
    const rest = db.prepare(`SELECT ${projection} FROM observations
      WHERE projectId = ? AND status = 'active' AND id < ?
      AND (instr(lower(narrative), ?) > 0 OR narrative GLOB ? OR instr(narrative, char(0)) > 0)
      ORDER BY id DESC`).iterate(projectId, item.id, needles[0], unsafe);
    for (const other of rest) {
      const visible = projectObservation(other, now);
      if (visible) yield { ...visible, projectId, type: typeof other.type === 'string' ? other.type : undefined };
    }
    return;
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
