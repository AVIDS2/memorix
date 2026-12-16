/**
 * Export/Import Tests
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/embedding/provider.js', () => ({
  getEmbeddingProvider: async () => null,
  isVectorSearchAvailable: async () => false,
  isEmbeddingExplicitlyDisabled: () => true,
  resetProvider: () => {},
}));

import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { exportAsJson, exportAsMarkdown, importFromJson, type MemorixExport } from '../../src/memory/export-import.js';
import {
  storeObservation,
  initObservations,
  getObservationCount,
  getAllObservations,
  prepareSearchIndex,
  ensureFreshObservations,
} from '../../src/memory/observations.js';
import { resetDb, searchObservations } from '../../src/store/orama-store.js';
import { startSession, endSession } from '../../src/memory/session.js';
import { getObservationStore, initObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { getSessionStore, initSessionStore, resetSessionStore } from '../../src/store/session-store.js';

let testDir: string;
const PROJECT_ID = 'test/export-import';

beforeEach(async () => {
  testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memorix-export-'));
  resetObservationStore();
  resetSessionStore();
  await resetDb();
  await initObservationStore(testDir);
  await initSessionStore(testDir);
  await initObservations(testDir);
});

describe('Export', () => {
  it('should export observations as JSON', async () => {
    await storeObservation({
      entityName: 'auth', type: 'decision', title: 'Use JWT',
      narrative: 'Decided JWT for auth', projectId: PROJECT_ID,
    });
    await storeObservation({
      entityName: 'deploy', type: 'gotcha', title: 'Port conflict',
      narrative: 'Port 3000 conflicts', projectId: PROJECT_ID,
    });

    const data = await exportAsJson(testDir, PROJECT_ID);

    expect(data.version).toBe('0.9.0');
    expect(data.projectId).toBe(PROJECT_ID);
    expect(data.observations).toHaveLength(2);
    expect(data.stats.observationCount).toBe(2);
    expect(data.stats.typeBreakdown['decision']).toBe(1);
    expect(data.stats.typeBreakdown['gotcha']).toBe(1);
  });

  it('should export sessions', async () => {
    await startSession(testDir, PROJECT_ID, { sessionId: 'export-s1' });
    await endSession(testDir, 'export-s1', '## Goal\nTest export');

    const data = await exportAsJson(testDir, PROJECT_ID);

    expect(data.sessions).toHaveLength(1);
    expect(data.sessions[0].id).toBe('export-s1');
    expect(data.stats.sessionCount).toBe(1);
  });

  it('should only export observations for the specified project', async () => {
    await storeObservation({
      entityName: 'auth', type: 'decision', title: 'Project A decision',
      narrative: 'For project A', projectId: 'project-a',
    });
    await storeObservation({
      entityName: 'auth', type: 'decision', title: 'Project B decision',
      narrative: 'For project B', projectId: 'project-b',
    });

    const dataA = await exportAsJson(testDir, 'project-a');
    const dataB = await exportAsJson(testDir, 'project-b');

    expect(dataA.observations).toHaveLength(1);
    expect(dataA.observations[0].title).toBe('Project A decision');
    expect(dataB.observations).toHaveLength(1);
    expect(dataB.observations[0].title).toBe('Project B decision');
  });

  it('filters private and team records through an explicit export reader', async () => {
    await storeObservation({
      entityName: 'auth', type: 'decision', title: 'Shared decision',
      narrative: 'Everyone in the project can use this.', projectId: PROJECT_ID,
    });
    await storeObservation({
      entityName: 'auth', type: 'discovery', title: 'Private triage',
      narrative: 'Only its owner can export this.', projectId: PROJECT_ID,
      visibility: 'personal', createdByAgentId: 'agent-owner',
    });
    await storeObservation({
      entityName: 'auth', type: 'discovery', title: 'Team triage',
      narrative: 'Only active team members can export this.', projectId: PROJECT_ID,
      visibility: 'team', createdByAgentId: 'agent-owner',
    });

    const unbound = await exportAsJson(testDir, PROJECT_ID, { projectId: PROJECT_ID });
    expect(unbound.observations.map((observation) => observation.title)).toEqual(['Shared decision']);

    const owner = await exportAsJson(testDir, PROJECT_ID, {
      projectId: PROJECT_ID,
      agentId: 'agent-owner',
      isTeamMember: true,
    });
    expect(owner.observations.map((observation) => observation.title)).toEqual([
      'Shared decision',
      'Private triage',
      'Team triage',
    ]);
  });

  it('should export as readable Markdown', async () => {
    await storeObservation({
      entityName: 'auth', type: 'decision', title: 'Use JWT',
      narrative: 'Decided JWT for auth',
      facts: ['Expiry: 15min', 'Refresh: 7d'],
      filesModified: ['auth.ts'],
      projectId: PROJECT_ID,
    });

    const md = await exportAsMarkdown(testDir, PROJECT_ID);

    expect(md).toContain('# Memorix Export');
    expect(md).toContain('Use JWT');
    expect(md).toContain('Expiry: 15min');
    expect(md).toContain('auth.ts');
    expect(md).toContain('decision');
  });
});

describe('Import', () => {
  it('should import observations from JSON export', async () => {
    // Store and export from source
    await storeObservation({
      entityName: 'auth', type: 'decision', title: 'Use JWT',
      narrative: 'Decided JWT', projectId: PROJECT_ID,
    });
    const exported = await exportAsJson(testDir, PROJECT_ID);

    // Create a fresh target
    const targetDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memorix-import-'));
    await initObservations(targetDir);

    const result = await importFromJson(targetDir, exported);

    expect(result.observationsImported).toBe(1);
    expect(result.skipped).toBe(0);
  });

  it('should skip duplicate topicKeys on import', async () => {
    await storeObservation({
      entityName: 'auth', type: 'decision', title: 'Use JWT',
      narrative: 'Decided JWT', topicKey: 'decision/jwt',
      projectId: PROJECT_ID,
    });
    const exported = await exportAsJson(testDir, PROJECT_ID);

    // Import into same dir (which already has the topicKey)
    const result = await importFromJson(testDir, exported);

    expect(result.observationsImported).toBe(0);
    expect(result.skipped).toBe(1);
  });

  it('should import sessions', async () => {
    await startSession(testDir, PROJECT_ID, { sessionId: 'import-s1' });
    await endSession(testDir, 'import-s1', '## Goal\nSession 1');
    const exported = await exportAsJson(testDir, PROJECT_ID);

    const targetDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memorix-import-'));
    resetObservationStore();
    resetSessionStore();
    await initObservationStore(targetDir);
    await initSessionStore(targetDir);
    await initObservations(targetDir);

    const result = await importFromJson(targetDir, exported);

    expect(result.sessionsImported).toBe(1);
  });

  it('should not duplicate sessions on re-import', async () => {
    await startSession(testDir, PROJECT_ID, { sessionId: 'dedup-s1' });
    const exported = await exportAsJson(testDir, PROJECT_ID);

    // Import into same dir
    const result = await importFromJson(testDir, exported);

    expect(result.sessionsImported).toBe(0); // already exists
  });

  it('deduplicates duplicate topicKeys within the same import batch', async () => {
    await storeObservation({
      entityName: 'cache',
      type: 'decision',
      title: 'Cache TTL 5m',
      narrative: 'Initial cache TTL decision',
      topicKey: 'decision/cache-ttl',
      projectId: PROJECT_ID,
    });
    const exported = await exportAsJson(testDir, PROJECT_ID);
    const first = exported.observations[0];
    const batchPayload: MemorixExport = {
      ...exported,
      observations: [
        first,
        { ...first, id: first.id + 1, title: 'Cache TTL duplicate in same export' },
      ],
    };

    const targetDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memorix-import-batch-topic-'));
    resetObservationStore();
    resetSessionStore();
    await resetDb();
    await initObservationStore(targetDir);
    await initSessionStore(targetDir);
    await initObservations(targetDir);

    const result = await importFromJson(targetDir, batchPayload);

    expect(result.observationsImported).toBe(1);
    expect(result.skipped).toBe(1);
    const stored = await getObservationStore().loadAll();
    expect(stored).toHaveLength(1);
    expect(stored[0].title).toBe('Cache TTL 5m');
  });

  it('deduplicates duplicate session IDs within the same import batch', async () => {
    await startSession(testDir, PROJECT_ID, { sessionId: 'batch-dup-s1' });
    const exported = await exportAsJson(testDir, PROJECT_ID);
    const session = exported.sessions[0];
    const batchPayload: MemorixExport = {
      ...exported,
      observations: [],
      sessions: [session, { ...session }],
    };

    const targetDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memorix-import-batch-sess-'));
    resetObservationStore();
    resetSessionStore();
    await resetDb();
    await initObservationStore(targetDir);
    await initSessionStore(targetDir);
    await initObservations(targetDir);

    const result = await importFromJson(targetDir, batchPayload);

    expect(result.sessionsImported).toBe(1);
    const storedSessions = await getSessionStore().loadAll();
    expect(storedSessions).toHaveLength(1);
    expect(storedSessions[0].id).toBe('batch-dup-s1');
  });

  it('refreshes in-process observation cache and search index after import', async () => {
    await storeObservation({
      entityName: 'billing',
      type: 'problem-solution',
      title: 'Zirconium invoice rounding fix',
      narrative: 'Fixed penny rounding drift in invoice settlement.',
      projectId: PROJECT_ID,
    });
    const exported = await exportAsJson(testDir, PROJECT_ID);

    const targetDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memorix-import-cache-'));
    resetObservationStore();
    resetSessionStore();
    await resetDb();
    await initObservationStore(targetDir);
    await initSessionStore(targetDir);
    await initObservations(targetDir);
    await prepareSearchIndex();
    expect(getObservationCount()).toBe(0);

    const result = await importFromJson(targetDir, exported);
    expect(result.observationsImported).toBe(1);

    // Same process must see imported observations immediately even when
    // ensureFreshObservations() sees the same local storage_generation.
    await ensureFreshObservations();
    expect(getObservationCount()).toBe(1);
    expect(getAllObservations().map((o) => o.title)).toContain('Zirconium invoice rounding fix');

    const hits = await searchObservations({ query: 'Zirconium', projectId: PROJECT_ID });
    expect(hits.some((h) => h.title === 'Zirconium invoice rounding fix')).toBe(true);
  });

  it('rejects malformed import payloads with a descriptive error', async () => {
    await expect(importFromJson(testDir, null as unknown as MemorixExport)).rejects.toThrow(/Invalid export payload/i);
    await expect(importFromJson(testDir, {} as unknown as MemorixExport)).rejects.toThrow(/Invalid export payload/i);
    await expect(
      importFromJson(testDir, { observations: 'bad', sessions: [] } as unknown as MemorixExport),
    ).rejects.toThrow(/Invalid export payload/i);
    await expect(
      importFromJson(testDir, { observations: [], sessions: 'bad' } as unknown as MemorixExport),
    ).rejects.toThrow(/Invalid export payload/i);
  });

  it('avoids ID collisions when id_counter lags behind existing observations', async () => {
    const stored = await storeObservation({
      entityName: 'auth',
      type: 'decision',
      title: 'Existing observation',
      narrative: 'Already stored in target',
      projectId: PROJECT_ID,
    });
    const exported = await exportAsJson(testDir, PROJECT_ID);

    // Simulate a lagging id_counter equal to an already-existing observation ID.
    const store = getObservationStore();
    await store.saveIdCounter(stored.observation.id);

    const importPayload: MemorixExport = {
      ...exported,
      observations: [{ ...exported.observations[0], title: 'Imported observation', topicKey: undefined }],
      sessions: [],
    };
    const result = await importFromJson(testDir, importPayload);
    expect(result.observationsImported).toBe(1);

    const all = await store.loadAll();
    expect(all).toHaveLength(2);
    expect(new Set(all.map((o) => o.id)).size).toBe(2);
    expect(await store.loadIdCounter()).toBe(Math.max(...all.map((o) => o.id)) + 1);
  });
});
