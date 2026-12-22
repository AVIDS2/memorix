import { randomUUID } from 'node:crypto';
import { getDatabase } from './sqlite-db.js';
import { retrySqliteBusySync } from './sqlite-reliability.js';

export interface PurgeTarget {
  observationId: number | null;
  memoryId: string | null;
  projectId: string;
  createdAt: string;
}

/**
 * Freeze the identities visible at confirmation in a connection-local table.
 * Each read finishes before callers start their own write transactions.
 * Never page over mutable state or keep full observation bodies in the snapshot.
 */
export function* purgeTargets(dataDir: string, projectId: string | null): Generator<PurgeTarget[]> {
  const db = getDatabase(dataDir);
  const table = 'purge_' + randomUUID().replace(/-/g, '');
  const scope = projectId === null ? [] : [projectId, projectId];
  retrySqliteBusySync(() => db.prepare(`
    CREATE TEMP TABLE ${table} AS
    SELECT id AS observationId, NULL AS memoryId, projectId, createdAt FROM observations
      WHERE status <> 'archived' ${projectId === null ? '' : 'AND projectId = ?'}
    UNION ALL
    SELECT NULL, id, originProjectId, createdAt FROM long_term_memories
      WHERE state NOT IN ('archived', 'superseded') ${projectId === null ? '' : 'AND originProjectId = ?'}
  `).run(...scope), 'Snapshot purge targets');
  try {
    const page = db.prepare(`SELECT rowid AS cursor, * FROM temp.${table}
      WHERE rowid > ? ORDER BY rowid LIMIT 128`);
    let cursor = 0;
    for (;;) {
      const rows = page.all(cursor);
      if (!rows.length) break;
      cursor = rows[rows.length - 1].cursor;
      yield rows;
    }
  } finally {
    db.exec(`DROP TABLE temp.${table}`);
  }
}
