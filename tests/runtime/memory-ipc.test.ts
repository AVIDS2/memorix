import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';
import { resetObservationStore } from '../../src/store/obs-store.js';
import { resetDb } from '../../src/store/orama-store.js';
import { resetObservationRuntime, storeObservation } from '../../src/memory/observations.js';
import {
  MAX_MEMORY_IPC_BYTES,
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

  it('bounds the fallback socket path even when the temp directory is long in UTF-8', () => {
    const temp = vi.spyOn(os, 'tmpdir').mockReturnValue('/tmp/' + '界'.repeat(36));
    try {
      const data = '/tmp/' + 'a'.repeat(110);
      const endpoint = (dir: string) => resolveMemoryIpcEndpoint({ MEMORIX_DATA_DIR: dir }, 'darwin');
      const first = endpoint(data);
      expect(Buffer.byteLength(first, 'utf8')).toBeLessThanOrEqual(96);
      expect(first).toMatch(/^\/tmp\/memorix-memory-[a-f0-9]{16}\.sock$/);
      expect(endpoint(data)).toBe(first);
      expect(endpoint(data + 'b')).not.toBe(first);
    } finally {
      temp.mockRestore();
    }
  });

  it('keeps Node and Python fallback endpoints identical and bindable when both dataDir and TMPDIR are long', async () => {
    if (process.platform === 'win32') return;
    const pyCmd = detectPythonCommand();
    if (!pyCmd) return;

    const longBase = await mkdtemp(path.join(tmpdir(), 'mx-long-'));
    tempDirs.push(longBase);
    const longTmp = path.join(longBase, '界'.repeat(24));
    const longData = path.join(longBase, 'a'.repeat(100));
    await mkdir(longTmp, { recursive: true });
    await mkdir(longData, { recursive: true });

    const prevTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = longTmp;
    try {
      const env = {
        ...process.env,
        MEMORIX_DATA_DIR: longData,
        MEMORIX_MEMORY_IPC_ENDPOINT: '',
        TMPDIR: longTmp,
      };
      const nodeEndpoint = resolveMemoryIpcEndpoint(env);
      expect(Buffer.byteLength(nodeEndpoint, 'utf8')).toBeLessThanOrEqual(96);
      expect(nodeEndpoint).toMatch(/^\/tmp\/memorix-memory-[a-f0-9]{16}\.sock$/);

      server = await startMemoryIpcServer({ dataDir: longData, env });
      expect(server.started).toBe(true);
      expect(server.endpoint).toBe(nodeEndpoint);

      const clientDir = path.resolve(__dirname, '../../clients/python');
      const script = [
        'import json, sys',
        `sys.path.insert(0, ${JSON.stringify(clientDir)})`,
        'from memorix_ipc import MemorixIPCClient, resolve_memory_ipc_endpoint',
        'ep = resolve_memory_ipc_endpoint()',
        'ping = MemorixIPCClient().ping()',
        'print(json.dumps({"endpoint": ep, "service": ping["service"]}))',
      ].join('\n');

      const execFileAsync = promisify(execFile);
      const { stdout, stderr } = await execFileAsync(pyCmd, ['-c', script], {
        encoding: 'utf8',
        env,
        windowsHide: true,
        timeout: 10_000,
      });
      expect(stderr).toBe('');
      const out = JSON.parse(stdout.trim()) as { endpoint: string; service: string };
      expect(out.endpoint).toBe(nodeEndpoint);
      expect(out.service).toBe('memorix-memory-ipc');
    } finally {
      if (prevTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpdir;
    }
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

    const unscoped = await sendNdjson(endpoint, {
      v: MEMORY_IPC_PROTOCOL_VERSION, id: 'unscoped', op: 'invalidate', params: { ids: [oldId] },
    });
    expect(unscoped.ok).toBe(false);
    const inv = await sendNdjson(endpoint, {
      v: MEMORY_IPC_PROTOCOL_VERSION,
      id: 4,
      op: 'invalidate',
      deviceId: 'jetson-rover-01',
      environmentId: 'warehouse-a',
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
      's2 = c.store(entity_name="bolt-m4", title="Bolt tray moved to center fixture", narrative="Arm placed M4 bolt tray on center fixture.", valid_from="2026-12-12T10:10:00.000Z", spatial_context={"frameId":"base_link","zone":"center-fixture","visible":True,"location":"center","calibrationId":"cal-1"}, execution_outcome={"status":"success","rewardSignal":1.0})',
      'state = c.device_state(entity_name="bolt-m4", frame_id="base_link", calibration_id="cal-1", as_of="2026-12-12T10:11:00Z")',
      'assert state["observationId"] == s2["id"] and state["location"] == "center"',
      'assert c.device_state(entity_name="bolt-m4", frame_id="base_link", calibration_id="cal-2", as_of="2026-12-12T10:11:00Z") == {"status":"reobserve", "reason":"calibration-changed"}',
      'c.invalidate([s1["id"]], superseded_by=s2["id"], valid_until="2026-12-12T10:10:00.000Z")',
      'cur = c.search("bolt tray", zone="center-fixture")',
      'past = c.search("bolt tray", status="all", as_of="2026-12-12T10:05:00.000Z")',
      'print(json.dumps({"ping": p["service"], "cur": [e["id"] for e in cur["entries"]], "past": [e["id"] for e in past["entries"]], "s1": s1["id"], "s2": s2["id"]}))',
    ].join('\n');

    const execFileAsync = promisify(execFile);
    const { stdout, stderr } = await execFileAsync(pyCmd, ['-c', script], {
      encoding: 'utf8',
      windowsHide: true,
      // Windows CI can spend over 10s starting Python and doing the eight
      // sequential pipe calls. Keep the client deadlines and all assertions.
      timeout: process.platform === 'win32' ? 25_000 : 10_000,
    });
    expect(stderr).toBe('');
    const out = JSON.parse(stdout.trim()) as { ping: string; cur: number[]; past: number[]; s1: number; s2: number };
    expect(out.ping).toBe('memorix-memory-ipc');
    expect(out.cur).toEqual([out.s2]);
    expect(out.past).toEqual([out.s1]);
  });

  it('limits state to visible events in one explicit device environment', async () => {
    const endpoint = await makeEndpoint();
    server = await startMemoryIpcServer({ dataDir, endpoint });
    const scope = { v: MEMORY_IPC_PROTOCOL_VERSION, deviceId: 'arm-a', environmentId: 'bench' };
    const params = { entityName: 'tray', frameId: 'base', calibrationId: 'one' };
    const query = { ...scope, op: 'deviceState' as const, params };
    expect((await sendNdjson(endpoint, { ...query, environmentId: undefined })).ok).toBe(false);
    expect((await sendNdjson(endpoint, { ...query, projectId: 'other/project' })).ok).toBe(false);
    const event = {
      entityName: params.entityName, title: 'Tray', narrative: 'Camera record',
      spatialContext: { frameId: 'base', calibrationId: 'one', visible: true, location: 'center' },
    };
    const invalid = await sendNdjson(endpoint, { ...scope, op: 'store', params: event });
    expect(invalid.ok).toBe(false);
    expect(invalid.error).toContain('validFrom');
    const stored = await sendNdjson(endpoint, {
      ...scope, op: 'store', params: { ...event, validFrom: '2025-01-01T00:00:00Z' },
    });
    expect(stored.ok).toBe(true);
    const id = (stored.data as { id: number }).id;
    expect((await sendNdjson(endpoint, query)).data).toMatchObject({ observationId: id });
    expect((await sendNdjson(endpoint, { ...query, environmentId: 'other' })).data)
      .toEqual({ status: 'reobserve', reason: 'missing' });
    const privateNote = await storeObservation({
      projectId: 'device/arm-a/bench', entityName: 'tray', type: 'discovery',
      title: 'Shared name', narrative: 'Operator only', visibility: 'personal',
      createdByAgentId: 'operator', topicKey: 'operator-note',
    });
    const update = await sendNdjson(endpoint, {
      ...scope, op: 'store', params: { entityName: 'tray', title: 'Retry', narrative: 'Update', topicKey: 'operator-note' },
    });
    expect(update.ok).toBe(false);
    const db = getDatabase(dataDir);
    expect(db.prepare('SELECT narrative FROM observations WHERE id=?').get(privateNote.observation.id).narrative)
      .toBe('Operator only');
    db.prepare("UPDATE observations SET visibility='personal' WHERE id=?").run(id);
    expect((await sendNdjson(endpoint, query)).data).toEqual({ status: 'reobserve', reason: 'missing' });
  });

  it('preserves multi-byte UTF-8 payloads split across socket chunks', async () => {
    const endpoint = await makeEndpoint();
    server = await startMemoryIpcServer({ dataDir, endpoint });
    expect(server.started).toBe(true);

    const title = '机械臂将陶瓷杯放回厨房水槽 🤖';
    const narrative = '视觉定位确认陶瓷杯已稳妥放入厨房水槽区域。';
    const raw = Buffer.from(
      `${JSON.stringify({
        v: MEMORY_IPC_PROTOCOL_VERSION,
        id: 'utf8-split',
        op: 'store',
        deviceId: 'unitree-g1-01',
        environmentId: 'kitchen',
        params: {
          entityName: 'ceramic-mug',
          type: 'discovery',
          title,
          narrative,
        },
      })}\n`,
      'utf8',
    );
    const cjkStart = raw.indexOf(Buffer.from('机械臂', 'utf8'));
    expect(cjkStart).toBeGreaterThan(0);
    // Split directly inside the 3-byte UTF-8 sequence for '机'.
    const part1 = raw.subarray(0, cjkStart + 1);
    const part2 = raw.subarray(cjkStart + 1);

    const res = await new Promise<MemoryIpcResponse>((resolve, reject) => {
      const socket = net.createConnection(endpoint);
      const chunks: Buffer[] = [];
      socket.once('error', reject);
      socket.once('connect', () => {
        socket.write(part1, () => {
          setTimeout(() => socket.write(part2), 15);
        });
      });
      socket.on('data', (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const merged = Buffer.concat(chunks);
        const nl = merged.indexOf(0x0a);
        if (nl >= 0) {
          socket.destroy();
          resolve(JSON.parse(merged.subarray(0, nl).toString('utf8')) as MemoryIpcResponse);
        }
      });
    });

    expect(res.ok).toBe(true);
    expect(res.id).toBe('utf8-split');
    const stored = (res.data as { observation: { title: string; narrative: string } }).observation;
    expect(stored.title).toBe(title);
    expect(stored.narrative).toBe(narrative);
    expect(stored.title).not.toContain('\uFFFD');
  });

  it('enforces MAX_MEMORY_IPC_BYTES per message and flushes payload_too_large responses', async () => {
    const endpoint = await makeEndpoint();
    server = await startMemoryIpcServer({ dataDir, endpoint });
    expect(server.started).toBe(true);

    // Two valid pipelined requests whose combined size exceeds MAX_MEMORY_IPC_BYTES
    // but each individual line is under the limit must both succeed.
    const pad = 'a'.repeat(Math.floor(MAX_MEMORY_IPC_BYTES * 0.6));
    const req1 = `${JSON.stringify({
      v: MEMORY_IPC_PROTOCOL_VERSION,
      id: 10,
      op: 'ping',
      params: { pad },
    })}\n`;
    const req2 = `${JSON.stringify({
      v: MEMORY_IPC_PROTOCOL_VERSION,
      id: 11,
      op: 'ping',
      params: { pad },
    })}\n`;
    expect(Buffer.byteLength(req1, 'utf8')).toBeLessThan(MAX_MEMORY_IPC_BYTES);
    expect(Buffer.byteLength(req1 + req2, 'utf8')).toBeGreaterThan(MAX_MEMORY_IPC_BYTES);

    const pipelined = await new Promise<MemoryIpcResponse[]>((resolve, reject) => {
      const socket = net.createConnection(endpoint);
      const chunks: Buffer[] = [];
      const replies: MemoryIpcResponse[] = [];
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        if (err) reject(err);
        else resolve(replies);
      };
      socket.once('error', (err) => done(err));
      socket.once('connect', () => {
        socket.write(Buffer.from(req1 + req2, 'utf8'));
      });
      socket.on('data', (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        let merged = Buffer.concat(chunks);
        chunks.length = 0;
        let nl = merged.indexOf(0x0a);
        while (nl >= 0) {
          replies.push(JSON.parse(merged.subarray(0, nl).toString('utf8')) as MemoryIpcResponse);
          merged = merged.subarray(nl + 1);
          nl = merged.indexOf(0x0a);
        }
        if (merged.length > 0) chunks.push(merged);
        if (replies.length === 2) {
          done();
        }
      });
      socket.once('close', () => {
        if (replies.length < 2) {
          done(new Error(`expected 2 pipelined replies, got ${replies.length}: ${JSON.stringify(replies)}`));
        }
      });
    });

    expect(pipelined.map((r) => ({ id: r.id, ok: r.ok }))).toEqual([
      { id: 10, ok: true },
      { id: 11, ok: true },
    ]);

    // A single oversized line must still be rejected with a flushed payload_too_large response.
    const oversized = Buffer.alloc(MAX_MEMORY_IPC_BYTES + 128, 0x78);
    oversized[oversized.length - 1] = 0x0a;
    const rejected = await new Promise<MemoryIpcResponse>((resolve, reject) => {
      const socket = net.createConnection(endpoint);
      const chunks: Buffer[] = [];
      socket.once('error', (err) => {
        const merged = Buffer.concat(chunks);
        const nl = merged.indexOf(0x0a);
        if (nl >= 0) {
          resolve(JSON.parse(merged.subarray(0, nl).toString('utf8')) as MemoryIpcResponse);
        } else {
          reject(err);
        }
      });
      socket.once('connect', () => {
        socket.write(oversized);
      });
      socket.on('data', (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const merged = Buffer.concat(chunks);
        const nl = merged.indexOf(0x0a);
        if (nl >= 0) {
          socket.destroy();
          resolve(JSON.parse(merged.subarray(0, nl).toString('utf8')) as MemoryIpcResponse);
        }
      });
      socket.once('end', () => {
        const merged = Buffer.concat(chunks);
        const nl = merged.indexOf(0x0a);
        if (nl >= 0) {
          resolve(JSON.parse(merged.subarray(0, nl).toString('utf8')) as MemoryIpcResponse);
        } else {
          reject(new Error('socket closed without payload_too_large response'));
        }
      });
    });

    expect(rejected.ok).toBe(false);
    expect(rejected.error).toBe('payload_too_large');
  });

  it('validates non-object params and enforces explicit device scope on invalidate', async () => {
    const endpoint = await makeEndpoint();
    server = await startMemoryIpcServer({ dataDir, endpoint });
    expect(server.started).toBe(true);

    const badParams = await sendNdjson(endpoint, {
      v: MEMORY_IPC_PROTOCOL_VERSION,
      id: 20,
      op: 'store',
      deviceId: 'arm-a',
      params: ['not', 'an', 'object'] as unknown as Record<string, unknown>,
    });
    expect(badParams.ok).toBe(false);
    expect(badParams.error).toBe('invalid_request');
    expect(badParams.id).toBe(20);

    const armA = await sendNdjson(endpoint, {
      v: MEMORY_IPC_PROTOCOL_VERSION,
      id: 21,
      op: 'store',
      deviceId: 'arm-a',
      params: {
        entityName: 'gripper',
        title: 'Arm A note',
        narrative: 'Arm A calibrated.',
        spatialContext: ['invalid-array'] as unknown,
        executionOutcome: ['invalid-array'] as unknown,
      },
    });
    expect(armA.ok).toBe(true);
    const obsA = (armA.data as { id: number; observation: { spatialContext?: unknown; executionOutcome?: unknown } });
    expect(obsA.observation.spatialContext).toBeUndefined();
    expect(obsA.observation.executionOutcome).toBeUndefined();

    const armB = await sendNdjson(endpoint, {
      v: MEMORY_IPC_PROTOCOL_VERSION,
      id: 22,
      op: 'store',
      deviceId: 'arm-b',
      params: {
        entityName: 'gripper',
        title: 'Arm B note',
        narrative: 'Arm B calibrated.',
      },
    });
    expect(armB.ok).toBe(true);
    const idB = (armB.data as { id: number }).id;

    // Arm A attempting a scoped invalidate containing Arm B's ID must not resolve Arm B's observation.
    const scopedInv = await sendNdjson(endpoint, {
      v: MEMORY_IPC_PROTOCOL_VERSION,
      id: 23,
      op: 'invalidate',
      deviceId: 'arm-a',
      params: { ids: [obsA.id, idB] },
    });
    expect(scopedInv.ok).toBe(true);
    expect(scopedInv.data).toEqual({ resolved: [obsA.id], notFound: [idB] });

    const checkB = await sendNdjson(endpoint, {
      v: MEMORY_IPC_PROTOCOL_VERSION,
      id: 24,
      op: 'get',
      deviceId: 'arm-b',
      params: { id: idB },
    });
    expect(checkB.ok).toBe(true);
    expect((checkB.data as { observation: { status: string } }).observation.status).toBe('active');
  });

  it('raises MemorixIPCError in the Python client on empty EOF response', async () => {
    const pyCmd = detectPythonCommand();
    if (!pyCmd || process.platform === 'win32') return;

    const endpoint = await makeEndpoint();
    const closingServer = net.createServer((socket) => {
      socket.once('data', () => socket.end());
    });
    await new Promise<void>((resolve) => closingServer.listen(endpoint, resolve));

    try {
      const clientDir = path.resolve(__dirname, '../../clients/python');
      const script = [
        'import json, sys',
        `sys.path.insert(0, ${JSON.stringify(clientDir)})`,
        'from memorix_ipc import MemorixIPCClient, MemorixIPCError',
        `c = MemorixIPCClient(endpoint=${JSON.stringify(endpoint)}, device_id="arm-a")`,
        'try:',
        '    c.ping()',
        '    print("UNEXPECTED_SUCCESS")',
        'except MemorixIPCError as exc:',
        '    print(json.dumps({"errorType": type(exc).__name__, "message": str(exc)}))',
      ].join('\n');

      const execFileAsync = promisify(execFile);
      const { stdout, stderr } = await execFileAsync(pyCmd, ['-c', script], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10_000,
      });
      expect(stderr).toBe('');
      const out = JSON.parse(stdout.trim()) as { errorType: string; message: string };
      expect(out.errorType).toBe('MemorixIPCError');
      expect(out.message.toLowerCase()).toContain('empty');
    } finally {
      await new Promise<void>((resolve) => closingServer.close(() => resolve()));
    }
  });
});
