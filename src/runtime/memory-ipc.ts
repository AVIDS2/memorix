/**
 * Cross-Language Local Memory IPC Server (NDJSON over Named Pipe / Unix Socket)
 *
 * Exposes Memorix's local-first Bi-Temporal Memory Kernel directly to non-Node
 * runtimes (Python, ROS2, C++, Rust, edge/embodied hardware controllers) with
 * sub-millisecond local round-trips and zero cloud dependencies.
 */

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type {
  ExecutionOutcome,
  ObservationStatus,
  ObservationType,
  RetrievalQuality,
  SpatialContext,
} from '../types.js';
import { readDeviceState, validateDeviceEvent, type DeviceStateQuery } from '../memory/device-state.js';
import { createDeviceMemoryAnchor } from '../core/memory-anchor.js';
import {
  initObservations,
  prepareSearchIndex,
  resolveObservations,
  storeObservation,
} from '../memory/observations.js';
import { runSleepReflection } from '../memory/sleep-reflection.js';
import { retrievalFacade } from '../search/retrieval-facade.js';
import { canReadObservation, canManageObservation } from '../memory/visibility.js';
import { getObservationStore, initObservationStore } from '../store/obs-store.js';

export const MEMORY_IPC_PROTOCOL_VERSION = 1;
export const MAX_MEMORY_IPC_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_POSIX_SOCKET_PATH_BYTES = 96;

export type MemoryIpcOperation = 'ping' | 'store' | 'deviceState' | 'search' | 'get' | 'invalidate' | 'reflect';

export interface MemoryIpcRequest {
  v: number;
  id?: string | number;
  op: MemoryIpcOperation;
  /** Optional scope anchor: either projectId or deviceId (+ optional environmentId) */
  projectId?: string;
  deviceId?: string;
  environmentId?: string;
  params?: Record<string, unknown>;
}

export interface MemoryIpcResponse {
  v: number;
  id?: string | number;
  ok: boolean;
  data?: unknown;
  error?: string;
  latencyMs?: number;
}

export interface MemoryIpcServerHandle {
  endpoint: string;
  started: boolean;
  stats: () => { handled: number; errors: number; rejected: number };
  close: () => Promise<void>;
}

export interface StartMemoryIpcServerOptions {
  dataDir: string;
  endpoint?: string;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  /** Optional serializer (e.g. control-plane business queue) */
  runSerialized?: <T>(fn: () => Promise<T>) => Promise<T>;
}

type EnvMap = NodeJS.ProcessEnv | Record<string, string | undefined>;

export function isMemoryIpcEnabled(env: EnvMap = process.env): boolean {
  const raw = env.MEMORIX_MEMORY_IPC?.trim().toLowerCase();
  if (!raw) return true;
  return raw !== '0' && raw !== 'false' && raw !== 'off' && raw !== 'no';
}

export function resolveMemoryIpcEndpoint(
  env: EnvMap = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const explicit = env.MEMORIX_MEMORY_IPC_ENDPOINT?.trim();
  if (explicit) return explicit;

  const home = env.HOME || env.USERPROFILE || os.homedir();
  const rawDataDir = env.MEMORIX_DATA_DIR?.trim() || path.join(home, '.memorix', 'data');
  const normalizedDataDir = path.resolve(rawDataDir);
  const hashInput = platform === 'win32' ? normalizedDataDir.toLowerCase() : normalizedDataDir;
  const hash = createHash('sha256').update(hashInput, 'utf8').digest('hex').slice(0, 16);

  if (platform === 'win32') {
    return `\\\\.\\pipe\\memorix-memory-${hash}`;
  }

  const preferred = env.MEMORIX_DATA_DIR?.trim()
    ? path.join(normalizedDataDir, 'memorix-memory.sock')
    : path.join(home, '.memorix', 'memorix-memory.sock');

  if (Buffer.byteLength(preferred, 'utf8') <= MAX_POSIX_SOCKET_PATH_BYTES) {
    return preferred;
  }
  const filename = `memorix-memory-${hash}.sock`;
  const fallback = path.join(os.tmpdir(), filename);
  // macOS can supply a per-user temp path longer than the socket budget.
  return Buffer.byteLength(fallback, 'utf8') <= MAX_POSIX_SOCKET_PATH_BYTES
    ? fallback
    : path.posix.join('/tmp', filename);
}

function isWindowsNamedPipe(endpoint: string): boolean {
  return /^\\\\\.\\pipe\\/i.test(endpoint);
}

function probeLiveSocket(endpoint: string, timeoutMs = 120): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection(endpoint);
    const finish = (alive: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(alive);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveScopeProjectId(req: MemoryIpcRequest): string {
  if (typeof req.deviceId === 'string' && req.deviceId.trim()) {
    return createDeviceMemoryAnchor({
      deviceId: req.deviceId,
      environmentId: typeof req.environmentId === 'string' ? req.environmentId : undefined,
    }).id;
  }
  if (typeof req.projectId === 'string' && req.projectId.trim()) {
    return req.projectId.trim();
  }
  throw new Error('Either `deviceId` or `projectId` is required.');
}

async function readScopedObservation(id: number, projectId: string) {
  const row = await getObservationStore().getById(id);
  return row?.projectId === projectId && canReadObservation(row, { projectId }) ? row : undefined;
}

async function ensureMemoryStoreReady(dataDir: string): Promise<void> {
  await initObservationStore(dataDir);
  await initObservations(dataDir, { embeddingWriteMode: 'background' });
  await prepareSearchIndex({ skipCachedVectors: true });
}

export async function dispatchMemoryIpcOperation(
  dataDir: string,
  req: MemoryIpcRequest,
): Promise<unknown> {
  if (req.params !== undefined && !isPlainObject(req.params)) {
    throw new Error('`params` must be a JSON object when provided.');
  }
  const params = req.params ?? {};

  switch (req.op) {
    case 'ping':
      return {
        protocolVersion: MEMORY_IPC_PROTOCOL_VERSION,
        service: 'memorix-memory-ipc',
        platform: process.platform,
      };

    case 'store': {
      const projectId = resolveScopeProjectId(req);
      const entityName = String(params.entityName ?? '').trim();
      const title = String(params.title ?? '').trim();
      const narrative = String(params.narrative ?? '').trim();
      if (!entityName || !title || !narrative) {
        throw new Error('store requires non-empty `entityName`, `title`, and `narrative`.');
      }
      if (req.deviceId) validateDeviceEvent(params);
      await ensureMemoryStoreReady(dataDir);
      const result = await storeObservation({
        visibilityReader: { projectId },
        projectId,
        entityName,
        type: (typeof params.type === 'string' ? params.type : 'discovery') as ObservationType,
        title,
        narrative,
        facts: Array.isArray(params.facts) ? params.facts.map(String) : undefined,
        concepts: Array.isArray(params.concepts) ? params.concepts.map(String) : undefined,
        filesModified: Array.isArray(params.filesModified) ? params.filesModified.map(String) : undefined,
        topicKey: typeof params.topicKey === 'string' ? params.topicKey : undefined,
        sessionId: typeof params.sessionId === 'string' ? params.sessionId : undefined,
        validFrom: typeof params.validFrom === 'string' ? params.validFrom : undefined,
        validUntil: typeof params.validUntil === 'string' ? params.validUntil : undefined,
        spatialContext: isPlainObject(params.spatialContext)
          ? (params.spatialContext as unknown as SpatialContext)
          : undefined,
        executionOutcome: isPlainObject(params.executionOutcome)
          ? (params.executionOutcome as unknown as ExecutionOutcome)
          : undefined,
        source: 'agent',
        sourceDetail: 'explicit',
      });
      return {
        id: result.observation.id,
        projectId: result.observation.projectId,
        upserted: result.upserted,
        observation: result.observation,
      };
    }

    case 'deviceState': {
      if (typeof req.deviceId !== 'string' || typeof req.environmentId !== 'string' || req.projectId !== undefined) {
        throw new Error('Device state requires deviceId and environmentId only.');
      }
      const anchor = createDeviceMemoryAnchor({ deviceId: req.deviceId, environmentId: req.environmentId });
      const store = await initObservationStore(dataDir);
      return readDeviceState(store, anchor, params as unknown as DeviceStateQuery);
    }

    case 'search': {
      const projectId = resolveScopeProjectId(req);
      const query = String(params.query ?? '').trim();
      if (!query) throw new Error('search requires non-empty `query`.');
      await ensureMemoryStoreReady(dataDir);

      const zoneFilter = typeof params.zone === 'string' && params.zone.trim()
        ? params.zone.trim().toLowerCase()
        : undefined;
      const limit = typeof params.limit === 'number' && Number.isFinite(params.limit)
        ? Math.max(1, Math.min(100, Math.floor(params.limit)))
        : 20;

      const searchResult = await retrievalFacade.search({
        query,
        projectId,
        limit: zoneFilter ? Math.min(100, limit * 3) : limit,
        status: (typeof params.status === 'string' ? params.status : 'active') as ObservationStatus | 'all',
        quality: (typeof params.quality === 'string' ? params.quality : 'fast') as RetrievalQuality,
        asOf: typeof params.asOf === 'string' ? params.asOf : undefined,
        includeExpired: params.includeExpired === true,
        reader: { projectId },
      });

      const hydrated = (await Promise.all(searchResult.entries.map(async (entry) => ({
        entry, full: await readScopedObservation(entry.id, projectId),
      }))))
        .filter(({ full }) => full && (!zoneFilter || full.spatialContext?.zone?.trim().toLowerCase() === zoneFilter))
        .slice(0, limit);

      return {
        projectId,
        total: hydrated.length,
        entries: hydrated.map(({ entry, full }) => ({
          ...entry,
          ...(full?.spatialContext ? { spatialContext: full.spatialContext } : {}),
          ...(full?.executionOutcome ? { executionOutcome: full.executionOutcome } : {}),
        })),
      };
    }

    case 'get': {
      const projectId = resolveScopeProjectId(req);
      const id = Number(params.id);
      if (!Number.isSafeInteger(id) || id <= 0) throw new Error('get requires a positive integer `id`.');
      await ensureMemoryStoreReady(dataDir);
      const observation = await readScopedObservation(id, projectId);
      return { observation: observation ?? null };
    }

    case 'invalidate': {
      const ids = Array.isArray(params.ids)
        ? params.ids.map((n) => Number(n)).filter((n) => Number.isSafeInteger(n) && n > 0)
        : [];
      if (ids.length === 0) throw new Error('invalidate requires a non-empty array of numeric `ids`.');
      const scopeProjectId = resolveScopeProjectId(req);
      await ensureMemoryStoreReady(dataDir);
      const status = (typeof params.status === 'string' ? params.status : 'resolved') as ObservationStatus;
      const supersededBy = typeof params.supersededBy === 'number' && Number.isSafeInteger(params.supersededBy)
        ? params.supersededBy
        : undefined;
      const validUntil = typeof params.validUntil === 'string' ? params.validUntil : undefined;
      if (!['active', 'resolved', 'archived'].includes(status)) throw new Error('Invalid observation status.');
      if (supersededBy !== undefined && !await readScopedObservation(supersededBy, scopeProjectId)) {
        throw new Error('Replacement observation unavailable in this scope.');
      }
      const scopedIds: number[] = [];
      const outOfScopeIds: number[] = [];
      for (const id of ids) {
        const row = await readScopedObservation(id, scopeProjectId);
        if (row && canManageObservation(row, { projectId: scopeProjectId })) {
          scopedIds.push(id);
        } else {
          outOfScopeIds.push(id);
        }
      }
      if (scopedIds.length === 0) {
        return { resolved: [], notFound: outOfScopeIds };
      }
      const res = await resolveObservations(scopedIds, status, { supersededBy, validUntil });
      return {
        resolved: res.resolved,
        notFound: [...res.notFound, ...outOfScopeIds],
      };
    }

    case 'reflect': {
      const projectId = resolveScopeProjectId(req);
      await ensureMemoryStoreReady(dataDir);
      return runSleepReflection({
        dataDir,
        projectId,
        useLLM: false,
      });
    }

    default:
      throw new Error(`Unsupported Memory IPC operation: ${String((req as { op?: unknown }).op)}`);
  }
}

export async function startMemoryIpcServer(
  options: StartMemoryIpcServerOptions,
): Promise<MemoryIpcServerHandle> {
  const env = options.env ?? process.env;
  const endpoint = options.endpoint ?? resolveMemoryIpcEndpoint(env);
  const counters = { handled: 0, errors: 0, rejected: 0 };

  const noopHandle: MemoryIpcServerHandle = {
    endpoint,
    started: false,
    stats: () => ({ ...counters }),
    close: async () => {},
  };

  if (!options.endpoint && !isMemoryIpcEnabled(env)) {
    return noopHandle;
  }

  const isPipe = isWindowsNamedPipe(endpoint);
  if (!isPipe) {
    mkdirSync(path.dirname(endpoint), { recursive: true });
    if (existsSync(endpoint)) {
      if (await probeLiveSocket(endpoint)) {
        return noopHandle;
      }
      try { unlinkSync(endpoint); } catch { /* ignore */ }
    }
  }

  const runSerialized = options.runSerialized ?? (<T>(fn: () => Promise<T>) => fn());
  const activeSockets = new Set<net.Socket>();

  const server = net.createServer((socket) => {
    activeSockets.add(socket);
    socket.once('close', () => activeSockets.delete(socket));

    let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let rejectedOversize = false;
    let chain: Promise<void> = Promise.resolve();

    const writeResponse = (res: MemoryIpcResponse) => {
      if (socket.destroyed || !socket.writable) return;
      try {
        socket.write(`${JSON.stringify(res)}\n`, 'utf8');
      } catch {
        try { socket.destroy(); } catch { /* ignore */ }
      }
    };

    const rejectOversize = () => {
      if (rejectedOversize) return;
      rejectedOversize = true;
      pending = Buffer.alloc(0);
      counters.rejected++;
      chain = chain.then(() => {
        if (socket.destroyed || !socket.writable) return;
        try {
          socket.end(
            `${JSON.stringify({
              v: MEMORY_IPC_PROTOCOL_VERSION,
              ok: false,
              error: 'payload_too_large',
            })}\n`,
            'utf8',
          );
        } catch {
          try { socket.destroy(); } catch { /* ignore */ }
          return;
        }
        const destroyTimer = setTimeout(() => {
          if (!socket.destroyed) {
            try { socket.destroy(); } catch { /* ignore */ }
          }
        }, 250);
        destroyTimer.unref?.();
      });
    };

    const handleLine = async (rawLine: string) => {
      const line = rawLine.trim();
      if (!line) return;
      const startedAt = Date.now();
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        counters.rejected++;
        writeResponse({
          v: MEMORY_IPC_PROTOCOL_VERSION,
          ok: false,
          error: 'invalid_json',
        });
        return;
      }
      if (
        !isPlainObject(parsed) ||
        parsed.v !== MEMORY_IPC_PROTOCOL_VERSION ||
        typeof parsed.op !== 'string' ||
        (parsed.params !== undefined && !isPlainObject(parsed.params))
      ) {
        counters.rejected++;
        const rawId = isPlainObject(parsed) ? parsed.id : undefined;
        const safeId = typeof rawId === 'string' || typeof rawId === 'number' ? rawId : undefined;
        writeResponse({
          v: MEMORY_IPC_PROTOCOL_VERSION,
          ...(safeId !== undefined ? { id: safeId } : {}),
          ok: false,
          error: 'invalid_request',
        });
        return;
      }

      const req = parsed as unknown as MemoryIpcRequest;
      const safeId = typeof req.id === 'string' || typeof req.id === 'number' ? req.id : undefined;
      try {
        const data = await runSerialized(() =>
          dispatchMemoryIpcOperation(options.dataDir, req),
        );
        counters.handled++;
        writeResponse({
          v: MEMORY_IPC_PROTOCOL_VERSION,
          ...(safeId !== undefined ? { id: safeId } : {}),
          ok: true,
          data,
          latencyMs: Date.now() - startedAt,
        });
      } catch (err) {
        counters.errors++;
        writeResponse({
          v: MEMORY_IPC_PROTOCOL_VERSION,
          ...(safeId !== undefined ? { id: safeId } : {}),
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          latencyMs: Date.now() - startedAt,
        });
      }
    };

    socket.on('data', (chunk: Buffer | string) => {
      if (rejectedOversize) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      pending = pending.length === 0 ? buf : Buffer.concat([pending, buf]);

      let nl = pending.indexOf(0x0a);
      while (nl >= 0) {
        const lineBuf = pending.subarray(0, nl);
        pending = pending.subarray(nl + 1);
        if (lineBuf.length > MAX_MEMORY_IPC_BYTES) {
          rejectOversize();
          return;
        }
        const line = lineBuf.toString('utf8');
        chain = chain.then(() => handleLine(line));
        nl = pending.indexOf(0x0a);
      }

      if (pending.length > MAX_MEMORY_IPC_BYTES) {
        rejectOversize();
      }
    });

    socket.once('end', () => {
      if (rejectedOversize || pending.length === 0) return;
      const trailingBuf = pending;
      pending = Buffer.alloc(0);
      if (trailingBuf.length > MAX_MEMORY_IPC_BYTES) {
        rejectOversize();
        return;
      }
      const trailing = trailingBuf.toString('utf8');
      if (trailing.trim()) {
        chain = chain.then(() => handleLine(trailing));
      }
    });

    socket.once('error', () => {
      try { socket.destroy(); } catch { /* ignore */ }
    });
  });

  const bound = await new Promise<boolean>((resolve) => {
    const onError = () => {
      server.removeListener('listening', onListening);
      resolve(false);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve(true);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(endpoint);
  });

  if (!bound) {
    try { server.close(); } catch { /* ignore */ }
    return noopHandle;
  }

  if (!isPipe) {
    try { chmodSync(endpoint, 0o600); } catch { /* best-effort */ }
  }
  server.unref();

  let closed = false;
  return {
    endpoint,
    started: true,
    stats: () => ({ ...counters }),
    close: async () => {
      if (closed) return;
      closed = true;
      for (const s of activeSockets) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      activeSockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (!isPipe) {
        try { unlinkSync(endpoint); } catch { /* ignore */ }
      }
    },
  };
}
