import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createDeviceMemoryAnchor,
  createMemoryClient,
  createWorkspaceMemoryAnchor,
  isDeviceMemoryAnchor,
} from '../../src/sdk.js';
import { runSleepReflection } from '../../src/memory/sleep-reflection.js';
import { projectMemoryToMarkdown } from '../../src/memory/markdown-projection.js';
import { listLongTermMemories } from '../../src/memory/long-term.js';
import { parseFrontmatter } from '../../src/utils/frontmatter.js';

describe('Embodied AI Memory Core (DeviceAnchor, SpatialContext, ExecutionOutcome)', () => {
  let dataDir = '';
  let outDir = '';
  let prevEmbedding: string | undefined;

  beforeEach(async () => {
    prevEmbedding = process.env.MEMORIX_EMBEDDING;
    process.env.MEMORIX_EMBEDDING = 'off';
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-embodied-data-'));
    outDir = await mkdtemp(path.join(tmpdir(), 'memorix-embodied-md-'));
  });

  afterEach(async () => {
    if (prevEmbedding === undefined) delete process.env.MEMORIX_EMBEDDING;
    else process.env.MEMORIX_EMBEDDING = prevEmbedding;
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    if (outDir) await rm(outDir, { recursive: true, force: true });
  });

  it('refuses replacements outside the device environment before changing the original', async () => {
    const device = { deviceId: 'arm', dataDir, silent: true };
    const a = await createMemoryClient({ ...device, environmentId: 'a' });
    const b = await createMemoryClient({ ...device, environmentId: 'b' });
    try {
      const tray = { entityName: 'tray', type: 'discovery' as const, title: 'Tray', narrative: 'Local tray' };
      const old = (await a.store(tray)).observation;
      const other = (await b.store(tray)).observation;
      await expect(a.resolve([old.id], 'resolved', { supersededBy: other.id })).rejects.toThrow(/scope/);
      expect((await a.get(old.id))?.status).toBe('active');
    } finally {
      await b.close();
      await a.close();
    }
  });

  it('selects by event time and abstains on stale or ambiguous evidence', async () => {
    const client = await createMemoryClient({ deviceId: 'cam', environmentId: 'cell', dataDir, silent: true });
    const query = { entityName: 'tray', frameId: 'map', calibrationId: 'v1' };
    const time = (ms: number) => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();
    const at = (ms: number) => client.deviceState({ ...query, asOf: time(ms) });
    const record = (ms: number, location: string) => ({
      entityName: 'tray', type: 'discovery' as const, title: 'Tray', narrative: 'Sample',
      validFrom: time(ms), spatialContext: { frameId: 'map', calibrationId: 'v1', visible: true, location },
    });
    try {
      await client.store({ ...record(10, 'center'), validUntil: time(15) });
      await client.store(record(5, 'left'));
      expect(await at(4)).toEqual({ status: 'reobserve', reason: 'missing' });
      expect(await at(5)).toMatchObject({ status: 'observed', location: 'left' });
      expect(await at(10)).toMatchObject({ status: 'observed', location: 'center' });
      expect(await at(15)).toMatchObject({ status: 'reobserve', reason: 'expired' });
      await client.store(record(20, 'conflict-1'));
      await client.store(record(20, 'conflict-2'));
      expect(await at(20)).toEqual({ status: 'reobserve', reason: 'conflict' });
      await client.store({ ...record(20, 'corrected'), executionOutcome: { status: 'human_corrected', correctedBy: 'op-1' } });
      expect(await at(20)).toMatchObject({ status: 'observed', location: 'corrected', correctedBy: 'op-1' });
      await expect(client.store({ ...record(30, 'x'), executionOutcome: { status: 'human_corrected' } }))
        .rejects.toThrow(/correctedBy/);
      const malformed = { ...record(30, 'x').spatialContext, pose: { x: Infinity, y: 1, z: 2 } };
      await expect(client.store({ ...record(30, 'x'), spatialContext: malformed })).rejects.toThrow(/pose/);
      await expect(client.store({ ...record(30, 'x'), topicKey: 'tray' })).rejects.toThrow(/topicKey/);
      await expect(client.store({ ...record(30, 'x'), validFrom: undefined })).rejects.toThrow(/validFrom/);
      await expect(client.deviceState({ ...query, asOf: '2026-02-30T10:00:00Z' })).rejects.toThrow(/asOf/);
      await expect(client.deviceState({ ...query, frameId: ' ' })).rejects.toThrow(/frameId/);
      expect(await client.deviceState({ ...query, frameId: 'odom', asOf: time(20) }))
        .toEqual({ status: 'reobserve', reason: 'frame-changed' });
    } finally {
      await client.close();
    }
  });

  it('creates normalized Git-free device & workspace anchors safely', () => {
    const dev = createDeviceMemoryAnchor({
      deviceId: 'Jetson-Bot 01/Alpha',
      environmentId: 'Lab Floor #2',
    });
    expect(dev.kind).toBe('device');
    expect(dev.id).toBe('device/jetson-bot-01-alpha/lab-floor-2');
    expect(isDeviceMemoryAnchor(dev)).toBe(true);

    const ws = createWorkspaceMemoryAnchor({
      workspaceId: 'edge-sandbox',
      rootPath: dataDir,
    });
    expect(ws.kind).toBe('workspace');
    expect(ws.id).toBe('workspace/edge-sandbox');
    expect(isDeviceMemoryAnchor(ws)).toBe(false);
  });

  it('persists SpatialContext & ExecutionOutcome without Git, tracks physical Bi-Temporal state, promotes failure trajectories in Sleep-Time, and projects to Markdown', async () => {
    // 1. Git-free edge/robot client initialized directly by deviceId + dataDir
    const client = await createMemoryClient({
      deviceId: 'unitree-g1-01',
      environmentId: 'home-apartment',
      dataDir,
      silent: true,
    });

    try {
      expect(client.anchor.kind).toBe('device');
      expect(client.projectId).toBe('device/unitree-g1-01/home-apartment');

      // 2. Physical world Bi-Temporal state transition: mug moved from coffee table -> kitchen sink
      const oldMug = await client.store({
        entityName: 'ceramic-mug',
        type: 'discovery',
        title: 'Ceramic mug spotted on living room coffee table',
        narrative: 'RGB-D detector localized the white ceramic mug on the living room coffee table.',
        concepts: ['ceramic-mug', 'living-room'],
        validFrom: '2026-12-12T10:00:00.000Z',
        spatialContext: {
          frameId: 'map',
          zone: 'living-room',
          location: 'coffee-table',
          pose: { x: 1.4, y: -0.8, z: 0.45, yaw: 0.2 },
          anchorEntity: 'coffee-table-01',
        },
      });

      const newMug = await client.store({
        entityName: 'ceramic-mug',
        type: 'discovery',
        title: 'Ceramic mug placed in kitchen sink',
        narrative: 'Manipulator moved the white ceramic mug into the kitchen sink.',
        concepts: ['ceramic-mug', 'kitchen'],
        validFrom: '2026-12-12T10:15:00.000Z',
        spatialContext: {
          frameId: 'map',
          zone: 'kitchen',
          location: 'sink-basin',
          pose: { x: 4.2, y: 1.1, z: 0.82, yaw: 1.57 },
          anchorEntity: 'kitchen-sink',
        },
        executionOutcome: {
          status: 'success',
          rewardSignal: 1.0,
          taskId: 'tidy-living-room-01',
        },
      });

      await client.resolve([oldMug.observation.id], 'resolved', {
        supersededBy: newMug.observation.id,
        validUntil: '2026-12-12T10:15:00.000Z',
      });

      // Current search returns only kitchen sink; asOf 10:05 returns coffee table
      const currentHits = await client.search({ query: 'ceramic mug', quality: 'fast' });
      expect(currentHits.map((h) => h.id)).toEqual([newMug.observation.id]);

      const pastHits = await client.search({
        query: 'ceramic mug',
        status: 'all',
        asOf: '2026-12-12T10:05:00.000Z',
        quality: 'fast',
      });
      expect(pastHits.map((h) => h.id)).toEqual([oldMug.observation.id]);

      // Verify full SpatialContext & ExecutionOutcome round-trip from SQLite
      const fetched = await client.get(newMug.observation.id);
      expect(fetched?.spatialContext).toEqual({
        frameId: 'map',
        zone: 'kitchen',
        location: 'sink-basin',
        pose: { x: 4.2, y: 1.1, z: 0.82, yaw: 1.57 },
        anchorEntity: 'kitchen-sink',
      });
      expect(fetched?.executionOutcome).toEqual({
        status: 'success',
        rewardSignal: 1.0,
        taskId: 'tidy-living-room-01',
      });

      // 3. Repeated grasp failure / human correction trajectories -> Sleep-Time promotes procedural skill
      await client.store({
        entityName: 'gripper-glassware',
        type: 'discovery',
        title: 'Glass cup slipped during wet kitchen grasp',
        narrative: 'Parallel jaw force 18N caused slippage on wet glass cup in kitchen sink zone.',
        facts: ['Use soft tactile mode and reduce lift acceleration on wet glass'],
        concepts: ['grasp', 'wet-glass', 'kitchen'],
        spatialContext: { frameId: 'map', zone: 'kitchen', location: 'sink-basin' },
        executionOutcome: {
          status: 'failure',
          rewardSignal: -1.0,
          taskId: 'grasp-glass-01',
          note: 'Slipped 2cm above sink',
        },
      });
      await client.store({
        entityName: 'gripper-glassware',
        type: 'discovery',
        title: 'Human teleop corrected wet glass grasp in kitchen',
        narrative: 'Operator reduced pinch speed and angled wrist 15 deg for wet glass cup in kitchen sink.',
        facts: ['Use soft tactile mode and reduce lift acceleration on wet glass'],
        concepts: ['grasp', 'wet-glass', 'kitchen'],
        spatialContext: { frameId: 'map', zone: 'kitchen', location: 'sink-basin' },
        executionOutcome: {
          status: 'human_corrected',
          rewardSignal: 0.8,
          taskId: 'grasp-glass-02',
          note: 'Succeeded after angle adjustment',
        },
      });

      const reflection = await runSleepReflection({
        dataDir,
        projectId: client.projectId,
        useLLM: false,
      });
      expect(reflection.candidatesCreated).toBeGreaterThanOrEqual(1);

      const ltmList = await listLongTermMemories({
        dataDir,
        reader: { projectId: client.projectId },
        includeInactive: false,
      });
      const procedural = ltmList.find((item) => item.memory.kind === 'procedural');
      expect(procedural).toBeDefined();
      expect(procedural?.memory.title.toLowerCase()).toContain('gripper-glassware');

      // 4. Transparent Markdown projection includes Embodiment Context & YAML frontmatter
      const allObs = await client.getAll();
      const proj = await projectMemoryToMarkdown({
        projectId: client.projectId,
        dataDir,
        outDir,
        observations: allObs,
        includeInactive: false,
      });
      const mugFile = proj.created.find((p) => p.startsWith(`observations/obs-${newMug.observation.id}-`))!;
      const mugMd = await readFile(path.join(outDir, ...mugFile.split('/')), 'utf8');
      const parsed = parseFrontmatter(mugMd);
      expect(parsed.data.spatial_zone).toBe('kitchen');
      expect(parsed.data.execution_outcome).toBe('success');
      expect(mugMd).toContain('## Embodiment Context');
      expect(mugMd).toContain('Pose: `(4.2, 1.1, 0.82, yaw=1.57)`');
    } finally {
      await client.close();
    }
  });
});
