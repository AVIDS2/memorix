import { MemoryFeedbackStore } from './feedback.js';
import { randomUUID } from 'node:crypto';
import { getDatabase } from '../store/sqlite-db.js';
import { retrySqliteBusySync } from '../store/sqlite-reliability.js';
import type {
  LongTermMemory,
  LongTermMemoryEvidence,
  LongTermMemoryEvent,
  LongTermMemoryReader,
} from './long-term-types.js';

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function arrayValue(value: unknown): string[] {
  if (typeof value !== 'string' || !value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

// Share row decoding with read-only projections that apply their own scoped SQL.
export { rowToMemory as decodeLongTermMemoryRow };
function rowToMemory(row: any): LongTermMemory {
  return {
    id: row.id,
    originProjectId: row.originProjectId,
    ownerId: row.ownerId,
    scope: row.scope,
    kind: row.kind,
    state: row.state,
    portability: row.portability,
    title: row.title,
    content: row.content,
    facts: arrayValue(row.factsJson),
    tags: arrayValue(row.tagsJson),
    ...(optionalText(row.applicability) ? { applicability: row.applicability } : {}),
    origin: row.origin,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(optionalText(row.qualifiedAt) ? { qualifiedAt: row.qualifiedAt } : {}),
    ...(optionalText(row.approvedAt) ? { approvedAt: row.approvedAt } : {}),
    ...(optionalText(row.archivedAt) ? { archivedAt: row.archivedAt } : {}),
    ...(optionalText(row.supersededBy) ? { supersededBy: row.supersededBy } : {}),
    ...(optionalText(row.lastValidatedAt) ? { lastValidatedAt: row.lastValidatedAt } : {}),
    accessCount: Number(row.accessCount ?? 0),
    ...(optionalText(row.lastAccessedAt) ? { lastAccessedAt: row.lastAccessedAt } : {}),
  } as LongTermMemory;
}

function rowToEvidence(row: any): LongTermMemoryEvidence {
  return {
    id: row.id,
    memoryId: row.memoryId,
    kind: row.kind,
    referenceId: row.referenceId,
    relation: row.relation,
    ...(optionalText(row.locator) ? { locator: row.locator } : {}),
    ...(optionalText(row.capturedHash) ? { capturedHash: row.capturedHash } : {}),
    createdAt: row.createdAt,
  } as LongTermMemoryEvidence;
}

function rowToEvent(row: any): LongTermMemoryEvent {
  return {
    id: row.id,
    memoryId: row.memoryId,
    kind: row.kind,
    ...(optionalText(row.fromState) ? { fromState: row.fromState } : {}),
    ...(optionalText(row.toState) ? { toState: row.toState } : {}),
    ...(optionalText(row.detail) ? { detail: row.detail } : {}),
    createdAt: row.createdAt,
  } as LongTermMemoryEvent;
}

/** Persistence only. Lifecycle, privacy, and portability policy live in long-term.ts. */
export class LongTermMemoryStore {
  private connection: any = null;
  private borrowed = false;
  private readonly feedbackStore = new MemoryFeedbackStore();

  /** Only for manual records inside a caller-owned transaction. Never initialize
   * the local feedback store, migrate the database or commit the caller's work. */
  static withTransaction<T>(db: import('node:sqlite').DatabaseSync, apply: (store: LongTermMemoryStore) => T): T {
    if (!db.isTransaction) throw new Error('An active transaction is required.');
    const store = new LongTermMemoryStore();
    store.connection = db;
    store.borrowed = true;
    try {
      const result = apply(store);
      if (result && typeof (result as { then?: unknown }).then === 'function') {
        throw new Error('The transaction callback must be synchronous.');
      }
      return result;
    } finally {
      store.connection = null;
    }
  }

  private get db(): any {
    if (this.borrowed && !this.connection?.isTransaction) {
      throw new Error('The borrowed transaction is no longer active.');
    }
    return this.connection;
  }

  private requireLocal(): void {
    if (this.borrowed) throw new Error('This operation is unavailable on a borrowed transaction.');
  }

  get feedback(): MemoryFeedbackStore {
    this.requireLocal();
    return this.feedbackStore;
  }

  private write<T>(operation: () => T, label: string): T {
    if (this.borrowed) return operation();
    return retrySqliteBusySync(operation, label);
  }

  private prepareNamed(sql: string): any {
    const statement = this.db.prepare(sql);
    if (this.borrowed) {
      statement.setAllowBareNamedParameters(true);
      statement.setAllowUnknownNamedParameters(true);
    }
    return statement;
  }

  async init(dataDir: string): Promise<void> {
    this.requireLocal();
    this.connection = retrySqliteBusySync(() => getDatabase(dataDir), 'LongTermMemoryStore init');
    await this.feedback.init(dataDir);
  }

  transaction<T>(fn: () => T): T {
    this.requireLocal();
    return retrySqliteBusySync(() => this.db.transaction(fn)(), 'LongTermMemoryStore transaction');
  }

  get(id: string): LongTermMemory | undefined {
    const row = this.lookup('SELECT * FROM long_term_memories WHERE id = ?').get(id);
    return row ? rowToMemory(row) : undefined;
  }

  list(options: { ownerId?: string; originProjectId?: string; limit?: number } = {}): LongTermMemory[] {
    this.requireLocal();
    const limit = Math.max(1, Math.min(1_000, Math.floor(options.limit ?? 500)));
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (options.ownerId) {
      clauses.push('ownerId = ?');
      params.push(options.ownerId);
    }
    if (options.originProjectId) {
      clauses.push('originProjectId = ?');
      params.push(options.originProjectId);
    }
    const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
    const rows = this.db.prepare(
      'SELECT * FROM long_term_memories' + where + ' ORDER BY updatedAt DESC, id LIMIT ?',
    ).all(...params, limit);
    return rows.map(rowToMemory);
  }

  /** Page by immutable ID. The browse order must not decide which rules
   * participate in task matching. The selector still checks live sources. */
  *retrievalPages(reader: LongTermMemoryReader): Generator<LongTermMemory[]> {
    this.requireLocal();
    const pageSize = 1000;
    const page = this.db.prepare(`
      SELECT * FROM long_term_memories
      WHERE id > ? AND state IN ('qualified', 'approved') AND (
        (originProjectId = ? AND (scope = 'project' OR (scope = 'team' AND ? = 1)))
        OR (scope = 'user' AND ownerId = ? AND (portability = 'portable' OR originProjectId = ?))
      )
      ORDER BY id LIMIT ?
    `);
    let after = '';
    for (;;) {
      const rows = page.all(after, reader.projectId, reader.isTeamMember === true ? 1 : 0,
        reader.ownerId ?? null, reader.projectId, pageSize);
      if (!rows.length) return;
      yield rows.map(rowToMemory);
      if (rows.length < pageSize) return;
      after = rows[rows.length - 1].id;
    }
  }

  /** Exact source lookup includes dismissed records regardless of browse recency. */
  byObservation(projectId: string, referenceId: string): LongTermMemory[] {
    this.requireLocal();
    return this.db.prepare(`
      SELECT m.* FROM long_term_memory_evidence e
      JOIN long_term_memories m ON m.id = e.memoryId
      WHERE e.kind = 'observation' AND e.referenceId = ? AND m.originProjectId = ?
      ORDER BY m.createdAt DESC, m.id
    `).all(referenceId, projectId).map(rowToMemory);
  }

  evidenceFor(ids: string[]): Map<string, LongTermMemoryEvidence[]> {
    this.requireLocal();
    const result = new Map<string, LongTermMemoryEvidence[]>();
    if (!ids.length) return result;
    const rows = this.db.prepare(`
      SELECT * FROM long_term_memory_evidence WHERE memoryId IN (SELECT value FROM json_each(?))
      ORDER BY memoryId, createdAt, id
    `).all(JSON.stringify(ids));
    for (const row of rows) {
      const evidence = result.get(row.memoryId) ?? [];
      evidence.push(rowToEvidence(row));
      result.set(row.memoryId, evidence);
    }
    return result;
  }

  insert(memory: LongTermMemory): void {
    this.write(() => {
      this.prepareNamed(`
      INSERT INTO long_term_memories (
        id, originProjectId, ownerId, scope, kind, state, portability,
        title, content, factsJson, tagsJson, applicability, origin,
        createdAt, updatedAt, qualifiedAt, approvedAt, archivedAt,
        supersededBy, lastValidatedAt, accessCount, lastAccessedAt
      ) VALUES (
        @id, @originProjectId, @ownerId, @scope, @kind, @state, @portability,
        @title, @content, @factsJson, @tagsJson, @applicability, @origin,
        @createdAt, @updatedAt, @qualifiedAt, @approvedAt, @archivedAt,
        @supersededBy, @lastValidatedAt, @accessCount, @lastAccessedAt
      )
    `).run({
        ...memory,
        factsJson: JSON.stringify(memory.facts),
        tagsJson: JSON.stringify(memory.tags),
        applicability: memory.applicability ?? null,
        qualifiedAt: memory.qualifiedAt ?? null,
        approvedAt: memory.approvedAt ?? null,
        archivedAt: memory.archivedAt ?? null,
        supersededBy: memory.supersededBy ?? null,
        lastValidatedAt: memory.lastValidatedAt ?? null,
        lastAccessedAt: memory.lastAccessedAt ?? null,
      });
    }, 'LongTermMemoryStore insert');
  }

  update(memory: LongTermMemory): void {
    this.write(() => {
      this.prepareNamed(`
      UPDATE long_term_memories SET
        scope = @scope,
        kind = @kind,
        state = @state,
        portability = @portability,
        title = @title,
        content = @content,
        factsJson = @factsJson,
        tagsJson = @tagsJson,
        applicability = @applicability,
        updatedAt = @updatedAt,
        qualifiedAt = @qualifiedAt,
        approvedAt = @approvedAt,
        archivedAt = @archivedAt,
        supersededBy = @supersededBy,
        lastValidatedAt = @lastValidatedAt,
        accessCount = @accessCount,
        lastAccessedAt = @lastAccessedAt
      WHERE id = @id
    `).run({
        ...memory,
        factsJson: JSON.stringify(memory.facts),
        tagsJson: JSON.stringify(memory.tags),
        applicability: memory.applicability ?? null,
        qualifiedAt: memory.qualifiedAt ?? null,
        approvedAt: memory.approvedAt ?? null,
        archivedAt: memory.archivedAt ?? null,
        supersededBy: memory.supersededBy ?? null,
        lastValidatedAt: memory.lastValidatedAt ?? null,
        lastAccessedAt: memory.lastAccessedAt ?? null,
      });
    }, 'LongTermMemoryStore update');
  }

  insertEvidence(input: Omit<LongTermMemoryEvidence, 'id' | 'createdAt'> & { createdAt?: string }): LongTermMemoryEvidence {
    const evidence: LongTermMemoryEvidence = {
      id: randomUUID(),
      ...input,
      createdAt: input.createdAt ?? new Date().toISOString(),
    };
    this.write(() => {
      this.db.prepare(`
      INSERT INTO long_term_memory_evidence (
        id, memoryId, kind, referenceId, relation, locator, capturedHash, createdAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        evidence.id,
        evidence.memoryId,
        evidence.kind,
        evidence.referenceId,
        evidence.relation,
        evidence.locator ?? null,
        evidence.capturedHash ?? null,
        evidence.createdAt,
      );
    }, 'LongTermMemoryStore insertEvidence');
    return evidence;
  }

  listEvidence(memoryId: string): LongTermMemoryEvidence[] {
    return this.lookup(`
      SELECT * FROM long_term_memory_evidence WHERE memoryId = ? ORDER BY createdAt ASC, id
    `).all(memoryId).map(rowToEvidence);
  }

  recordEvent(input: Omit<LongTermMemoryEvent, 'id' | 'createdAt'> & { createdAt?: string }): LongTermMemoryEvent {
    const event: LongTermMemoryEvent = {
      id: randomUUID(),
      ...input,
      createdAt: input.createdAt ?? new Date().toISOString(),
    };
    this.write(() => {
      this.db.prepare(`
      INSERT INTO long_term_memory_events (id, memoryId, kind, fromState, toState, detail, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
        event.id,
        event.memoryId,
        event.kind,
        event.fromState ?? null,
        event.toState ?? null,
        event.detail ?? null,
        event.createdAt,
      );
    }, 'LongTermMemoryStore recordEvent');
    return event;
  }

  listEvents(memoryId: string): LongTermMemoryEvent[] {
    return this.lookup(`
      SELECT * FROM long_term_memory_events WHERE memoryId = ? ORDER BY createdAt ASC, rowid ASC
    `).all(memoryId).map(rowToEvent);
  }

  markAccess(ids: string[], at = new Date().toISOString()): void {
    this.requireLocal();
    const unique = [...new Set(ids.filter(Boolean))];
    if (unique.length === 0) return;
    const statement = this.db.prepare(`
      UPDATE long_term_memories
      SET accessCount = accessCount + 1, lastAccessedAt = ?
      WHERE id = ?
    `);
    retrySqliteBusySync(() => {
      this.db.transaction(() => {
        for (const id of unique) statement.run(at, id);
      })();
    }, 'LongTermMemoryStore markAccess');
  }

  // Import and recovery read the same three shapes thousands of times. Keep
  // statements on this short-lived store only, never rows or caller data.
  private lookups?: Map<string, import('node:sqlite').StatementSync>;

  private lookup(sql: string): any {
    const db = this.db; // Check the transaction even on a cache hit.
    if (!this.borrowed) return db.prepare(sql);
    const statements = this.lookups ??= new Map();
    if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
    return statements.get(sql);
  }
}
