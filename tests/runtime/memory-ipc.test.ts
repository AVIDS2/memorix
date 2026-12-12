import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { resetObservationStore } from '../../src/store/obs-store.js';
import { resetDb } from '../../src/store/orama-store.js';
import { resetObservationRuntime } from '../../src/memory/observations.js';
import {
  MEMORY_IPC_PROTOCOL_VERSION,
  resolveMemoryIpcEndpoint,
  startMemoryIpcServer,
  type MemoryIpcResponse,
  type MemoryIpcServerHandle,
} from '../../src/runtime/memory-ipc.js';

function sendNdjson(endpoint: string, payload: Record<string, unknown>): Promise<MemoryIpcResponse> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint);
    let buffer = '';
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.write(`${JSON.stringify(payload)}\n`, 'utf8');
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const idx = buffer.indexOf('\n');
      if (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        socket.destroy();
        try {
          resolve(JSON.parse(line) as MemoryIpcResponse);
        } catch (err) {
          reject(err);
        }
      }
    });
  });
}

function detectPythonCommand(): string | null {
  for (const cmd of ['python3', 'python']) {
    const res = spawnSync(cmd, ['--version'], { encoding: 'utf8', windowsHide: true });
    if (res.status === 0) return cmd;
  }
  return null;
}

describe('Cross-Language Local Memory IPC (Node & Python/ROS2 Bridge)', () => {
  let dataDir = '';
  let prevEmbedding: string | undefined;
  let server: MemoryIpcServerHandle | null = null;
  const tempDirs: string[] = [];

  async function makeEndpoint(): Promise<string> {
    if (process.platform === 'win32') {
      return `\\\\.\\pipe\\memorix-memipc-test-${process.pid}-${randomUUID().slice(0, 8)}`;
    }
    const dir = await mkdtemp(path.join(tmpdir(), 'mx-mipc-'));
    tempDirs.push(dir);
    return path.join(dir, 'memory.sock');
  }

  beforeEach(async () => {
    prevEmbedding = process.env.MEMORIX_EMBEDDING;
    process.env.MEMORIX_EMBEDDING = 'off';
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-memipc-data-'));
  });

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
    await resetDb();
    resetObservationRuntime();
    resetObservationStore();
    closeAllDatabases();
    if (prevEmbedding === undefined) delete process.env.MEMORIX_EMBEDDING;
    else process.env.MEMORIX_EMBEDDING = prevEmbedding;
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('resolves deterministic cross-platform memory IPC endpoints', () => {
    const winPipe = resolveMemoryIpcEndpoint({ MEMORIX_DATA_DIR: 'C:\\Edge\\memorix' }, 'win32');
    expect(winPipe).toMatch(/^\\\\\.\\pipe\\memorix-memory-[a-f0-9]{16}$/);
    const posix = resolveMemoryIpcEndpoint({ MEMORIX_DATA_DIR: '/var/lib/memorix' }, 'linux');
    expect(posix).toBe(path.join(path.resolve('/var/lib/memorix'), 'memorix-memory.sock'));
  });

  it('serves ping, store, zone-filtered search, Bi-Temporal invalidate, get, and reflect over IPC', async () => {
    const endpoint = await makeEndpoint();
    server = await startMemoryIpcServer({ dataDir, endpoint });
    expect(server.started).toBe(true);

    const ping = await sendNdjson(endpoint, { v: MEMORY_IPC_PROTOCOL_VERSION, id: 1, op: 'ping' });
    expect(ping.ok).toBe(true);

    const oldRes = await sendNdjson(endpoint, {
      v: MEMORY_IPC_PROTOCOL_VERSION,
      id: 2,
      op: 'store',
      deviceId: 'jetson-rover-01',
      environmentId: 'warehouse-a',
      params: {
        entityName: 'pallet-jack-3',
        type: 'discovery',
        title: 'Pallet jack parked at loading bay 1',
        narrative: 'LiDAR localized pallet jack 3 at loading bay 1.',
        validFrom: '2026-12-12T08:00:00.000Z',
        spatialContext: { frameId: 'map', zone: 'loading-bay-1', pose: { x: 2.0, y: 3.5, z: 0 } },
      },
    });
    expect(oldRes.ok).toBe(true);
    const oldId = (oldRes.data as { id: number }).id;

    const newRes = await sendNdjson(endpoint, {
      v: MEMORY_IPC_PROTOCOL_VERSION,
      id: 3,
      op: 'store',
      deviceId: 'jetson-rover-01',
      environmentId: 'warehouse-a',
      params: {
        entityName: 'pallet-jack-3',
        type: 'discovery',
        title: 'Pallet jack moved to charging zone',
        narrative: 'Operator moved pallet jack 3 into charging zone.',
        validFrom: '2026-12-12T09:00:00.000Z',
        spatialContext: { frameId: 'map', zone: 'charging-zone', pose: { x: 10.5, y: 1.0, z: 0 } },
        executionOutcome: { status: 'success', rewardSignal: 1.0 },
      },
    });
    const newId = (newRes.data as { id: number }).id;

    const inv = await sendNdjson(endpoint, {
      v: MEMORY_IPC_PROTOCOL_VERSION,
      id: 4,
      op: 'invalidate',
      params: { ids: [oldId], supersededBy: newId, validUntil: '2026-12-12T09:00:00.000Z' },
    });
    expect(inv.ok).toBe(true);

    const zoneSearch = await sendNdjson(endpoint, {
      v: MEMORY_IPC_PROTOCOL_VERSION,
      id: 5,
      op: 'search',
      deviceId: 'jetson-rover-01',
      environmentId: 'warehouse-a',
      params: { query: 'pallet jack', zone: 'charging-zone' },
    });
    expect(zoneSearch.ok).toBe(true);
    const entries = (zoneSearch.data as { entries: Array<{ id: number }> }).entries;
    expect(entries.map((e) => e.id)).toEqual([newId]);

    const pastSearch = await sendNdjson(endpoint, {
      v: MEMORY_IPC_PROTOCOL_VERSION,
      id: 6,
      op: 'search',
      deviceId: 'jetson-rover-01',
      environmentId: 'warehouse-a',
      params: { query: 'pallet jack', status: 'all', asOf: '2026-12-12T08:30:00.000Z' },
    });
    expect((pastSearch.data as { entries: Array<{ id: number }> }).entries.map((e) => e.id)).toEqual([oldId]);

    const reflectRes = await sendNdjson(endpoint, {
      v: MEMORY_IPC_PROTOCOL_VERSION,
      id: 7,
      op: 'reflect',
      deviceId: 'jetson-rover-01',
      environmentId: 'warehouse-a',
    });
    expect(reflectRes.ok).toBe(true);
    expect(server.stats().handled).toBe(7);
  });

  it('works end-to-end from the zero-dependency Python client when Python is available', async () => {
    const pyCmd = detectPythonCommand();
    if (!pyCmd) return;

    const endpoint = await makeEndpoint();
    server = await startMemoryIpcServer({ dataDir, endpoint });
    expect(server.started).toBe(true);

    const clientDir = path.resolve(__dirname, '../../clients/python');
    const script = [
      'import json, sys',
      `sys.path.insert(0, ${JSON.stringify(clientDir)})`,
      'from memorix_ipc import MemorixIPCClient',
      `c = MemorixIPCClient(endpoint=${JSON.stringify(endpoint)}, device_id="ros2-arm-01", environment_id="bench")`,
      'p = c.ping()',
      's1 = c.store(entity_name="bolt-m4", title="Bolt tray on left rail", narrative="Camera detected M4 bolt tray on left rail.", valid_from="2026-12-12T10:00:00.000Z", spatial_context={"frameId":"base_link","zone":"left-rail"})',
      's2 = c.store(entity_name="bolt-m4", title="Bolt tray moved to center fixture", narrative="Arm placed M4 bolt tray on center fixture.", valid_from="2026-12-12T10:10:00.000Z", spatial_context={"frameId":"base_link","zone":"center-fixture"}, execution_outcome={"status":"success","rewardSignal":1.0})',
      'c.invalidate([s1["id"]], superseded_by=s2["id"], valid_until="2026-12-12T10:10:00.000Z")',
      'cur = c.search("bolt tray", zone="center-fixture")',
      'past = c.search("bolt tray", status="all", as_of="2026-12-12T10:05:00.000Z")',
      'print(json.dumps({"ping": p["service"], "cur": [e["id"] for e in cur["entries"]], "past": [e["id"] for e in past["entries"]], "s1": s1["id"], "s2": s2["id"]}))',
    ].join('\n');

    const execFileAsync = promisify(execFile);
    const { stdout, stderr } = await execFileAsync(pyCmd, ['-c', script], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
    });
    expect(stderr).toBe('');
    const out = JSON.parse(stdout.trim()) as { ping: string; cur: number[]; past: number[]; s1: number; s2: number };
    expect(out.ping).toBe('memorix-memory-ipc');
    expect(out.cur).toEqual([out.s2]);
    expect(out.past).toEqual([out.s1]);
  });
});
