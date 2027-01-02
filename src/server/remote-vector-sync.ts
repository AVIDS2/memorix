import type { DatabaseSync } from 'node:sqlite';
import { containsCredential } from '../memory/secret-filter.js';

type VectorIO = {
  embed: (text: string) => Promise<number[]>;
  publish: (id: number, vector: number[] | null) => Promise<void>;
};

function transaction<T>(db: DatabaseSync, run: () => T) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = run();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function checkVectorSync(db: DatabaseSync, model: string, dimensions: number) {
  const row = db.prepare('SELECT model, dimensions FROM remote_vector_sync WHERE singleton=1').get();
  if (!row || row.model !== model || row.dimensions !== dimensions) throw new Error('Remote vector profile mismatch');
  const triggers = db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND tbl_name='observations'
    AND name IN ('remote_vector_insert','remote_vector_update','remote_vector_delete')`).get();
  if (triggers?.n !== 3) throw new Error('Remote vector triggers missing');
}

// Triggers run inside the observation transaction, including on a different writer connection.
// Keep no extra copy of the text. Replacing the token also invalidates any staged response.
export function initializeVectorSync(db: DatabaseSync, model: string, dimensions: number) {
  if (!model.trim() || !Number.isSafeInteger(dimensions) || dimensions < 1) throw new Error('Invalid vector profile');
  const mark = (alias: 'NEW' | 'OLD') => `
    INSERT INTO remote_vector_dirty(project_id, observation_id, token, phase)
    VALUES(${alias}.projectId, ${alias}.id, hex(randomblob(16)), 'pending')
    ON CONFLICT(project_id, observation_id) DO UPDATE SET token=excluded.token, vector=NULL,
      phase=${alias === 'OLD' ? "'pending'" : `CASE WHEN remote_vector_dirty.phase='sending'
        AND NEW.status='active' AND (NEW.visibility IS NULL OR NEW.visibility='project')
        THEN 'sending' ELSE 'pending' END`};`;
  const advance = 'UPDATE remote_vector_sync SET generation=generation+1 WHERE singleton=1;';
  const fields = ['id', 'projectId', 'title', 'narrative', 'facts', 'status', 'visibility', 'supersededBy',
    'sharedWithAgentIds', 'admissionState', 'valueCategory', 'validFrom', 'validUntil'];
  transaction(db, () => {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='remote_vector_sync'").get()) {
      checkVectorSync(db, model, dimensions);
      return;
    }
    db.exec(`CREATE TABLE remote_vector_sync (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), model TEXT NOT NULL, dimensions INTEGER NOT NULL,
      generation INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE remote_vector_dirty (
      project_id TEXT NOT NULL, observation_id INTEGER NOT NULL, token TEXT NOT NULL,
      phase TEXT NOT NULL CHECK(phase IN ('pending','sending','ready')), vector BLOB,
      PRIMARY KEY(project_id, observation_id)
    ) STRICT;
    CREATE INDEX remote_vector_work ON remote_vector_dirty(project_id) WHERE phase!='sending';
    CREATE TRIGGER remote_vector_insert AFTER INSERT ON observations BEGIN ${mark('NEW')} ${advance} END;
    CREATE TRIGGER remote_vector_delete AFTER DELETE ON observations BEGIN ${mark('OLD')} ${advance} END;
    CREATE TRIGGER remote_vector_update AFTER UPDATE ON observations
      WHEN ${fields.map(f => 'OLD.' + f + ' IS NOT NEW.' + f).join(' OR ')}
        OR (OLD.entityName IS 'companion') != (NEW.entityName IS 'companion')
        OR (coalesce(OLD.topicKey,'') GLOB 'companion/v1/*') != (coalesce(NEW.topicKey,'') GLOB 'companion/v1/*')
      BEGIN
        INSERT INTO remote_vector_dirty(project_id, observation_id, token, phase)
          SELECT OLD.projectId, OLD.id, hex(randomblob(16)), 'pending'
          WHERE OLD.projectId IS NOT NEW.projectId OR OLD.id IS NOT NEW.id
          ON CONFLICT(project_id, observation_id) DO UPDATE SET token=excluded.token, phase='pending', vector=NULL;
        ${mark('NEW')} ${advance}
      END;`);
    db.prepare('INSERT INTO remote_vector_sync VALUES(1,?,?,0)').run(model, dimensions);
    // Honor the existing edit markers. Never enumerate all observations or enqueue missing history.
    db.exec(`INSERT INTO remote_vector_dirty(project_id, observation_id, token, phase)
      SELECT o.projectId, o.id, hex(randomblob(16)), 'pending' FROM meta m
      JOIN observations o ON o.id=CAST(substr(m.key,instr(substr(m.key,13),':')+13) AS INTEGER)
      WHERE m.key >= 'vector-edit:' AND m.key < 'vector-edit:~'
        AND m.key='vector-edit:' || hex(o.projectId) || ':' || o.id`);
  });
}

function projectText(row: Record<string, unknown> | undefined): string | null {
  const now = Date.now();
  if (!row || row.status !== 'active' || row.supersededBy != null ||
      (row.visibility != null && row.visibility !== 'project') ||
      (row.sharedWithAgentIds != null && !/^\s*\[\s*\]\s*$/.test(String(row.sharedWithAgentIds))) ||
      (row.admissionState != null && row.admissionState !== 'qualified') || row.valueCategory === 'ephemeral' ||
      row.entityName === 'companion' || String(row.topicKey).startsWith('companion/v1/') ||
      (row.validFrom != null && !(Date.parse(String(row.validFrom)) <= now)) ||
      (row.validUntil != null && !(Date.parse(String(row.validUntil)) > now))) return null;
  const facts = JSON.parse(String(row.facts ?? '[]'));
  if (!Array.isArray(facts) || facts.some(f => typeof f !== 'string')) throw new Error('Invalid facts');
  const text = [row.title ?? '', row.narrative ?? '', ...facts].join(' ');
  if (!text.trim() || containsCredential(text)) throw new Error('Invalid or sensitive embedding input');
  return text;
}

function validVector(value: unknown, dimensions: number): asserts value is number[] {
  if (!Array.isArray(value) || value.length !== dimensions || !value.every(n => Number.isFinite(n) && Number.isFinite(Math.fround(n))) ||
      !value.some(n => Math.fround(n) !== 0)) throw new Error('Invalid document vector');
}

/** The caller serializes publishers for this store. No SQLite lock is held across network or Lance I/O. */
export async function processVectorChange(db: DatabaseSync, projectId: string, io: VectorIO, retryId?: number) {
  const columns = 'SELECT observation_id, token, phase, vector FROM remote_vector_dirty WHERE project_id=?';
  const next = retryId === undefined
    ? db.prepare(columns + " AND phase!='sending' ORDER BY rowid LIMIT 1").get(projectId)
    : db.prepare(columns + " AND phase='sending' AND observation_id=?").get(projectId, retryId);
  if (!next && retryId !== undefined) throw new Error('No uncertain change for that project and ID');
  if (!next) return 'idle';
  const id = Number(next.observation_id);
  const key = [projectId, id, next.token] as const;
  const read = () => db.prepare('SELECT * FROM observations WHERE projectId=? AND id=?').get(projectId, id);
  const text = projectText(read());
  let vector: number[] | null = null;
  if (text !== null) {
    const dims = Number(db.prepare('SELECT dimensions FROM remote_vector_sync WHERE singleton=1').get()?.dimensions);
    if (next.phase === 'ready') {
      const saved: unknown = JSON.parse(Buffer.from(next.vector as Uint8Array).toString());
      validVector(saved, dims);
      vector = saved;
    } else {
      const changed = db.prepare(`UPDATE remote_vector_dirty SET phase='sending'
        WHERE project_id=? AND observation_id=? AND token=? AND phase=?`).run(...key, next.phase);
      if (!changed.changes) return 'superseded';
      vector = await io.embed(text);
      validVector(vector, dims);
      const staged = db.prepare(`UPDATE remote_vector_dirty SET phase='ready', vector=?
        WHERE project_id=? AND observation_id=? AND token=? AND phase='sending'`)
        .run(Buffer.from(JSON.stringify(vector)), ...key);
      if (!staged.changes) {
        // A concurrent edit inherited the uncertain state. Only release it after a known response.
        db.prepare(`UPDATE remote_vector_dirty SET phase='pending' WHERE project_id=? AND observation_id=?
          AND phase='sending' AND token<>?`).run(...key);
        return 'superseded';
      }
    }
  }
  if (!db.prepare('SELECT 1 FROM remote_vector_dirty WHERE project_id=? AND observation_id=? AND token=?').get(...key)) {
    return 'superseded';
  }
  await io.publish(id, vector);
  return transaction(db, () => {
    const done = db.prepare('DELETE FROM remote_vector_dirty WHERE project_id=? AND observation_id=? AND token=?').run(...key);
    if (!done.changes) return 'superseded' as const;
    db.exec('UPDATE remote_vector_sync SET generation=generation+1 WHERE singleton=1');
    if (vector) db.prepare("DELETE FROM meta WHERE key='vector-edit:' || hex(?) || ':' || ?").run(projectId, String(id));
    return vector ? 'published' as const : 'removed' as const;
  });
}
