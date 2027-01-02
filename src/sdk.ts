/**
 * Memorix SDK — Programmatic API for embedding Memorix into your own projects.
 *
 * Usage:
 *   import { createMemoryClient } from 'memorix/sdk';
 *
 *   const client = await createMemoryClient({ projectRoot: '/path/to/repo' });
 *   await client.store({ entityName: 'auth', type: 'decision', title: '...', narrative: '...' });
 *   const results = await client.search('auth decisions');
 *   await client.close();
 *
 * For MCP server embedding:
 *   import { createMemorixServer } from 'memorix/sdk';
 *
 *   const { server, projectId } = await createMemorixServer('/path/to/repo');
 *   // Connect to your own transport
 */

import type {
  Observation,
  ObservationType,
  ObservationStatus,
  IndexEntry,
  SearchOptions,
  ProgressInfo,
  ProjectInfo,
  DetectionResult,
  ObservationReader,
  RetrievalQuality,
  SpatialContext,
  ExecutionOutcome,
} from './types.js';
import path from 'node:path';
import { bindRemoteProject, type RemoteProjectSelection } from './project/remote-binding.js';
import {
  createDeviceMemoryAnchor,
  createGitMemoryAnchor,
  createWorkspaceMemoryAnchor,
  type MemoryAnchor,
} from './core/memory-anchor.js';
import {
  canManageObservation,
  canReadObservation,
  filterReadableObservations,
} from './memory/visibility.js';
import { readDeviceState, validateDeviceEvent, type DeviceState, type DeviceStateQuery } from './memory/device-state.js';
import { createCompanion, type CompanionOptions } from './memory/companion.js';
import { retrievalFacade } from './search/retrieval-facade.js';

// ── Re-exports for convenience ──────────────────────────────────────

export { reviewPersonalMemories, previewPersonalArchive, applyPersonalArchive } from './remote/personal-bulk.js';
export type { DeviceState, DeviceStateQuery } from './memory/device-state.js';
export { registerRemoteProject, lookupRemoteProject } from './project/remote-registry.js';
export { selectIssueHistory, type IssueHistoryEntry } from './search/issue-history.js';
export { createMemorixServer } from './server.js';
export { grantRemotePersonalAccess, revokeRemotePersonalAccess } from './project/personal-access.js';
export type { CreateMemorixServerOptions } from './server.js';
export { detectProject, detectProjectWithDiagnostics } from './project/detector.js';
export { resolveGitRemoteIdentity } from './project/remote-identity.js';
export {
  createDeviceMemoryAnchor,
  createGitMemoryAnchor,
  createWorkspaceMemoryAnchor,
  isDeviceMemoryAnchor,
  type MemoryAnchor,
  type MemoryAnchorKind,
  type CreateDeviceAnchorInput,
  type CreateWorkspaceAnchorInput,
} from './core/memory-anchor.js';
export * from './types.js';
export { searchSnapshot, type SnapshotSearchOptions, type SnapshotDocument } from './search/snapshot-search.js';
export {
  prepareMemoryReader, readMemory, type ReaderOptions, type MemoryRequest, type MemoryResponder, type MemoryPassage,
} from './search/memory-reader.js';
export { rerankMemoryPassages } from './search/passage-ranking.js';
export {
  previewPersonalImport, applyPersonalImport, previewPersonalReturn, restorePersonalCopy,
  type PersonalImport, type PersonalRecovery, type PersonalCheckpoint,
} from './remote/personal-migration.js';
export type { ObservationRevisionView } from './memory/observation-history.js';
export { previewPersonalErasure, applyPersonalErasure } from './remote/personal-erase.js';
export { reviewMemory, type EvidenceLine, type EvidenceResult, type EvidenceVerdict, type ReviewOptions } from './search/evidence-review.js';
export {
  readAdaptiveMemory, type AdaptiveReaderOptions, type AdaptiveReadResult, type ReadDecision, type ReadTrigger,
} from './search/adaptive-reader.js';
export type { StyleHint } from './memory/preference-signals.js';
export {
  issueRemoteDevice, authorizeRemoteDevice, revokeRemoteDevice,
  type RemoteDeviceGrant, type RemoteProjectLookup,
} from './project/device-access.js';
export type { CompanionOptions, CompanionTurn, CompanionExport, CompanionExportRecord } from './memory/companion.js';
export {
  rankConversation, conversationExcerpt, type ConversationVector, type ConversationEmbedder,
} from './search/conversation.js';

// ── SDK Client ──────────────────────────────────────────────────────

export type { RemoteProjectSelection } from './project/remote-binding.js';

/** Options for creating a MemoryClient (supports Git repos and non-Git embodied devices). */
export interface MemoryClientOptions {
  /** Server-side selection from trusted grants. Requires an explicit absolute dataDir. */
  remoteProject?: RemoteProjectSelection;
  /** Absolute path to a Git project root (standard coding-agent anchor). */
  projectRoot?: string;
  /** Embodied / edge device identifier (enables Git-free local SQLite memory). */
  deviceId?: string;
  /** Optional physical environment or deployment site for a device anchor. */
  environmentId?: string;
  /** Explicit pre-built MemoryAnchor (overrides projectRoot / deviceId). */
  anchor?: MemoryAnchor;
  /** Optional explicit SQLite data directory override (useful on edge hardware). */
  dataDir?: string;
  /**
   * If true, suppress console.error diagnostic logs during initialization.
   * Default: false.
   */
  silent?: boolean;
}

/** Input for storing an observation */
export interface StoreInput {
  entityName: string;
  type: ObservationType;
  title: string;
  narrative: string;
  facts?: string[];
  filesModified?: string[];
  concepts?: string[];
  topicKey?: string;
  sessionId?: string;
  progress?: ProgressInfo;
  source?: 'agent' | 'git' | 'manual';
  commitHash?: string;
  relatedCommits?: string[];
  relatedEntities?: string[];
  sourceDetail?: 'explicit' | 'hook' | 'git-ingest';
  valueCategory?: 'core' | 'contextual' | 'ephemeral';
  /** ISO-8601 timestamp when this fact became valid (defaults to createdAt) */
  validFrom?: string;
  /** Optional ISO-8601 timestamp when this fact expires / becomes invalid */
  validUntil?: string;
  /** Optional physical/spatial metadata for embodied robotics & edge hardware */
  spatialContext?: SpatialContext;
  /** Optional execution outcome & reward signal for procedural consolidation */
  executionOutcome?: ExecutionOutcome;
}

/** Result from storing an observation */
export interface StoreResult {
  observation: Observation;
  upserted: boolean;
  restoredFrom?: Observation['status'];
}

/** Options for searching */
export interface ClientSearchOptions {
  query: string;
  /** Filter by observation type */
  type?: ObservationType;
  /** Filter by observation source */
  source?: 'agent' | 'git' | 'manual';
  /** Filter by status. Default: 'active' */
  status?: ObservationStatus | 'all';
  /** Maximum results. Default: 20 */
  limit?: number;
  /** Retrieval profile. Default: balanced. */
  quality?: RetrievalQuality;
  /** Point-in-time ISO-8601 timestamp for Bi-Temporal time-travel queries */
  asOf?: string;
  /** Include expired or superseded observations in results */
  includeExpired?: boolean;
}

/** Result from resolving observations */
export interface ResolveResult {
  resolved: number[];
  notFound: number[];
}

const activeSdkClients = new Map<string, number>();
let activeSdkDataDir: string | null = null;

/**
 * A lightweight, self-contained memory client for reading and writing
 * Memorix observations without MCP overhead.
 *
 * Each client initializes its own SQLite backend and Orama search index,
 * scoped to a single project. It is an unbound project reader by default, so
 * it exposes only project-shared records and cannot alter personal or team
 * records. Use an identity-bound MCP session for private coordination data.
 * Call `close()` when done to release resources.
 */
export class MemoryClient {
  private _projectId: string;
  private _projectRoot: string;
  private _dataDir: string;
  private _anchor: MemoryAnchor;
  /** SDK calls are unbound by default, so they see only project-shared records. */
  private _reader: ObservationReader;
  private _closed = false;

  // Internal module references — loaded lazily to avoid top-level side effects
  private _observations!: typeof import('./memory/observations.js');
  private _oramaStore!: typeof import('./store/orama-store.js');
  private _obsStore!: typeof import('./store/obs-store.js');
  private _freshness!: typeof import('./memory/freshness.js');
  private _sdkRefRegistered = false;

  /** @internal — use createMemoryClient() instead */
  constructor(projectId: string, projectRoot: string, dataDir: string, anchor?: MemoryAnchor, private readonly exactProject = false) {
    this._projectId = projectId;
    this._projectRoot = projectRoot;
    this._dataDir = dataDir;
    this._anchor = anchor ?? createGitMemoryAnchor({ id: projectId, rootPath: projectRoot });
    this._reader = { projectId };
  }

  /** The canonical project/anchor ID (Git `owner/repo` or `device/<id>` / `workspace/<id>`) */
  get projectId(): string { return this._projectId; }

  /** The domain anchor metadata (git, device, or workspace) */
  get anchor(): MemoryAnchor { return this._anchor; }

  /** The project root path (empty string for pure device anchors without a filesystem root) */
  get projectRoot(): string { return this._projectRoot; }

  /** The Memorix data directory for this project */
  get dataDir(): string { return this._dataDir; }

  /**
   * @internal Initialize stores and search index.
   * Called by createMemoryClient(). Do not call directly.
   */
  async _init(silent: boolean): Promise<void> {
    const normalizedDataDir = path.resolve(this._dataDir);
    if (activeSdkDataDir && activeSdkDataDir !== normalizedDataDir) {
      throw new Error(
        '[memorix-sdk] Multiple active clients with different data directories are not supported in one process; use separate processes.',
      );
    }
    // Suppress logs if requested
    const originalError = console.error;
    if (silent) {
      console.error = () => {};
    }

    try {
      this._obsStore = await import('./store/obs-store.js');
      this._observations = await import('./memory/observations.js');
      this._oramaStore = await import('./store/orama-store.js');
      this._freshness = await import('./memory/freshness.js');

      // Initialize observation store (SQLite backend)
      await this._obsStore.initObservationStore(this._dataDir);

      // Initialize observations in-memory state
      await this._observations.initObservations(this._dataDir);

      // Prepare search index (hydrate Orama from SQLite)
      await this._observations.prepareSearchIndex();
      activeSdkDataDir = normalizedDataDir;
      activeSdkClients.set(normalizedDataDir, (activeSdkClients.get(normalizedDataDir) ?? 0) + 1);
      this._sdkRefRegistered = true;
    } finally {
      if (silent) {
        console.error = originalError;
      }
    }
  }

  private _ensureOpen(): void {
    if (this._closed) throw new Error('[memorix-sdk] MemoryClient is closed');
  }

  /**
   * Store a new observation (or upsert if topicKey matches an existing one).
   *
   * @example
   * ```ts
   * const { observation } = await client.store({
   *   entityName: 'auth-module',
   *   type: 'decision',
   *   title: 'Use JWT for API auth',
   *   narrative: 'Chose JWT over session cookies for stateless API authentication.',
   *   facts: ['Token expiry: 1h', 'Refresh token: 7d'],
   * });
   * ```
   */
  async store(input: StoreInput): Promise<StoreResult> {
    this._ensureOpen();
    if (this._anchor.kind === 'device') validateDeviceEvent(input);
    return this._observations.storeObservation({
      ...input,
      projectId: this._projectId,
      visibilityReader: this._reader,
    });
  }

  /** Opt-in v1 companion for a dedicated, single-owner, non-Git workspace. */
  companion(options?: CompanionOptions) {
    this._ensureOpen();
    return createCompanion(this, {
      pages: () => this._activePages(),
      lookup: async key => {
        this._ensureOpen();
        const row = await this._obsStore.getObservationStore().findByTopicKey(this._projectId, key);
        return row && canReadObservation(row, this._reader) ? row : undefined;
      },
      save: (input, previous, beforeCommit) => {
        this._ensureOpen();
        return this._observations.storeObservation({
          ...input, projectId: this._projectId, visibilityReader: this._reader, expectedTopic: previous, onPersisted: beforeCommit,
        });
      },
      close: async (rows, expire) => {
        this._ensureOpen();
        const snapshots = new Map(rows.map(row => [row.id, row]));
        const result = await this._observations.resolveObservations([...snapshots.keys()], 'resolved', {
          releaseExpiredTopic: expire,
          matches: row => {
            const old = snapshots.get(row.id);
            return !!old && canManageObservation(row, this._reader) && row.status === 'active'
              && row.entityName === 'companion' && row.topicKey === old.topicKey && row.createdAt === old.createdAt
              && row.revisionCount === old.revisionCount && row.validUntil === old.validUntil
              && (!expire || (row.sourceDetail === 'hook' && row.valueCategory === 'contextual'
                && !!row.validUntil && Date.parse(row.validUntil) <= Date.now()));
          },
        });
        return result.resolved;
      },
    }, options);
  }

  private async *_activePages(): AsyncGenerator<Observation[]> {
    let afterId = 0;
    for (;;) {
      this._ensureOpen();
      const page = await this._obsStore.getObservationStore().loadByProject(
        this._projectId, { status: 'active', afterId, limit: 128 },
      );
      yield filterReadableObservations(page, this._reader);
      if (page.length < 128) return;
      afterId = page[page.length - 1].id;
    }
  }

  /** Read the last known event at a device and environment, independent of text ranking. */
  async deviceState(query: DeviceStateQuery): Promise<DeviceState> {
    this._ensureOpen();
    return readDeviceState(this._obsStore.getObservationStore(), { ...this._anchor, id: this._projectId }, query);
  }

  /**
   * Search observations using full-text and optional vector search.
   *
   * @example
   * ```ts
   * const results = await client.search({ query: 'authentication decisions' });
   * for (const r of results) {
   *   console.log(`${r.title} (score: ${r.score})`);
   * }
   * ```
   */
  async search(options: ClientSearchOptions): Promise<IndexEntry[]> {
    this._ensureOpen();
    await this._freshness.withFreshIndex(() => {}, { loadCorpus: false });

    const searchOpts: SearchOptions = {
      query: options.query,
      projectId: this._projectId,
      ...(this.exactProject ? { exactProject: true } : {}),
      limit: options.limit ?? 20,
      type: options.type,
      source: options.source,
      status: options.status ?? 'active',
      quality: options.quality,
      asOf: options.asOf,
      includeExpired: options.includeExpired,
      reader: this._reader,
    };

    return (await retrievalFacade.search(searchOpts)).entries;
  }

  /**
   * Get a single observation by ID.
   */
  async get(id: number): Promise<Observation | undefined> {
    this._ensureOpen();
    const observation = await this._obsStore.getObservationStore().getById(id);
    if (observation?.projectId !== this._projectId) return undefined;
    return observation && canReadObservation(observation, this._reader) ? observation : undefined;
  }

  /** Explicit inspection only. Old versions never participate in ordinary search. */
  async history(observationId: number) {
    const { listObservationRevisions } = await import('./memory/observation-history.js');
    this._ensureOpen();
    return listObservationRevisions({
      dataDir: this._dataDir, projectId: this._projectId, observationId, reader: this._reader,
    });
  }

  /** What version was recorded at this instant, under the caller's current scope? */
  async getAsOf(observationId: number, asOf: string) {
    const { readObservationRevisionAsOf } = await import('./memory/observation-history.js');
    this._ensureOpen();
    return readObservationRevisionAsOf({
      dataDir: this._dataDir, projectId: this._projectId, observationId, reader: this._reader, asOf,
    });
  }

  /**
   * Get all observations for this project.
   */
  async getAll(): Promise<Observation[]> {
    this._ensureOpen();
    return filterReadableObservations(
      await this._obsStore.getObservationStore().loadByProject(this._projectId),
      this._reader,
    );
  }

  /**
   * Get the total observation count for this project.
   */
  async count(): Promise<number> {
    this._ensureOpen();
    await this._freshness.withFreshIndex(() => {}, { loadCorpus: false });
    const store = this._obsStore.getObservationStore();
    return store.countByProject(this._projectId, { visibility: 'project' });
  }

  /**
   * Mark observations as resolved or archived.
   *
   * Resolved observations are hidden from default search but recoverable.
   * Archived observations are permanently hidden.
   *
   * @example
   * ```ts
   * await client.resolve([1, 2, 3]);
   * await client.resolve([4], 'archived');
   * ```
   */
  async resolve(
    ids: number[],
    status: ObservationStatus = 'resolved',
    options?: { supersededBy?: number; validUntil?: string },
  ): Promise<ResolveResult> {
    this._ensureOpen();
    const store = this._obsStore.getObservationStore();
    if (options?.supersededBy !== undefined && !await this.get(options.supersededBy)) {
      throw new Error('Replacement observation unavailable in this scope.');
    }
    const manageableIds: number[] = [];
    for (const id of ids) {
      const observation = await store.getById(id);
      if (observation?.projectId === this._projectId && canManageObservation(observation, this._reader)) {
        manageableIds.push(id);
      }
    }
    const deniedIds = ids.filter((id) => !manageableIds.includes(id));
    const result = await this._observations.resolveObservations(manageableIds, status, options);
    return {
      resolved: result.resolved,
      notFound: [...new Set([...result.notFound, ...deniedIds])],
    };
  }

  /**
   * Release resources (close SQLite handle, reset index).
   * The client cannot be used after calling close().
   */
  async close(): Promise<void> {
    if (this._closed) return;
    this._closed = true;
    const normalizedDataDir = path.resolve(this._dataDir);
    const currentRefs = activeSdkClients.get(normalizedDataDir) ?? 0;
    const remainingRefs = Math.max(0, currentRefs - (this._sdkRefRegistered ? 1 : 0));
    if (remainingRefs > 0) {
      activeSdkClients.set(normalizedDataDir, remainingRefs);
      this._sdkRefRegistered = false;
      return;
    }
    activeSdkClients.delete(normalizedDataDir);
    if (activeSdkDataDir === normalizedDataDir) activeSdkDataDir = null;
    try {
      this._obsStore.resetObservationStore();
      await this._oramaStore.resetDb();
    } catch {
      // best-effort cleanup
    }
    // ObservationStore.close() only detaches from the shared handle.
    // Release this dataDir so Windows can unlink memorix.db after close().
    try {
      const { closeDatabase } = await import('./store/sqlite-db.js');
      closeDatabase(this._dataDir);
    } catch {
      // best-effort cleanup
    }
    try {
      const { closeSemanticIndex } = await import('./search/semantic-index.js');
      await closeSemanticIndex(this._dataDir);
    } catch {
      // best-effort cleanup
    }
  }
}

/**
 * Create a new MemoryClient for a project.
 *
 * This initializes SQLite, loads observations, and prepares the search index.
 * Each client is independent — you can have multiple clients for different projects.
 *
 * A trusted server without a checkout can select a registered Git project.
 * Authenticate and authorize the caller for this origin before opening the client.
 * The host owns the absolute data directory and the full, unique binding list.
 * Never spread request bodies into SDK options. This client uses local SQLite.
 *
 * @example
 * ```ts
 * const client = await createMemoryClient({
 *   dataDir: '/srv/memorix/data',
 *   remoteProject: {
 *     origin: 'https://git.example.org/team/library',
 *     bindings: [{ origin: 'https://git.example.org/team/library', projectId: 'old-team/library' }],
 *   },
 * });
 * ```
 *
 * @example
 * ```ts
 * import { createMemoryClient } from 'memorix/sdk';
 *
 * const client = await createMemoryClient({ projectRoot: '/home/user/my-project' });
 *
 * // Store a memory
 * await client.store({
 *   entityName: 'api-gateway',
 *   type: 'gotcha',
 *   title: 'Rate limiter resets on deploy',
 *   narrative: 'In-memory rate limiter state is lost on every deploy...',
 * });
 *
 * // Search memories
 * const results = await client.search({ query: 'rate limiter' });
 *
 * // Clean up
 * await client.close();
 * ```
 */
export async function createMemoryClient(options: MemoryClientOptions): Promise<MemoryClient> {
  const { projectRoot, deviceId, environmentId, silent = false } = options;
  let anchor: MemoryAnchor;

  if (options.remoteProject !== undefined) {
    if (projectRoot !== undefined || deviceId !== undefined || environmentId !== undefined || options.anchor !== undefined) {
      throw new Error('[memorix-sdk] Remote project selection cannot be mixed with local selectors');
    }
    if (!options.dataDir || !path.isAbsolute(options.dataDir)) {
      throw new Error('[memorix-sdk] Remote project selection requires an absolute dataDir');
    }
    anchor = bindRemoteProject(options.remoteProject);
  } else if (options.anchor) {
    anchor = options.anchor;
  } else if (deviceId) {
    anchor = createDeviceMemoryAnchor({
      deviceId,
      environmentId,
      ...(projectRoot ? { rootPath: projectRoot } : {}),
    });
  } else {
    if (!projectRoot) {
      throw new Error(
        '[memorix-sdk] Either `projectRoot` (Git repository), `deviceId` (embodied/edge device), or `anchor` is required.',
      );
    }
    const { detectProject: detect } = await import('./project/detector.js');
    const project = detect(projectRoot);
    if (!project) {
      throw new Error(
        `[memorix-sdk] No Git repository found at "${projectRoot}". ` +
        'Pass a Git-tracked projectRoot, or pass `deviceId` / `anchor` for non-Git edge devices.',
      );
    }
    anchor = createGitMemoryAnchor(project);
  }

  // SDK, CLI, hooks, and HTTP MCP share the same flat SQLite data directory by default.
  const { getProjectDataDir } = await import('./store/persistence.js');
  const dataDir = options.dataDir ? path.resolve(options.dataDir) : await getProjectDataDir(anchor.id);

  const client = new MemoryClient(anchor.id, anchor.rootPath ?? '', dataDir, anchor, options.remoteProject !== undefined);
  await client._init(silent);
  return client;
}
