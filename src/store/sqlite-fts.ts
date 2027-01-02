import type { Observation } from '../types.js';
import type { HookCaptureFilter } from './obs-store.js';
import { isTransientSqliteError } from './sqlite-reliability.js';

/** Rows returned by the derived FTS5 index before normal Observation parsing. */
export interface SqliteLexicalHit {
  row: Record<string, unknown>;
  score: number;
}

const ftsAvailability = new WeakMap<object, boolean>();
const FTS_TABLE = 'observations_fts';
const TOPIC_FTS_TABLE = 'observations_topic_fts';
const CJK_FTS_TABLE = 'observations_fts_cjk';
const CJK_DIRTY_TABLE = 'observations_fts_cjk_dirty';
const CJK_BOUNDARY_TOKEN = '\uE000';
const CJK_SYNC_BATCH_SIZE = 2000;
const CJK_BROAD_QUERY_LIMIT = 96;
const CJK_QUERY_TERM_LIMIT = 64;
const cjkFtsAvailability = new WeakMap<object, boolean>();
const topicFtsAvailability = new WeakMap<object, boolean>();

const CREATE_OBSERVATION_FTS = `
CREATE VIRTUAL TABLE IF NOT EXISTS observations_fts USING fts5(
  entityName,
  title,
  narrative,
  facts,
  filesModified,
  concepts,
  attachments,
  content='observations',
  content_rowid='id',
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS observations_fts_ai AFTER INSERT ON observations BEGIN
  INSERT INTO observations_fts(rowid, entityName, title, narrative, facts, filesModified, concepts, attachments)
  VALUES (new.id, new.entityName, new.title, new.narrative, new.facts, new.filesModified, new.concepts, new.attachments);
END;

CREATE TRIGGER IF NOT EXISTS observations_fts_ad AFTER DELETE ON observations BEGIN
  INSERT INTO observations_fts(observations_fts, rowid, entityName, title, narrative, facts, filesModified, concepts, attachments)
  VALUES ('delete', old.id, old.entityName, old.title, old.narrative, old.facts, old.filesModified, old.concepts, old.attachments);
END;

CREATE TRIGGER IF NOT EXISTS observations_fts_au AFTER UPDATE ON observations BEGIN
  INSERT INTO observations_fts(observations_fts, rowid, entityName, title, narrative, facts, filesModified, concepts, attachments)
  VALUES ('delete', old.id, old.entityName, old.title, old.narrative, old.facts, old.filesModified, old.concepts, old.attachments);
  INSERT INTO observations_fts(rowid, entityName, title, narrative, facts, filesModified, concepts, attachments)
  VALUES (new.id, new.entityName, new.title, new.narrative, new.facts, new.filesModified, new.concepts, new.attachments);
END;
`;

// Keep topic keys in a narrow auxiliary index so existing FTS schemas can be
// upgraded additively and topic lookup remains bounded on large corpora.
const CREATE_TOPIC_KEY_FTS = `
CREATE VIRTUAL TABLE IF NOT EXISTS ${TOPIC_FTS_TABLE} USING fts5(
  topicKey,
  content='observations',
  content_rowid='id',
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS observations_topic_fts_ai AFTER INSERT ON observations BEGIN
  INSERT INTO ${TOPIC_FTS_TABLE}(rowid, topicKey) VALUES (new.id, COALESCE(new.topicKey, ''));
END;

CREATE TRIGGER IF NOT EXISTS observations_topic_fts_ad AFTER DELETE ON observations BEGIN
  INSERT INTO ${TOPIC_FTS_TABLE}(${TOPIC_FTS_TABLE}, rowid, topicKey)
  VALUES ('delete', old.id, COALESCE(old.topicKey, ''));
END;

CREATE TRIGGER IF NOT EXISTS observations_topic_fts_au AFTER UPDATE ON observations BEGIN
  INSERT INTO ${TOPIC_FTS_TABLE}(${TOPIC_FTS_TABLE}, rowid, topicKey)
  VALUES ('delete', old.id, COALESCE(old.topicKey, ''));
  INSERT INTO ${TOPIC_FTS_TABLE}(rowid, topicKey) VALUES (new.id, COALESCE(new.topicKey, ''));
END;
`;

const CREATE_OBSERVATION_FTS_CJK = `
CREATE VIRTUAL TABLE IF NOT EXISTS ${CJK_FTS_TABLE} USING fts5(
  entityName,
  title,
  narrative,
  facts,
  filesModified,
  concepts,
  attachments,
  content='',
  contentless_delete=1,
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS ${CJK_DIRTY_TABLE} (id INTEGER);

CREATE INDEX IF NOT EXISTS ${CJK_DIRTY_TABLE}_id ON ${CJK_DIRTY_TABLE}(id);

CREATE TRIGGER IF NOT EXISTS observations_fts_cjk_ai AFTER INSERT ON observations BEGIN
  INSERT INTO ${CJK_DIRTY_TABLE}(id)
  SELECT new.id
  WHERE NOT EXISTS (SELECT 1 FROM ${CJK_DIRTY_TABLE} WHERE id = new.id);
END;

CREATE TRIGGER IF NOT EXISTS observations_fts_cjk_ad AFTER DELETE ON observations BEGIN
  INSERT INTO ${CJK_DIRTY_TABLE}(id)
  SELECT old.id
  WHERE NOT EXISTS (SELECT 1 FROM ${CJK_DIRTY_TABLE} WHERE id = old.id);
END;

CREATE TRIGGER IF NOT EXISTS observations_fts_cjk_au AFTER UPDATE ON observations BEGIN
  INSERT INTO ${CJK_DIRTY_TABLE}(id)
  SELECT old.id
  WHERE NOT EXISTS (SELECT 1 FROM ${CJK_DIRTY_TABLE} WHERE id = old.id);
  INSERT INTO ${CJK_DIRTY_TABLE}(id)
  SELECT new.id
  WHERE NOT EXISTS (SELECT 1 FROM ${CJK_DIRTY_TABLE} WHERE id = new.id);
END;
`;

const CJK_CODEPOINT_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x3040, 0x30ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xf900, 0xfaff],
  [0xac00, 0xd7af],
  [0x20000, 0x2ffff],
];

function isCjkCodePoint(codePoint: number): boolean {
  return CJK_CODEPOINT_RANGES.some(([start, end]) => codePoint >= start && codePoint <= end);
}

function isCjkChar(char: string): boolean {
  const codePoint = char.codePointAt(0);
  return codePoint !== undefined && isCjkCodePoint(codePoint);
}

function isPuaChar(char: string): boolean {
  const codePoint = char.codePointAt(0);
  return codePoint !== undefined && codePoint >= 0xe000 && codePoint <= 0xf8ff;
}

function isWordChar(char: string): boolean {
  return /[\p{L}\p{N}\p{M}_]/u.test(char);
}

/** Whether a string contains any CJK ideograph, kana, or Hangul syllable. */
export function containsCjk(text: string): boolean {
  if (!text) return false;
  for (const char of text) {
    if (isCjkChar(char)) return true;
  }
  return false;
}

/**
 * Split text into FTS tokens where each CJK character is its own token.
 * Contiguous non-CJK word characters stay together, and a private-use
 * boundary token is inserted at separators that touch a CJK character so a
 * phrase query cannot match across punctuation or whitespace.
 */
function segmentTokensForCjkFts(text: string): string[] {
  if (!text) return [];
  const normalized = text.normalize('NFKC');
  const tokens: Array<{ value: string; cjk: boolean }> = [];
  let word = '';
  let separatorPending = false;

  const pushToken = (value: string, cjk: boolean) => {
    if (separatorPending && tokens.length > 0) {
      const previous = tokens[tokens.length - 1];
      if (previous.cjk || cjk) {
        tokens.push({ value: CJK_BOUNDARY_TOKEN, cjk: false });
      }
    }
    separatorPending = false;
    tokens.push({ value, cjk });
  };

  const flushWord = () => {
    if (!word) return;
    const value = word;
    word = '';
    pushToken(value, false);
  };

  for (const char of normalized) {
    if (isPuaChar(char) || isCjkChar(char)) {
      if (isCjkChar(char)) {
        flushWord();
        pushToken(char, true);
      } else {
        // Original private-use characters are treated as separators.
        flushWord();
        if (tokens.length > 0) separatorPending = true;
      }
      continue;
    }
    if (isWordChar(char)) {
      word += char;
      continue;
    }
    flushWord();
    if (tokens.length > 0) separatorPending = true;
  }
  flushWord();

  return tokens.map((token) => token.value);
}

export function segmentTextForCjkFts(text: string): string {
  return segmentTokensForCjkFts(text).join(' ');
}

function quoteCjkPhrase(tokens: string[]): string {
  return `"${tokens.join(' ')}"`;
}

function flattenJsonValues(value: unknown): string[] {
  if (value == null) return [];
  if (Array.isArray(value)) return value.flatMap(flattenJsonValues);
  if (typeof value === 'string') return [value];
  if (typeof value === 'object') return [JSON.stringify(value)];
  return [String(value)];
}

function flattenJsonColumn(value: unknown): string {
  if (value == null) return '';
  if (Array.isArray(value)) return flattenJsonValues(value).join('\n');
  if (typeof value !== 'string') return flattenJsonValues(value).join('\n');
  if (value.trim() === '') return '';
  try {
    const parsed: unknown = JSON.parse(value);
    return flattenJsonValues(parsed).join('\n');
  } catch {
    return value;
  }
}

function segmentJsonColumnForCjkFts(value: unknown): string {
  return segmentTextForCjkFts(flattenJsonColumn(value));
}

interface ParsedCjkQueryTerm {
  text: string;
  tokens: string[];
}

function quoteCloserFor(open: string): string {
  if (open === '“') return '”';
  if (open === '「') return '」';
  if (open === '『') return '』';
  return '"';
}

function isQuoteOpen(char: string): boolean {
  return char === '"' || char === '“' || char === '「' || char === '『';
}

function isQuoteClose(char: string, closer: string): boolean {
  if (char === closer) return true;
  return (closer === '"' || closer === '”') && (char === '"' || char === '”');
}

function parseCjkQueryTerms(query: string): string[] {
  const normalized = query.normalize('NFKC');
  const terms: string[] = [];
  let current = '';
  let closer: string | null = null;

  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) terms.push(trimmed);
    current = '';
  };

  for (const char of normalized) {
    if (closer !== null) {
      if (isQuoteClose(char, closer)) {
        closer = null;
        flush();
      } else {
        current += char;
      }
      continue;
    }
    if (isQuoteOpen(char)) {
      flush();
      closer = quoteCloserFor(char);
      continue;
    }
    if (/\s/u.test(char)) {
      flush();
      continue;
    }
    current += char;
  }
  flush();
  return terms;
}

function collectCjkRuns(tokens: string[]): string[][] {
  const runs: string[][] = [];
  let run: string[] = [];
  for (const token of tokens) {
    if (token !== CJK_BOUNDARY_TOKEN && isCjkChar(token)) {
      run.push(token);
    } else if (run.length > 0) {
      runs.push(run);
      run = [];
    }
  }
  if (run.length > 0) runs.push(run);
  return runs;
}

export interface CjkFtsQuery {
  exact: string;
  broad: string;
  single: boolean;
}

/**
 * Build exact and broad FTS5 MATCH expressions for a CJK-capable query.
 * Quoted phrases and unquoted terms become exact phrases joined by AND;
 * the broad expression also adds CJK bigrams and ASCII prefixes, joined by OR.
 */
export function buildCjkFtsQuery(query: string): CjkFtsQuery | null {
  if (!query) return null;
  const parsedTerms: ParsedCjkQueryTerm[] = [];
  for (const raw of parseCjkQueryTerms(query).slice(0, CJK_QUERY_TERM_LIMIT)) {
    const tokens = segmentTokensForCjkFts(raw);
    if (tokens.length > 0) parsedTerms.push({ text: raw, tokens });
  }
  if (parsedTerms.length === 0) return null;

  const exactPhrases: string[] = [];
  const broadItems = new Set<string>();
  const addBroad = (item: string) => {
    if (broadItems.size < CJK_BROAD_QUERY_LIMIT) broadItems.add(item);
  };

  for (const term of parsedTerms) {
    const phrase = quoteCjkPhrase(term.tokens);
    if (!exactPhrases.includes(phrase)) exactPhrases.push(phrase);
    addBroad(phrase);
  }

  for (const term of parsedTerms) {
    for (const run of collectCjkRuns(term.tokens)) {
      if (run.length < 2) continue;
      for (let index = 0; index < run.length - 1; index++) {
        addBroad(quoteCjkPhrase([run[index], run[index + 1]]));
      }
    }
  }

  for (const term of parsedTerms) {
    for (const token of term.tokens) {
      if (token !== CJK_BOUNDARY_TOKEN && /^[A-Za-z0-9_]+$/.test(token) && token.length >= 3) {
        addBroad(`"${token}"*`);
      }
    }
  }

  return {
    exact: exactPhrases.join(' AND '),
    broad: [...broadItems].join(' OR '),
    single: broadItems.size <= 1,
  };
}

function isCjkLexicalIndexEnabled(db: any): boolean {
  return cjkFtsAvailability.get(db) === true;
}

function initializeCjkObservationLexicalIndex(db: any): boolean {
  try {
    const existed = Boolean(
      db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(CJK_FTS_TABLE),
    );
    db.exec(CREATE_OBSERVATION_FTS_CJK);
    if (!existed) {
      db.exec(`
        INSERT INTO ${CJK_DIRTY_TABLE}(id)
        SELECT id FROM observations
        WHERE NOT EXISTS (SELECT 1 FROM ${CJK_DIRTY_TABLE} WHERE id = observations.id)
      `);
    }
    cjkFtsAvailability.set(db, true);
    return true;
  } catch {
    cjkFtsAvailability.set(db, false);
    return false;
  }
}

function runSyncTransaction(db: any, run: () => number): number {
  if (typeof db.transaction === 'function') {
    return db.transaction(run)();
  }
  db.exec('BEGIN');
  try {
    const processed = run();
    db.exec('COMMIT');
    return processed;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Preserve the original failure if rollback is not available.
    }
    throw error;
  }
}

export function syncCjkLexicalIndex(db: any): number {
  if (!isCjkLexicalIndexEnabled(db)) return 0;
  return runSyncTransaction(db, () => {
    const dirtyRows = db
      .prepare(`SELECT DISTINCT id FROM ${CJK_DIRTY_TABLE} ORDER BY id LIMIT ?`)
      .all(CJK_SYNC_BATCH_SIZE) as Array<{ id: number }>;
    if (dirtyRows.length === 0) return 0;

    const deleteShadow = db.prepare(`DELETE FROM ${CJK_FTS_TABLE} WHERE rowid = ?`);
    const selectObservation = db.prepare(`
      SELECT id, entityName, title, narrative, facts, filesModified, concepts, attachments
      FROM observations
      WHERE id = ?
    `);
    const insertShadow = db.prepare(`
      INSERT INTO ${CJK_FTS_TABLE}(rowid, entityName, title, narrative, facts, filesModified, concepts, attachments)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const deleteDirty = db.prepare(`DELETE FROM ${CJK_DIRTY_TABLE} WHERE id = ?`);

    for (const entry of dirtyRows) {
      const id = Number(entry.id);
      deleteShadow.run(id);
      const row = selectObservation.get(id) as Record<string, unknown> | undefined;
      if (row) {
        insertShadow.run(
          id,
          segmentTextForCjkFts(String(row.entityName ?? '')),
          segmentTextForCjkFts(String(row.title ?? '')),
          segmentTextForCjkFts(String(row.narrative ?? '')),
          segmentJsonColumnForCjkFts(row.facts),
          segmentJsonColumnForCjkFts(row.filesModified),
          segmentJsonColumnForCjkFts(row.concepts),
          segmentJsonColumnForCjkFts(row.attachments),
        );
      }
      deleteDirty.run(id);
    }
    return dirtyRows.length;
  });
}

function normalizeFtsToken(token: string): string {
  return token.replace(/"/g, '""');
}

/**
 * Turn user text into a parameterized FTS query. Every token is quoted so
 * punctuation such as `OR`, `NEAR`, and quotes remains user data.
 */
export function buildFtsQuery(query: string): string | null {
  const tokens = query.normalize('NFKC').match(/[\p{L}\p{N}_]+/gu) ?? [];
  const unique = [...new Set(tokens.map((token) => token.trim()).filter(Boolean))].slice(0, 64);
  if (unique.length === 0) return null;
  return unique.map((token) => `"${normalizeFtsToken(token)}"`).join(' OR ');
}

/**
 * initializeObservationLexicalIndex runs exactly once per db handle (called
 * from getDatabase's synchronous setup), so a transient cross-process BUSY
 * here would otherwise be cached as a permanent "unavailable" for that
 * handle's entire lifetime, with no other call site ever re-checking it.
 */
const FTS_INIT_MAX_ATTEMPTS = 3;

function initializeTopicKeyLexicalIndex(db: any): boolean {
  const known = topicFtsAvailability.get(db);
  if (known !== undefined) return known;
  for (let attempt = 1; attempt <= FTS_INIT_MAX_ATTEMPTS; attempt += 1) {
    try {
      runSyncTransaction(db, () => {
        const existed = Boolean(db.prepare(
          "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
        ).get(TOPIC_FTS_TABLE));
        db.exec(CREATE_TOPIC_KEY_FTS);
        if (!existed) {
          // Create the additive FTS table and backfill it in one transaction.
          // A failed first build rolls the DDL back so the next startup retries.
          db.exec(`INSERT INTO ${TOPIC_FTS_TABLE}(${TOPIC_FTS_TABLE}) VALUES ('rebuild')`);
        }
        return 0;
      });
      topicFtsAvailability.set(db, true);
      return true;
    } catch (error) {
      if (!isTransientSqliteError(error) || attempt === FTS_INIT_MAX_ATTEMPTS) break;
    }
  }
  topicFtsAvailability.set(db, false);
  return false;
}

function isTopicKeyLexicalIndexEnabled(db: any): boolean {
  return topicFtsAvailability.get(db) === true;
}

function rebuildTopicKeyLexicalIndex(db: any): boolean {
  if (!isTopicKeyLexicalIndexEnabled(db)) return false;
  try {
    db.exec(`INSERT INTO ${TOPIC_FTS_TABLE}(${TOPIC_FTS_TABLE}) VALUES ('rebuild')`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Create and reconcile the external-content FTS5 index for one SQLite handle.
 * FTS5 is an optional SQLite capability, so a genuinely unavailable extension
 * is a normal fallback rather than a reason to make the durable store
 * unusable. Cross-process lock contention (SQLITE_BUSY) is not that case —
 * it is retried a few times, mirroring the retry already applied to the
 * write paths in sqlite-store.ts / session-store.ts / mini-skill-store.ts,
 * since the caller here is synchronous and cannot await retrySqliteBusy.
 */
export function initializeObservationLexicalIndex(db: any): boolean {
  const known = ftsAvailability.get(db);
  if (known !== undefined) return known;

  let lastError: unknown;
  for (let attempt = 1; attempt <= FTS_INIT_MAX_ATTEMPTS; attempt++) {
    try {
      db.exec(CREATE_OBSERVATION_FTS);
      const observationCount = Number(db.prepare('SELECT COUNT(*) AS count FROM observations').get()?.count ?? 0);
      const indexedCount = Number(db.prepare(`SELECT COUNT(*) AS count FROM ${FTS_TABLE}`).get()?.count ?? 0);
      if (observationCount !== indexedCount) {
        db.exec(`INSERT INTO ${FTS_TABLE}(${FTS_TABLE}) VALUES ('rebuild')`);
      }
      ftsAvailability.set(db, true);
      initializeCjkObservationLexicalIndex(db);
      initializeTopicKeyLexicalIndex(db);
      return true;
    } catch (error) {
      lastError = error;
      if (!isTransientSqliteError(error) || attempt === FTS_INIT_MAX_ATTEMPTS) break;
      // better-sqlite3 is synchronous, so there is no await-able delay here;
      // re-entering db.exec/prepare re-enters SQLite's own busy_timeout wait
      // (already configured in sqlite-db.ts), which is the retry itself.
    }
  }

  ftsAvailability.set(db, false);
  console.warn(
    `[memorix] SQLite FTS5 unavailable; using the existing search fallback: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
  return false;
}

export function isObservationLexicalIndexEnabled(db: any): boolean {
  return ftsAvailability.get(db) === true;
}

export function rebuildObservationLexicalIndex(db: any): boolean {
  if (!isObservationLexicalIndexEnabled(db)) return false;
  try {
    db.exec(`INSERT INTO ${FTS_TABLE}(${FTS_TABLE}) VALUES ('rebuild')`);
  } catch {
    return false;
  }
  rebuildTopicKeyLexicalIndex(db);
  if (isCjkLexicalIndexEnabled(db)) {
    try {
      db.exec(`INSERT INTO ${CJK_FTS_TABLE}(${CJK_FTS_TABLE}) VALUES ('delete-all')`);
      db.exec(`
        INSERT INTO ${CJK_DIRTY_TABLE}(id)
        SELECT id FROM observations
        WHERE NOT EXISTS (SELECT 1 FROM ${CJK_DIRTY_TABLE} WHERE id = observations.id)
      `);
      let processed = 0;
      do {
        processed = syncCjkLexicalIndex(db);
      } while (processed >= CJK_SYNC_BATCH_SIZE);
    } catch {
      // The companion CJK index is derived and optional; a failure here must
      // not make the primary observations_fts rebuild report failure.
    }
  }
  return true;
}

export interface SqliteLexicalSearchOptions extends HookCaptureFilter {
  /** A prompt hook may abstain instead of rebuilding a large pending CJK index. */
  backgroundRecall?: boolean;
  query: string;
  projectId?: string | string[];
  status?: string | 'all';
  type?: string;
  source?: string;
  limit?: number;
  prefix?: boolean;
}

function searchObservationLexicallyCjk(db: any, options: SqliteLexicalSearchOptions): SqliteLexicalHit[] {
  const cjkQuery = buildCjkFtsQuery(options.query);
  if (!cjkQuery) return [];

  const scope = buildScopedObservationFilters(options);
  if (!scope) return [];
  const { clauses: filters, params: filterParams } = scope;

  const requestedLimit = Number.isFinite(options.limit) ? Math.floor(options.limit!) : 20;
  const limit = Math.max(1, Math.min(requestedLimit, 10_000));

  if (options.backgroundRecall) {
    // Defer the backlog to regular search. A partially refreshed index can
    // omit a competing candidate, so don't pick a winner in that case.
    if (db.prepare(`SELECT id FROM ${CJK_DIRTY_TABLE} LIMIT 1 OFFSET 32`).get()) return [];
    syncCjkLexicalIndex(db);
  } else {
    while (syncCjkLexicalIndex(db) >= CJK_SYNC_BATCH_SIZE) {
      // Regular search drains the backlog to provide complete results.
    }
  }

  const queryCjkRows = (match: string): Array<{ row: Record<string, unknown>; base: number }> => {
    const where = [`${CJK_FTS_TABLE} MATCH ?`, ...filters];
    const params: unknown[] = [match, ...filterParams, limit];
    const rows = db.prepare(`
      SELECT o.*, -bm25(${CJK_FTS_TABLE}, 2.0, 4.0, 1.0, 0.7, 0.5, 1.5, 0.5) AS lexical_score
      FROM ${CJK_FTS_TABLE}
      ${observationJoin(options)} observations AS o ON o.id = ${CJK_FTS_TABLE}.rowid
      WHERE ${where.join(' AND ')}
      ORDER BY bm25(${CJK_FTS_TABLE}, 2.0, 4.0, 1.0, 0.7, 0.5, 1.5, 0.5) ASC, o.id DESC
      LIMIT ?
    `).all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      row,
      base: Math.max(0, Number(row.lexical_score ?? 0)),
    }));
  };

  const identifierTerms = extractNumericIdentifierTerms(options.query);
  const keepIdentifierMatches = <T extends { row: Record<string, unknown> }>(matches: T[]) => {
    if (identifierTerms.length === 0) return matches;
    return matches.filter(({ row }) => {
      const searchable = [
        row.topicKey, row.title, row.narrative, row.facts, row.filesModified, row.concepts, row.attachments,
      ].filter((value) => typeof value === 'string').join(' ').normalize('NFKC').toLowerCase();
      const tokens = new Set(segmentTextForCjkFts(searchable).match(/[\p{L}\p{N}_]+/gu) ?? []);
      return identifierTerms.every((term) => tokens.has(term));
    });
  };

  const exactMatches = queryCjkRows(cjkQuery.exact);
  const exactIds = new Set(exactMatches.map((match) => Number(match.row.id)));

  if (exactMatches.length >= limit || cjkQuery.single) {
    return keepIdentifierMatches(exactMatches.map(({ row, base }) => ({ row, score: base })));
  }

  const broadMatches = queryCjkRows(cjkQuery.broad)
    .filter((match) => !exactIds.has(Number(match.row.id)))
    .slice(0, limit - exactMatches.length);
  const broadMax = broadMatches.reduce((max, match) => Math.max(max, match.base), 0);
  const exactOffset = broadMax + 1;

  return keepIdentifierMatches([
    ...exactMatches.map(({ row, base }) => ({ row, score: exactOffset + base })),
    ...broadMatches.map(({ row, base }) => ({ row, score: base })),
  ]);
}

const HOOK_ACTOR_GLOB = `hook:${'[0-9a-f]'.repeat(24)}`;

/**
 * SQL form of isHookCapture() in memory/hook-captures.ts. It has to run before
 * LIMIT, or other matching rows would use up the requested slots.
 */
export function hookCaptureClauses(
  options: HookCaptureFilter,
  prefix = '',
): { clauses: string[]; params: unknown[] } {
  if (!options.capturesOnly) return { clauses: [], params: [] };
  const clauses = [
    `${prefix}visibility = 'personal'`,
    `${prefix}sourceDetail = 'hook'`,
    `${prefix}createdByAgentId GLOB '${HOOK_ACTOR_GLOB}'`,
    `${prefix}admissionState IN ('candidate', 'ephemeral')`,
    `COALESCE(${prefix}topicKey, '') = ''`,
    `COALESCE(${prefix}sharedWithAgentIds, '') IN ('', '[]')`,
  ];
  const params: unknown[] = [];
  for (const [value, comparison] of [[options.since, '>='], [options.until, '<=']] as const) {
    const time = value ? new Date(value) : undefined;
    if (!time || Number.isNaN(time.getTime())) continue;
    clauses.push(`${prefix}createdAt ${comparison} ?`);
    params.push(time.toISOString());
  }
  return { clauses, params };
}

/**
 * Captures can be most of a database. SQLite then prefers the visibility index
 * and probes FTS once per capture, so CROSS JOIN pins the full-text match first.
 */
function observationJoin(options: HookCaptureFilter): string {
  return options.capturesOnly ? 'CROSS JOIN' : 'JOIN';
}

function buildScopedObservationFilters(
  options: SqliteLexicalSearchOptions,
): { clauses: string[]; params: unknown[] } | null {
  const projectIds = options.projectId == null
    ? undefined
    : (Array.isArray(options.projectId) ? options.projectId : [options.projectId]);
  if (projectIds && projectIds.length === 0) return null;

  const clauses: string[] = [];
  const params: unknown[] = [];
  if (projectIds) {
    clauses.push(`o.projectId IN (${projectIds.map(() => '?').join(', ')})`);
    params.push(...projectIds);
  }
  if (options.status && options.status !== 'all') {
    clauses.push('o.status = ?');
    params.push(options.status);
  }
  if (options.backgroundRecall) {
    // Apply eligibility before LIMIT. Repeated private prompt captures can
    // otherwise occupy every slot ahead of the original decision.
    clauses.push("COALESCE(o.visibility, 'project') = 'project'",
      "COALESCE(o.admissionState, 'qualified') = 'qualified'",
      "COALESCE(o.valueCategory, '') <> 'ephemeral'", 'o.supersededBy IS NULL');
  }
  if (options.type) {
    clauses.push('o.type = ?');
    params.push(options.type);
  }
  if (options.source) {
    clauses.push('o.source = ?');
    params.push(options.source);
  }
  const captures = hookCaptureClauses(options, 'o.');
  clauses.push(...captures.clauses);
  params.push(...captures.params);
  return { clauses, params };
}

function extractNumericIdentifierTerms(query: string): string[] {
  const tokens = segmentTextForCjkFts(query.normalize('NFKC').toLowerCase()).match(/[\p{L}\p{N}_]+/gu) ?? [];
  return [...new Set(tokens.filter((token) => /\p{L}/u.test(token) && /\d/u.test(token)))];
}

function buildTopicKeyMatch(query: string): { match: string; terms: string[]; queryTermCount: number } | null {
  const tokens = query.normalize('NFKC').match(/[\p{L}\p{N}_]+/gu) ?? [];
  const terms = new Set(tokens.map(normalizeFtsToken).filter(Boolean));
  for (let index = 0; index + 1 < tokens.length; index += 1) {
    const left = tokens[index];
    const right = tokens[index + 1];
    if (/^[\p{L}_]+$/u.test(left) && /^\d+$/u.test(right)) {
      terms.add(normalizeFtsToken(`${left}${right}`));
    }
  }
  const bounded = [...terms].slice(0, 64);
  if (bounded.length === 0) return null;
  return {
    match: bounded.map((term) => `"${term}"`).join(' OR '),
    terms: bounded.map((term) => term.replace(/""/g, '"').toLowerCase()),
    queryTermCount: Math.max(1, new Set(tokens.map((token) => token.toLowerCase())).size),
  };
}

function hasTopicKeySearchSignal(query: string): boolean {
  const tokens = query.normalize('NFKC').match(/[\p{L}\p{N}_]+/gu) ?? [];
  if (tokens.some((token) => /\p{L}/u.test(token) && /\d/u.test(token))) return true;
  for (let index = 0; index + 1 < tokens.length; index += 1) {
    if (/^[\p{L}_]+$/u.test(tokens[index]) && /^\d+$/u.test(tokens[index + 1])) return true;
  }
  return /[/:._-]/u.test(query);
}

function searchObservationTopicKeyLexically(
  db: any,
  options: SqliteLexicalSearchOptions,
  limit: number,
): SqliteLexicalHit[] {
  if (!isTopicKeyLexicalIndexEnabled(db) || !hasTopicKeySearchSignal(options.query)) return [];
  const query = buildTopicKeyMatch(options.query);
  if (!query) return [];
  const scope = buildScopedObservationFilters(options);
  if (!scope) return [];
  const where = [`${TOPIC_FTS_TABLE} MATCH ?`, ...scope.clauses];
  const params: unknown[] = [query.match, ...scope.params, limit];
  const rows = db.prepare(`
    SELECT o.*, -bm25(${TOPIC_FTS_TABLE}) AS lexical_score
    FROM ${TOPIC_FTS_TABLE}
    ${observationJoin(options)} observations AS o ON o.id = ${TOPIC_FTS_TABLE}.rowid
    WHERE ${where.join(' AND ')}
    ORDER BY bm25(${TOPIC_FTS_TABLE}) ASC, o.id DESC
    LIMIT ?
  `).all(...params) as Array<Record<string, unknown>>;

  const identifierTerms = extractNumericIdentifierTerms(options.query);
  return rows.filter((row) => {
    if (identifierTerms.length === 0) return true;
    const keyTokens = new Set(segmentTextForCjkFts(String(row.topicKey ?? '')).normalize('NFKC').toLowerCase()
      .match(/[\p{L}\p{N}_]+/gu) ?? []);
    return identifierTerms.every((term) => keyTokens.has(term));
  }).map((row) => {
    const keyTokens = new Set(String(row.topicKey ?? '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []);
    const matched = query.terms.reduce((count, term) => count + (keyTokens.has(term) ? 1 : 0), 0);
    const coverage = Math.min(1, matched / query.queryTermCount);
    return {
      row,
      score: 1 + coverage + Math.max(0, Number(row.lexical_score ?? 0)),
    };
  });
}

function mergeLexicalHits(
  primary: SqliteLexicalHit[],
  topicKeys: SqliteLexicalHit[],
  limit: number,
): SqliteLexicalHit[] {
  const byId = new Map<number, SqliteLexicalHit>();
  for (const hit of primary) byId.set(Number(hit.row.id), hit);
  for (const hit of topicKeys) {
    const id = Number(hit.row.id);
    const current = byId.get(id);
    byId.set(id, current ? { ...current, score: Math.max(current.score, hit.score) } : hit);
  }
  return [...byId.values()].sort((left, right) => right.score - left.score || Number(right.row.id) - Number(left.row.id)).slice(0, limit);
}

/**
 * Supplement a non-CJK query with documents whose ASCII terms are adjacent to
 * CJK characters in the primary index tokenizer. Only synced shadow rows are
 * read, without draining the lazy CJK queue; pending dirty rows are excluded
 * so stale shadow entries never surface (and are not recalled until synced).
 */
function searchObservationLexicallySupplement(
  db: any,
  options: SqliteLexicalSearchOptions,
  match: string,
  excludeIds: Set<number>,
  maxResults: number,
): SqliteLexicalHit[] {
  if (maxResults <= 0) return [];
  const filters = buildScopedObservationFilters(options);
  if (!filters) return [];
  const filterSql = filters.clauses.length > 0 ? ` AND ${filters.clauses.join(' AND ')}` : '';
  const results: SqliteLexicalHit[] = [];
  const shadowRows = db.prepare(`
    SELECT o.*, -bm25(${CJK_FTS_TABLE}, 2.0, 4.0, 1.0, 0.7, 0.5, 1.5, 0.5) AS lexical_score
    FROM ${CJK_FTS_TABLE}
    ${observationJoin(options)} observations AS o ON o.id = ${CJK_FTS_TABLE}.rowid
    WHERE ${CJK_FTS_TABLE} MATCH ?
      AND NOT EXISTS (SELECT 1 FROM ${CJK_DIRTY_TABLE} AS dirty WHERE dirty.id = o.id)${filterSql}
    ORDER BY bm25(${CJK_FTS_TABLE}, 2.0, 4.0, 1.0, 0.7, 0.5, 1.5, 0.5) ASC, o.id DESC
    LIMIT ?
  `).all(match, ...filters.params, maxResults + excludeIds.size) as Array<Record<string, unknown>>;

  for (const row of shadowRows) {
    const id = Number(row.id);
    if (excludeIds.has(id)) continue;
    results.push({ row, score: Math.max(0, Number(row.lexical_score ?? 0)) });
    if (results.length >= maxResults) return results;
  }
  return results;
}

/**
 * Search only the bounded lexical candidate set. The full observation body is
 * fetched from SQLite for those candidates, never by loading the corpus.
 */
export function searchObservationLexically(db: any, options: SqliteLexicalSearchOptions): SqliteLexicalHit[] {
  if (!isObservationLexicalIndexEnabled(db)) return [];
  const requestedLimit = Number.isFinite(options.limit) ? Math.floor(options.limit!) : 20;
  const limit = Math.max(1, Math.min(requestedLimit, 10_000));
  if (containsCjk(options.query) && isCjkLexicalIndexEnabled(db)) {
    const primary = searchObservationLexicallyCjk(db, options);
    const topicKeys = searchObservationTopicKeyLexically(db, options, limit);
    return mergeLexicalHits(primary, topicKeys, limit);
  }
  // Expand only a single plain word, never a numbered identifier or FTS expression.
  const term = buildFtsQuery(options.query);
  const match = term && options.prefix && /^[a-z]+$/i.test(options.query.trim()) ? term + '*' : term;
  if (!match) return searchObservationTopicKeyLexically(db, options, limit);

  const scope = buildScopedObservationFilters(options);
  if (!scope) return [];
  const where = [`${FTS_TABLE} MATCH ?`, ...scope.clauses];
  const params: unknown[] = [match, ...scope.params];

  // This is a per-query working-set guard, not a corpus limit. Large callers
  // can page or request up to 10k candidates without changing durable data.
  params.push(limit);

  const rows = db.prepare(`
    SELECT o.*, -bm25(${FTS_TABLE}, 2.0, 4.0, 1.0, 0.7, 0.5, 1.5, 0.5) AS lexical_score
    FROM ${FTS_TABLE}
    ${observationJoin(options)} observations AS o ON o.id = ${FTS_TABLE}.rowid
    WHERE ${where.join(' AND ')}
    ORDER BY bm25(${FTS_TABLE}, 2.0, 4.0, 1.0, 0.7, 0.5, 1.5, 0.5) ASC, o.id DESC
    LIMIT ?
  `).all(...params) as Array<Record<string, unknown>>;

  const hits = rows.map((row) => ({
    row,
    score: Math.max(0, Number(row.lexical_score ?? 0)),
  }));

  if (hits.length < limit && isCjkLexicalIndexEnabled(db)) {
    try {
      const supplement = searchObservationLexicallySupplement(
        db,
        options,
        match,
        new Set(hits.map((hit) => Number(hit.row.id))),
        limit - hits.length,
      );
      hits.push(...supplement);
    } catch {
      // The primary FTS index remains usable when its CJK supplement is stale.
    }
  }

  const topicKeys = searchObservationTopicKeyLexically(db, options, limit);
  return mergeLexicalHits(hits, topicKeys, limit);
}

/** Keep the import visible to TypeScript consumers that build store adapters. */
export type SqliteLexicalObservation = Observation;
