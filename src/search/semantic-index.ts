import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { EmbeddingProvider } from '../embedding/provider.js';
import { acquireLock, releaseLock } from '../store/file-lock.js';
import type { VectorRevision } from '../store/obs-store.js';

export interface SemanticIndexProfile {
  key: string;
  provider: string;
  dimensions: number;
}

export interface SemanticVectorRecord {
  observationId: number;
  projectId: string;
  status: string;
  visibility?: string;
  vector: number[];
  /** Process-local guard for canonical observations. Never serialized to Lance. */
  revision?: VectorRevision;
}

export interface SemanticVectorHit {
  observationId: number;
  projectId: string;
  status?: string;
  visibility?: string;
  distance: number;
}

const SEMANTIC_INDEX_DIR = 'semantic-index';
const TABLE_PREFIX = 'observations_';
const DEFAULT_INDEX_THRESHOLD = 10_000;
const MAX_INDEX_PARTITIONS = 32;
const DEFAULT_WRITE_BATCH_SIZE = 100;
const DEFAULT_WRITE_FLUSH_MS = 50;
const DEFAULT_OPTIMIZE_EVERY = 20;
const DEFAULT_VERSION_RETENTION_MS = 24 * 60 * 60 * 1000;

type SemanticIndexState = {
  key: string;
  dataDir: string;
  profile: SemanticIndexProfile;
  connection: any;
  table: any | null;
};

const statePromises = new Map<string, Promise<SemanticIndexState | null>>();
const readers = new Map<string, number>();
const writeQueues = new Map<string, Promise<void>>();
const indexBuilds = new Map<string, Promise<boolean>>();
const mutationCounts = new Map<string, number>();
type PendingVectorBatch = {
  dataDir: string;
  profile: SemanticIndexProfile;
  records: Map<string, SemanticVectorRecord>;
  waiters: Array<{ resolve: () => void; reject: (error: unknown) => void }>;
  timer?: ReturnType<typeof setTimeout>;
};
const pendingVectorBatches = new Map<string, PendingVectorBatch>();
let availability: boolean | undefined;
let warnedRefinedFallback = false;
const requireFromHere = createRequire(import.meta.url);

export function createSemanticIndexProfile(provider: Pick<EmbeddingProvider, 'name' | 'dimensions'>): SemanticIndexProfile {
  return {
    key: `${provider.name}:${provider.dimensions}`,
    provider: provider.name,
    dimensions: provider.dimensions,
  };
}

function stateKey(dataDir: string, profile: SemanticIndexProfile): string {
  return `${path.resolve(dataDir)}::${profile.key}`;
}

function tableName(profile: SemanticIndexProfile): string {
  const digest = createHash('sha256').update(profile.key).digest('hex').slice(0, 20);
  return `${TABLE_PREFIX}${digest}`;
}

function indexRoot(dataDir: string): string {
  return path.join(dataDir, SEMANTIC_INDEX_DIR);
}

async function loadLanceDb(): Promise<any | null> {
  if (availability === false) return null;
  try {
    // Keep the native optional dependency out of the main tsup bundle. The
    // package is resolved only on the machine that actually opts into the
    // persistent semantic accelerator.
    let load: NodeRequire;
    try {
      load = requireFromHere;
      load.resolve('@lancedb/lancedb');
    } catch (error) {
      // Only Vitest uses a virtual module URL. Never load native code from
      // the current workspace when the global CLI lacks this extension.
      if (!process.env.VITEST) throw error;
      load = createRequire(path.join(process.cwd(), 'package.json'));
      load.resolve('@lancedb/lancedb');
    }
    // Use the runtime require handle rather than a static import: LanceDB ships
    // platform-specific native files and must remain outside the main bundle.
    const module = load('@lancedb/lancedb');
    availability = true;
    return module;
  } catch (error) {
    availability = false;
    if (process.env.MEMORIX_SEMANTIC_INDEX === 'lancedb') {
      console.warn(
        `[memorix] LanceDB semantic index unavailable; falling back to Orama: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return null;
  }
}

export async function isSemanticIndexAvailable(): Promise<boolean> {
  return (await loadLanceDb()) !== null;
}

export function semanticIndexEnabled(): boolean {
  return process.env.MEMORIX_SEMANTIC_INDEX !== 'off' && process.env.MEMORIX_SEMANTIC_INDEX !== 'orama';
}

async function openExistingTable(connection: SemanticIndexState['connection'], profile: SemanticIndexProfile) {
  const names = typeof connection.tableNames === 'function'
    ? await connection.tableNames()
    : (await connection.listTables()).tables;
  const name = tableName(profile);
  return names.includes(name) ? connection.openTable(name) : null;
}

async function openState(dataDir: string, profile: SemanticIndexProfile): Promise<SemanticIndexState | null> {
  if (!semanticIndexEnabled()) return null;
  const lance = await loadLanceDb();
  if (!lance) return null;

  // A detached backfill worker commits through its own connection.
  const connection = await lance.connect(indexRoot(dataDir), { readConsistencyInterval: 0 });
  try {
    const table = await openExistingTable(connection, profile);
    return { key: stateKey(dataDir, profile), dataDir, profile, connection, table };
  } catch (error) {
    connection.close?.();
    throw error;
  }
}

/** Identity of one vector row; keep project scope through every derived operation. */
export function semanticVectorKey(projectId: string, observationId: number): string {
  return `${projectId}:${Math.trunc(observationId)}`;
}

function toLanceRow(record: SemanticVectorRecord): Record<string, unknown> {
  return {
    observation_id: record.observationId,
    project_id: record.projectId,
    status: record.status,
    visibility: record.visibility ?? 'project',
    vector: record.vector,
  };
}

async function getState(
  dataDir: string,
  profile: SemanticIndexProfile,
  seed?: SemanticVectorRecord[],
): Promise<SemanticIndexState | null> {
  const key = stateKey(dataDir, profile);
  let statePromise = statePromises.get(key);
  const cached = Boolean(statePromise);
  if (!statePromise) {
    statePromise = openState(dataDir, profile).catch(error => {
      if (statePromises.get(key) === statePromise) statePromises.delete(key);
      throw error;
    });
    statePromises.set(key, statePromise);
  }
  const state = await statePromise;
  if (!state || state.table) return state;
  if (!seed?.length) {
    // A reader opened before the first external write has no table to refresh.
    if (cached) {
      const table = await openExistingTable(state.connection, profile);
      if (table) state.table ??= table;
    }
    return state;
  }

  // A write queue serializes table creation, so this branch is only reached by
  // the first writer for a profile.
  const lance = await loadLanceDb();
  if (!lance) return null;
  try {
    state.table = await state.connection.createTable(tableName(profile), seed.map(toLanceRow));
  } catch {
    // Another process may have created it between tableNames() and createTable().
    state.table = await state.connection.openTable(tableName(profile));
  }
  return state;
}

function escapeSqlString(value: string): string {
  return value.replace(/'/g, "''");
}

type ProjectScope = string | string[] | { projectId: string; excludeIds: number[] };

function projectPredicate(projectIds?: ProjectScope): string | null {
  if (projectIds && typeof projectIds === 'object' && !Array.isArray(projectIds)) {
    const { projectId, excludeIds } = projectIds;
    if (!projectId || excludeIds.length > 256 || excludeIds.some(id => !Number.isSafeInteger(id) || id < 1)) {
      throw new Error('Invalid vector scope');
    }
    const project = projectPredicate(projectId);
    return excludeIds.length ? `(${project}) AND observation_id NOT IN (${excludeIds.join(', ')})` : project;
  }
  if (!projectIds) return null;
  const values = (Array.isArray(projectIds) ? projectIds : [projectIds]).filter(Boolean);
  if (values.length === 0) return '1 = 0';
  return values.length === 1
    ? `project_id = '${escapeSqlString(values[0])}'`
    : `project_id IN (${values.map((value) => `'${escapeSqlString(value)}'`).join(', ')})`;
}

function queueOperation(key: string, operation: () => Promise<void>): Promise<void> {
  const previous = writeQueues.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(operation);
  const tail = run.catch(() => undefined).finally(() => {
    if (writeQueues.get(key) === tail) writeQueues.delete(key);
  });
  writeQueues.set(key, tail);
  return run;
}

async function readIndex<T>(
  dataDir: string, profile: SemanticIndexProfile, work: (state: SemanticIndexState | null) => Promise<T>,
): Promise<T> {
  const key = stateKey(dataDir, profile);
  readers.set(key, (readers.get(key) ?? 0) + 1);
  try {
    return await work(await getState(dataDir, profile));
  } finally {
    const left = (readers.get(key) ?? 1) - 1;
    if (left) readers.set(key, left);
    else readers.delete(key);
  }
}

function releaseHandles(state: SemanticIndexState | null | undefined) {
  try { state?.table?.close?.(); } catch { /* already closed */ }
  try { state?.connection?.close?.(); } catch { /* already closed */ }
}

/** Keep recent optimization counters, never an unbounded list of cold project paths. */
export async function releaseIdleSemanticIndexes(): Promise<number> {
  let released = 0;
  for (const [key, pending] of [...statePromises]) {
    const state = await pending.catch(() => null);
    if (statePromises.get(key) !== pending || readers.has(key) || pendingVectorBatches.has(key)
        || writeQueues.has(key) || indexBuilds.has(key)) continue;
    statePromises.delete(key);
    releaseHandles(state);
    if (state) released++;
  }
  for (const key of mutationCounts.keys()) {
    if (mutationCounts.size <= 128) break;
    if (!statePromises.has(key) && !writeQueues.has(key)) mutationCounts.delete(key);
  }
  return released;
}

function positiveEnvInt(name: string, fallback: number): number {
  const value = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function semanticWriteBatchSize(): number {
  return positiveEnvInt('MEMORIX_SEMANTIC_WRITE_BATCH_SIZE', DEFAULT_WRITE_BATCH_SIZE);
}

function semanticWriteFlushMs(): number {
  return positiveEnvInt('MEMORIX_SEMANTIC_WRITE_FLUSH_MS', DEFAULT_WRITE_FLUSH_MS);
}

function semanticOptimizeEvery(): number {
  return positiveEnvInt('MEMORIX_SEMANTIC_OPTIMIZE_EVERY', DEFAULT_OPTIMIZE_EVERY);
}

function semanticVersionRetentionMs(): number {
  return positiveEnvInt('MEMORIX_SEMANTIC_VERSION_RETENTION_MS', DEFAULT_VERSION_RETENTION_MS);
}

async function optimizeState(state: SemanticIndexState): Promise<void> {
  if (!state.table || typeof state.table.optimize !== 'function') return;
  await state.table.optimize({
    cleanupOlderThan: new Date(Date.now() - semanticVersionRetentionMs()),
    deleteUnverified: false,
  });
}

async function mergeVectors(
  dataDir: string, profile: SemanticIndexProfile, records: SemanticVectorRecord[], incrementalOnly = false,
): Promise<void> {
  if (records.length === 0) return;
  // Foreground writers do not hold the detached worker's lease. Serialize
  // validation and publication across processes, never embedding or optimize.
  const lock = records.some(record => record.revision) ? path.join(dataDir, '.vector-merge.lock') : null;
  if (lock) await acquireLock(lock);
  let state: SemanticIndexState | null;
  try {
    const current = records.filter(record => !record.revision || record.revision.isCurrent());
    if (!current.length) return;
    state = await getState(dataDir, profile, current);
    if (!state?.table) {
      if (incrementalOnly) throw new Error('No semantic table available for publication');
      return;
    }
    await state.table
      .mergeInsert(['project_id', 'observation_id'])
      .whenMatchedUpdateAll()
      .whenNotMatchedInsertAll()
      .execute(current.map(toLanceRow));
    for (const record of current) record.revision?.markPersisted();
  } finally {
    if (lock) await releaseLock(lock);
  }
  // A bounded remote drain must not promote a single write to an index build or compaction.
  if (incrementalOnly) return;
  const key = stateKey(dataDir, profile);
  const mutationCount = (mutationCounts.get(key) ?? 0) + 1;
  mutationCounts.delete(key); // Move the last writer to the end of the eviction order.
  if (mutationCount >= semanticOptimizeEvery()) {
    await optimizeState(state).catch(() => undefined);
  } else {
    mutationCounts.set(key, mutationCount);
  }
  // Build the ANN index asynchronously once the table is large enough. The
  // current write remains cheap and the unindexed tail stays queryable while
  // LanceDB trains the derived HNSW/SQ index.
  void ensureSemanticIndex(dataDir, profile);
}

function flushPendingVectorBatch(key: string): Promise<void> {
  const pending = pendingVectorBatches.get(key);
  if (!pending) return Promise.resolve();
  if (pending.timer) clearTimeout(pending.timer);
  pendingVectorBatches.delete(key);
  const records = [...pending.records.values()];
  const waiters = pending.waiters.splice(0);
  return queueOperation(key, () => mergeVectors(pending.dataDir, pending.profile, records))
    .then(() => waiters.forEach((waiter) => waiter.resolve()))
    .catch((error) => {
      waiters.forEach((waiter) => waiter.reject(error));
    });
}

export function upsertSemanticVector(
  dataDir: string,
  profile: SemanticIndexProfile,
  record: SemanticVectorRecord,
): Promise<void> {
  // A late embedding must not evict a newer row waiting in the same batch.
  if (record.revision && !record.revision.isCurrent()) return Promise.resolve();
  const key = stateKey(dataDir, profile);
  let pending = pendingVectorBatches.get(key);
  if (!pending) {
    pending = { dataDir, profile, records: new Map(), waiters: [] };
    pendingVectorBatches.set(key, pending);
  }
  pending.records.set(`${record.projectId}:${record.observationId}`, record);
  const promise = new Promise<void>((resolve, reject) => pending!.waiters.push({ resolve, reject }));
  if (pending.records.size >= semanticWriteBatchSize()) void flushPendingVectorBatch(key);
  else if (!pending.timer) pending.timer = setTimeout(() => { void flushPendingVectorBatch(key); }, semanticWriteFlushMs());
  return promise;
}

export function upsertSemanticVectors(
  dataDir: string,
  profile: SemanticIndexProfile,
  records: SemanticVectorRecord[],
): Promise<void> {
  return queueOperation(stateKey(dataDir, profile), () => mergeVectors(dataDir, profile, records));
}

/** Probe only the requested project before spending a query embedding on a snapshot. */
export async function hasProjectVectors(
  dataDir: string, profile: SemanticIndexProfile, projectId: string, excludeIds: number[] = [],
): Promise<boolean> {
  if (!projectId || !existsSync(indexRoot(dataDir)) || !semanticIndexEnabled()) return false;
  return readIndex(dataDir, profile, async state => {
    if (!state?.table) return false;
    const rows = await state.table.query().where(projectPredicate({ projectId, excludeIds })!)
      .select(['observation_id']).limit(1).toArray();
    return rows.length > 0;
  });
}

/** Return persisted project/id keys without loading vector payloads. */
export async function listSemanticVectorKeys(
  dataDir: string,
  profile: SemanticIndexProfile,
): Promise<Set<string> | null> {
  return readIndex(dataDir, profile, async state => {
    if (!state?.table) return null;
    const keys = new Set<string>();
    // Consume Arrow batches directly. Do not retain a second, JS object per row.
    for await (const batch of state.table.query().select(['observation_id', 'project_id'])) {
      const ids = batch.getChild('observation_id');
      const projects = batch.getChild('project_id');
      for (let i = 0; i < batch.numRows; i++) {
        const id = Number(ids.get(i));
        const project = String(projects.get(i) ?? '');
        if (Number.isSafeInteger(id) && project) keys.add(semanticVectorKey(project, id));
      }
    }
    return keys;
  });
}

/** Check a small candidate page without reading every key in the semantic table. */
export async function findSemanticVectorKeys(
  dataDir: string,
  profile: SemanticIndexProfile,
  candidates: readonly Pick<SemanticVectorRecord, 'observationId' | 'projectId'>[],
): Promise<Set<string> | null> {
  const unique = new Map<string, Pick<SemanticVectorRecord, 'observationId' | 'projectId'>>();
  for (const candidate of candidates) {
    if (!candidate.projectId || !Number.isSafeInteger(candidate.observationId)) continue;
    unique.set(semanticVectorKey(candidate.projectId, candidate.observationId), candidate);
  }
  if (unique.size === 0) return new Set();

  return readIndex(dataDir, profile, async state => {
    if (!state) return null;
    if (!state.table) return new Set();

    const predicate = [...unique.values()].map((candidate) =>
      `(project_id = '${escapeSqlString(candidate.projectId)}' AND observation_id = ${Math.trunc(candidate.observationId)})`,
    ).join(' OR ');
    const rows = await state.table.query()
      .where(predicate)
      .select(['observation_id', 'project_id'])
      .toArray();
    const found = new Set<string>();
    for (const row of rows) {
      const observationId = Number(row.observation_id);
      const projectId = String(row.project_id ?? '');
      if (!Number.isSafeInteger(observationId) || !projectId) continue;
      const key = semanticVectorKey(projectId, observationId);
      if (unique.has(key)) found.add(key);
    }
    return found;
  });
}

/** Return persisted vector IDs without loading vector payloads. */
export async function listSemanticVectorIds(
  dataDir: string,
  profile: SemanticIndexProfile,
): Promise<Set<number> | null> {
  const keys = await listSemanticVectorKeys(dataDir, profile);
  if (!keys) return null;
  const ids = new Set<number>();
  for (const key of keys) {
    const observationId = Number(key.slice(key.lastIndexOf(':') + 1));
    if (Number.isSafeInteger(observationId)) ids.add(observationId);
  }
  return ids;
}

/** Read small, operator-safe table statistics without exposing vector data. */
export async function getSemanticIndexStats(
  dataDir: string,
  profile: SemanticIndexProfile,
): Promise<{ rowCount: number; version: number } | null> {
  return readIndex(dataDir, profile, async state => {
    if (!state?.table) return null;
    return {
      rowCount: await state.table.countRows(),
      version: typeof state.table.version === 'function' ? await state.table.version() : 0,
    };
  });
}

/** Compact Lance fragments and prune old manifests for a semantic profile. */
export function optimizeSemanticIndex(
  dataDir: string,
  profile: SemanticIndexProfile,
): Promise<void> {
  const key = stateKey(dataDir, profile);
  return queueOperation(key, async () => {
    const state = await getState(dataDir, profile);
    if (state) await optimizeState(state);
    mutationCounts.set(key, 0);
  });
}

/** Repair all persisted semantic tables without needing an active embedding provider. */
export async function optimizeSemanticIndexes(
  dataDir: string,
  reportIndex?: (name: string, indexed: boolean) => void,
): Promise<string[]> {
  if (!existsSync(indexRoot(dataDir))) return [];
  const lance = await loadLanceDb();
  if (!lance) throw new Error('LanceDB is unavailable; install the optional @lancedb/lancedb package');
  const connection = await lance.connect(indexRoot(dataDir));
  try {
    const names: string[] = typeof connection.tableNames === 'function'
      ? await connection.tableNames()
      : (await connection.listTables()).tables;
    const optimized: string[] = [];
    for (const name of names.filter((value) => value.startsWith(TABLE_PREFIX))) {
      const table = await connection.openTable(name);
      try {
        await table.optimize({
          cleanupOlderThan: new Date(Date.now() - semanticVersionRetentionMs()),
          deleteUnverified: false,
        });
        // Existing, read-mostly stores should not need a dummy write or another embedding.
        if (process.env.MEMORIX_SEMANTIC_INDEX === 'refined') {
          const indexed = await buildIndex(table, true);
          reportIndex?.(name, indexed);
        }
        optimized.push(name);
      } finally {
        table.close?.();
      }
    }
    return optimized;
  } finally {
    try { connection.close?.(); } catch { /* best effort */ }
  }
}

export function deleteSemanticVector(
  dataDir: string,
  profile: SemanticIndexProfile,
  observationId: number,
  projectId?: string,
): Promise<void> {
  return queueOperation(stateKey(dataDir, profile), async () => {
    const state = await getState(dataDir, profile);
    if (!state?.table) return;
    const idFilter = `observation_id = ${Math.trunc(observationId)}`;
    const filter = projectId
      ? `${idFilter} AND project_id = '${escapeSqlString(projectId)}'`
      : idFilter;
    await state.table.delete(filter);
  });
}

/** Publish one already-computed vector. Maintenance remains an explicit operator action. */
export function publishSemanticChange(
  dataDir: string, profile: SemanticIndexProfile, record: SemanticVectorRecord,
): Promise<void> {
  return queueOperation(stateKey(dataDir, profile), () => mergeVectors(dataDir, profile, [record], true));
}

function resolveIndexThreshold(): number {
  const raw = Number.parseInt(process.env.MEMORIX_SEMANTIC_INDEX_THRESHOLD ?? '', 10);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : DEFAULT_INDEX_THRESHOLD;
}

function resolvePartitionCount(rowCount: number): number {
  return Math.max(1, Math.min(MAX_INDEX_PARTITIONS, Math.round(Math.sqrt(rowCount) / 8)));
}

async function buildIndex(table: SemanticIndexState['table'], verify = false): Promise<boolean> {
  if (!table) return false;
  const vectorIndex = async () => (await table.listIndices()).find((index: any) => index.columns?.includes('vector'));
  const validate = async (name: string | undefined) => {
    const stats = name && await table.indexStats(name);
    if (!stats || stats.indexType !== 'IVF_HNSW_SQ' || stats.distanceType !== 'cosine') {
      throw new Error('Expected a cosine IVF_HNSW_SQ vector index. Check the table before retrying repair.');
    }
  };
  const existing = await vectorIndex();
  if (existing) {
    if (verify) await validate(existing.name);
    return true;
  }

  const rowCount = await table.countRows();
  if (rowCount < resolveIndexThreshold()) return false;

  const lance = await loadLanceDb();
  if (!lance?.Index?.hnswSq) {
    if (verify) throw new Error('Refined repair requires LanceDB HNSW/SQ support');
    return false;
  }
  await table.createIndex('vector', {
    ...(verify ? { replace: false } : {}),
    config: lance.Index.hnswSq({
      distanceType: 'cosine',
      numPartitions: resolvePartitionCount(rowCount),
    }),
    waitTimeoutSeconds: 3_600,
  });
  if (verify) await validate((await vectorIndex())?.name);
  return true;
}

/** Start or await a persistent HNSW/SQ build for a large semantic table. */
export function ensureSemanticIndex(
  dataDir: string,
  profile: SemanticIndexProfile,
): Promise<boolean> {
  if (process.env.MEMORIX_SEMANTIC_INDEX === 'exact') return Promise.resolve(false);
  const key = stateKey(dataDir, profile);
  const existing = indexBuilds.get(key);
  if (existing) return existing;
  const build = getState(dataDir, profile)
    .then((state) => state ? buildIndex(state.table) : false)
    .catch(() => false)
    .finally(() => {
      indexBuilds.delete(key);
    });
  indexBuilds.set(key, build);
  return build;
}

/**
 * Search the local semantic shadow index. Results contain IDs only; callers
 * fetch authoritative observation details from SQLite for scope enforcement.
 */
export async function searchSemanticVectors(options: {
  dataDir: string;
  profile: SemanticIndexProfile;
  vector: number[];
  projectId?: ProjectScope;
  status?: string | 'all';
  limit?: number;
}): Promise<SemanticVectorHit[] | null> {
  return readIndex(options.dataDir, options.profile, async state => {
    if (!state?.table) return null;

    const requestedLimit = Math.max(1, Math.floor(options.limit ?? 20));
    const limit = Math.min(10_000, requestedLimit);
    const mode = process.env.MEMORIX_SEMANTIC_INDEX;
    const projectWhere = projectPredicate(options.projectId);
    // Status and visibility are intentionally checked against SQLite after the
    // bounded candidate fetch. The shadow row can lag a lifecycle update by a
    // few milliseconds; filtering here would make a newly-reactivated memory
    // invisible until the next vector write.
    const search = async (strategy: string | undefined) => {
      let query = state.table.vectorSearch(options.vector);
      if (projectWhere) query = query.where(projectWhere);
      if (strategy === 'exact') {
        query = query.distanceType('cosine').bypassVectorIndex();
      } else if (strategy === 'refined') {
        // Reordering SQ candidates alone cannot recover neighbors HNSW never visited.
        // Probe all Memorix partitions and widen exploration even for a small top-k.
        query = query.distanceType('cosine').refineFactor(3)
          .ef(Math.max(160, limit * 6)).nprobes(MAX_INDEX_PARTITIONS);
      }
      return query.limit(limit)
        .select(['observation_id', 'project_id', 'status', 'visibility', '_distance'])
        .toArray();
    };
    const rows = mode === 'refined' ? await search(mode).catch(() => {
      if (!warnedRefinedFallback) {
        warnedRefinedFallback = true;
        console.warn('[memorix] Refined vector query failed. Retrying once with an exact cosine scan.');
      }
      return search('exact');
    }) : await search(mode);

    return rows
      .map((row: any) => ({
        observationId: Number(row.observation_id),
        projectId: String(row.project_id),
        ...(row.status ? { status: String(row.status) } : {}),
        ...(row.visibility ? { visibility: String(row.visibility) } : {}),
        distance: Number(row._distance ?? Number.POSITIVE_INFINITY),
      }))
      .filter((row: SemanticVectorHit) => Number.isFinite(row.distance));
  });
}

/** Close native connections and release this process's derived-index cache. */
export async function closeSemanticIndexes(): Promise<void> {
  await Promise.all([...pendingVectorBatches.keys()].map((key) => flushPendingVectorBatch(key)));
  await Promise.all([...writeQueues.values()]);
  for (const statePromise of statePromises.values()) {
    const state = await statePromise.catch(() => null);
    releaseHandles(state);
  }
  statePromises.clear();
  writeQueues.clear();
  indexBuilds.clear();
  mutationCounts.clear();
}

/** Close only the semantic tables rooted in one Memorix data directory. */
export async function closeSemanticIndex(dataDir: string): Promise<void> {
  const prefix = `${path.resolve(dataDir)}::`;
  for (const key of mutationCounts.keys()) if (key.startsWith(prefix)) mutationCounts.delete(key);
  await Promise.all([...pendingVectorBatches.keys()].filter((key) => key.startsWith(prefix)).map(flushPendingVectorBatch));
  await Promise.all([...writeQueues.entries()].filter(([key]) => key.startsWith(prefix)).map(([, queue]) => queue));
  for (const [key, statePromise] of statePromises.entries()) {
    if (!key.startsWith(prefix)) continue;
    const state = await statePromise.catch(() => null);
    releaseHandles(state);
    statePromises.delete(key);
    writeQueues.delete(key);
    indexBuilds.delete(key);
    mutationCounts.delete(key);
  }
}

/** Close one profile without invalidating other semantic tables in this directory. */
export async function closeSemanticIndexProfile(dataDir: string, profile: SemanticIndexProfile): Promise<void> {
  const key = stateKey(dataDir, profile);
  await flushPendingVectorBatch(key);
  await writeQueues.get(key);
  const state = await statePromises.get(key)?.catch(() => null);
  releaseHandles(state);
  statePromises.delete(key);
  writeQueues.delete(key);
  indexBuilds.delete(key);
  mutationCounts.delete(key);
}

/** @internal Reset state for isolated tests. */
export function resetSemanticIndexRuntime(): void {
  for (const pending of pendingVectorBatches.values()) {
    if (pending.timer) clearTimeout(pending.timer);
  }
  readers.clear();
  pendingVectorBatches.clear();
  statePromises.clear();
  writeQueues.clear();
  indexBuilds.clear();
  mutationCounts.clear();
  availability = undefined;
  warnedRefinedFallback = false;
}
