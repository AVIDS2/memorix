import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { initObservationStore, getObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { EvidenceCardStore } from '../../src/store/evidence-store.js';
import { CodeGraphStore } from '../../src/codegraph/store.js';
import { LongTermMemoryStore } from '../../src/memory/long-term-store.js';
import { archiveLongTermMemory } from '../../src/memory/long-term.js';
import { runSleepReflection } from '../../src/memory/sleep-reflection.js';
import { MaintenanceJobStore, MaintenanceJobWorker } from '../../src/runtime/maintenance-jobs.js';
import { createProjectMaintenanceHandler } from '../../src/runtime/project-maintenance.js';
import { enqueueSleepReflection } from '../../src/runtime/lifecycle.js';
import type { Observation } from '../../src/types.js';

function makeObs(overrides: Partial<Observation> & { id: number; projectId: string }): Observation {
  return {
    entityName: 'sqlite-locks',
    type: 'gotcha',
    title: `Observation ${overrides.id}`,
    narrative: `Detailed narrative for observation ${overrides.id}`,
    facts: [`Fact ${overrides.id}`],
    filesModified: ['src/store/sqlite-store.ts'],
    concepts: ['sqlite', 'concurrency'],
    tokens: 18,
    createdAt: '2026-12-01T10:00:00.000Z',
    status: 'active',
    ...overrides,
  };
}

describe('Sleep-Time Memory Reflection & Non-Destructive Consolidation', () => {
  let dataDir = '';
  const projectId = 'org/sleep-reflection-test';

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-sleep-reflection-'));
    await initObservationStore(dataDir);
  });

  afterEach(async () => {
    resetObservationStore();
    closeAllDatabases();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it('synthesizes procedural and semantic long-term candidates with full provenance while keeping raw observations immutable', async () => {
    const store = getObservationStore();
    const initial: Observation[] = [
      // Procedural cluster (2 gotcha/problem-solution records on sqlite-locks)
      makeObs({
        id: 1,
        projectId,
        type: 'gotcha',
        title: 'Windows SQLITE_BUSY during concurrent hook writes',
        facts: ['Use retrySqliteBusy on atomic writes', 'Keep WAL mode enabled'],
        filesModified: ['src/store/sqlite-store.ts'],
        concepts: ['sqlite', 'busy-retry'],
      }),
      makeObs({
        id: 2,
        projectId,
        type: 'problem-solution',
        title: 'Retry transient SQLITE_BUSY without retrying SQLITE_LOCKED',
        facts: ['Use retrySqliteBusy on atomic writes', 'Do not retry SQLITE_LOCKED'],
        filesModified: ['src/store/sqlite-store.ts'],
        concepts: ['sqlite', 'busy-retry'],
        createdAt: '2026-12-02T10:00:00.000Z',
      }),
      // Semantic cluster (3 decision/trade-off records on mcp-protocol)
      makeObs({
        id: 3,
        projectId,
        entityName: 'mcp-protocol',
        type: 'decision',
        title: 'Adopt native MCP v2 server registration',
        facts: ['Avoid v1 InMemoryTransport loopback'],
        filesModified: ['src/server/modern-mcp-bridge.ts'],
        concepts: ['mcp-v2', 'architecture'],
        createdAt: '2026-12-03T10:00:00.000Z',
      }),
      makeObs({
        id: 4,
        projectId,
        entityName: 'mcp-protocol',
        type: 'trade-off',
        title: 'Pre-compile zod/v4 schemas to Draft-07 JSON Schema for MCP v2',
        facts: ['Avoid cross-instance zod v3/v4 conflict'],
        filesModified: ['src/server/modern-mcp-bridge.ts'],
        concepts: ['mcp-v2', 'zod'],
        createdAt: '2026-12-04T10:00:00.000Z',
      }),
      makeObs({
        id: 5,
        projectId,
        entityName: 'mcp-protocol',
        type: 'reasoning',
        title: 'Keep legacy HTTP transport separate during MCP v2 rollout',
        facts: ['Preserve existing Codex rmcp clients'],
        filesModified: ['src/server/modern-mcp-bridge.ts'],
        concepts: ['mcp-v2', 'compatibility'],
        createdAt: '2026-12-05T10:00:00.000Z',
      }),
      // Excluded: personal, team, unqualified candidate, probe
      makeObs({
        id: 6,
        projectId,
        entityName: 'private-notes',
        type: 'gotcha',
        title: 'Personal note 1',
        visibility: 'personal',
        createdByAgentId: 'agent-1',
      }),
      makeObs({
        id: 7,
        projectId,
        entityName: 'private-notes',
        type: 'gotcha',
        title: 'Personal note 2',
        visibility: 'personal',
        createdByAgentId: 'agent-1',
      }),
      makeObs({
        id: 8,
        projectId,
        entityName: 'hook-noise',
        type: 'gotcha',
        title: 'Unqualified hook capture 1',
        admissionState: 'candidate',
      }),
      makeObs({
        id: 9,
        projectId,
        entityName: 'hook-noise',
        type: 'gotcha',
        title: 'Unqualified hook capture 2',
        admissionState: 'candidate',
      }),
      makeObs({
        id: 10,
        projectId,
        entityName: 'probes',
        type: 'probe',
        title: 'Heartbeat probe',
      }),
    ];
    for (const obs of initial) await store.insert(obs);

    const res = await runSleepReflection({
      dataDir,
      projectId,
      now: new Date('2026-12-10T00:00:00.000Z'),
      useLLM: false,
      codeStore: null,
    });

    expect(res.scanned).toBe(10);
    expect(res.clustersDetected).toBe(2);
    expect(res.candidatesCreated).toBe(2);
    expect(res.candidatesSkippedExisting).toBe(0);
    expect(res.synthesizedIds).toHaveLength(2);

    // Verify canonical observations are 100% untouched
    const afterObs = await store.loadByProject(projectId);
    expect(afterObs).toHaveLength(10);
    expect(afterObs.every((o) => o.status === 'active')).toBe(true);

    // Verify generated long-term candidates & provenance
    const ltStore = new LongTermMemoryStore();
    await ltStore.init(dataDir);
    const memories = ltStore.list({ originProjectId: projectId });
    expect(memories).toHaveLength(2);
    expect(memories.every((m) => m.state === 'candidate')).toBe(true);
    expect(memories.every((m) => m.scope === 'project')).toBe(true);

    const procedural = memories.find((m) => m.kind === 'procedural')!;
    const semantic = memories.find((m) => m.kind === 'semantic')!;
    expect(procedural).toBeDefined();
    expect(semantic).toBeDefined();
    expect(procedural.tags).toContain('sleep-reflection');
    expect(ltStore.listEvidence(procedural.id).map((e) => e.referenceId).sort()).toEqual([
      `obs:${projectId}:1`,
      `obs:${projectId}:2`,
    ]);
    expect(ltStore.listEvidence(semantic.id).map((e) => e.referenceId).sort()).toEqual([
      `obs:${projectId}:3`,
      `obs:${projectId}:4`,
      `obs:${projectId}:5`,
    ]);

    // Strict idempotency: running again creates 0 new candidates
    const second = await runSleepReflection({
      dataDir,
      projectId,
      now: new Date('2026-12-10T00:00:00.000Z'),
      useLLM: false,
      codeStore: null,
    });
    expect(second.candidatesCreated).toBe(0);
    expect(second.candidatesSkippedExisting).toBe(2);

    // Even after manually archiving a candidate, sleep-reflection does NOT recreate it
    await archiveLongTermMemory({ dataDir, id: procedural.id, reason: 'operator archived' });
    const third = await runSleepReflection({
      dataDir,
      projectId,
      now: new Date('2026-12-10T00:00:00.000Z'),
      useLLM: false,
      codeStore: null,
    });
    expect(third.candidatesCreated).toBe(0);
    expect(third.candidatesSkippedExisting).toBe(2);
  });

  it('idempotently marks superseded, broken-code-ref, and decayed observations as stale in EvidenceCardStore', async () => {
    const store = getObservationStore();
    await store.insert(makeObs({
      id: 1,
      projectId,
      entityName: 'cache',
      type: 'how-it-works',
      title: 'Cache TTL policy',
      facts: ['Default cache TTL is 60s'],
      createdAt: '2026-11-01T00:00:00.000Z',
    }));
    await store.insert(makeObs({
      id: 2,
      projectId,
      entityName: 'cache',
      type: 'how-it-works',
      title: 'Cache TTL policy',
      facts: ['Default cache TTL is 300s'],
      createdAt: '2026-12-01T00:00:00.000Z',
    }));
    await store.insert(makeObs({
      id: 3,
      projectId,
      entityName: 'old-discovery',
      type: 'discovery',
      title: 'Ancient temporary discovery',
      facts: ['Obsolete observation from 2024'],
      filesModified: [],
      concepts: ['legacy'],
      createdAt: '2024-01-01T00:00:00.000Z',
    }));
    await store.insert(makeObs({
      id: 4,
      projectId,
      entityName: 'deleted-module',
      type: 'gotcha',
      title: 'Legacy adapter pitfall',
      facts: ['Adapter file was deleted'],
      filesModified: ['src/removed.ts'],
      concepts: ['adapter'],
      createdAt: '2026-12-05T00:00:00.000Z',
    }));

    // Create a CodeGraph snapshot + stale ref for observation #4
    const codeStore = new CodeGraphStore();
    await codeStore.init(dataDir);
    codeStore.recordCodeStateSnapshot({
      projectId,
      provider: 'lite',
      baseRevision: 'abc123',
      worktreeState: 'clean',
      worktreeFingerprint: 'fp-1',
      changedPathCount: 0,
      completeness: { mode: 'complete', indexedFiles: 0, skippedFiles: 0 },
      indexedAt: '2026-12-09T00:00:00.000Z',
      files: [],
    });
    codeStore.replaceObservationRefs(projectId, 4, [{
      id: 'ref-4',
      projectId,
      observationId: 4,
      path: 'src/removed.ts',
      refKind: 'file',
      status: 'missing',
      confidence: 1,
      createdAt: '2026-12-05T00:00:00.000Z',
      verifiedAt: '2026-12-09T00:00:00.000Z',
    }]);

    const first = await runSleepReflection({
      dataDir,
      projectId,
      codeStore,
      now: new Date('2026-12-10T00:00:00.000Z'),
      useLLM: false,
    });
    expect(first.supersededDetected).toBe(1);
    expect(first.staleDetected).toBe(2);
    expect(first.evidenceCardsMarked).toBe(3);

    const evidenceStore = new EvidenceCardStore();
    await evidenceStore.init(dataDir);
    expect(evidenceStore.get(projectId, 'observation', '1')).toMatchObject({
      freshness: 'stale',
      staleReason: 'sleep-reflection: superseded by observation #2',
    });
    expect(evidenceStore.get(projectId, 'observation', '3')?.freshness).toBe('stale');
    expect(evidenceStore.get(projectId, 'observation', '4')).toMatchObject({
      freshness: 'stale',
      staleReason: 'sleep-reflection: linked code references are no longer current',
    });

    // Second run is strictly idempotent (0 new card updates or duplicate events)
    const second = await runSleepReflection({
      dataDir,
      projectId,
      codeStore,
      now: new Date('2026-12-10T00:00:00.000Z'),
      useLLM: false,
    });
    expect(second.evidenceCardsMarked).toBe(0);
    expect(evidenceStore.listEvents(evidenceStore.get(projectId, 'observation', '1')!.id)).toHaveLength(1);
  });

  it('supports LLM synthesis injection and falls back cleanly on LLM errors', async () => {
    const store = getObservationStore();
    await store.insert(makeObs({ id: 1, projectId, title: 'Concurrent SQLite writers hit a busy database', filesModified: ['src/db.ts'] }));
    await store.insert(makeObs({ id: 2, projectId, title: 'Use bounded backoff when retrying transient writes', filesModified: ['src/db.ts'] }));

    const fallbackRun = await runSleepReflection({
      dataDir,
      projectId,
      now: new Date('2026-12-10T00:00:00.000Z'),
      useLLM: true,
      codeStore: null,
      synthesizeWithLLM: async () => {
        throw new Error('simulated provider outage');
      },
    });
    expect(fallbackRun.llmCallsUsed).toBe(1);
    expect(fallbackRun.llmFallbacks).toBe(1);
    expect(fallbackRun.candidatesCreated).toBe(1);

    // Add a second distinct entity cluster and test successful LLM synthesis
    await store.insert(makeObs({ id: 3, projectId, entityName: 'hooks', title: 'Blocking child process stalls the editor', filesModified: ['src/hook.ts'] }));
    await store.insert(makeObs({ id: 4, projectId, entityName: 'hooks', title: 'Queue hooks asynchronously to release the main thread', filesModified: ['src/hook.ts'] }));

    const llmRun = await runSleepReflection({
      dataDir,
      projectId,
      now: new Date('2026-12-10T00:00:00.000Z'),
      useLLM: true,
      codeStore: null,
      synthesizeWithLLM: async () => ({
        title: 'Never use spawnSync in agent hook extensions',
        content: 'Always dispatch hooks asynchronously with bounded queues.',
        facts: ['spawnSync blocks the host event loop'],
        applicability: 'When authoring Memorix host plugins',
      }),
    });
    expect(llmRun.llmCallsUsed).toBe(1);
    expect(llmRun.llmFallbacks).toBe(0);
    expect(llmRun.candidatesCreated).toBe(1);

    const ltStore = new LongTermMemoryStore();
    await ltStore.init(dataDir);
    const created = ltStore.get(llmRun.synthesizedIds[0])!;
    expect(created.title).toBe('Never use spawnSync in agent hook extensions');
    expect(created.facts).toEqual(['spawnSync blocks the host event loop']);
  });

  it('paginates cleanly through MaintenanceJobWorker (reschedule -> complete)', async () => {
    const store = getObservationStore();
    for (let i = 1; i <= 5; i++) {
      await store.insert(makeObs({ id: i, projectId, title: `Recurring busy error ${i}` }));
    }

    const queue = new MaintenanceJobStore(dataDir);
    enqueueSleepReflection({
      dataDir,
      projectId,
      source: 'test',
      limit: 2,
      queue,
    });
    const handler = createProjectMaintenanceHandler(projectId, dataDir);
    const worker = new MaintenanceJobWorker(queue, handler, {
      projectId,
      kinds: ['sleep-reflection'],
      pollIntervalMs: 60_000,
    });

    // 5 observations with limit=2 requires 3 bounded pages: 2 + 2 + 1 -> completed
    expect((await worker.runOnce()).state).toBe('rescheduled');
    expect(queue.list({ projectId, kind: 'sleep-reflection' })[0].status).toBe('pending');
    expect((await worker.runOnce()).state).toBe('rescheduled');
    expect(queue.list({ projectId, kind: 'sleep-reflection' })[0].status).toBe('pending');
    expect((await worker.runOnce()).state).toBe('completed');
    expect(queue.list({ projectId, kind: 'sleep-reflection' })[0].status).toBe('completed');
  });
});
