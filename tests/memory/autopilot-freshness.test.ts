import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getSessionResumeBrief,
  IMPLICIT_SESSION_END_SUMMARY,
  isFreshSessionForResume,
  isMeaningfulSessionSummary,
} from '../../src/memory/session.js';
import { renderTaskWorksetPrompt } from '../../src/knowledge/workset.js';
import { initSessionStore, getSessionStore, resetSessionStore } from '../../src/store/session-store.js';
import { initObservations, resetObservationRuntime, storeObservation } from '../../src/memory/observations.js';
import { resetObservationStore } from '../../src/store/obs-store.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { resetDb } from '../../src/store/orama-store.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  resetSessionStore();
  resetObservationRuntime();
  resetObservationStore();
  closeAllDatabases();
  await resetDb();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('Autopilot brief temporal freshness & noise elimination', () => {
  it('filters out implicit session-end placeholders and stale sessions (>14 days)', () => {
    expect(isMeaningfulSessionSummary(IMPLICIT_SESSION_END_SUMMARY)).toBe(false);
    expect(isMeaningfulSessionSummary('   ')).toBe(false);
    expect(isMeaningfulSessionSummary('Shipped 1.11.1 hook latency fix')).toBe(true);

    const nowMs = Date.parse('2026-12-11T12:00:00.000Z');
    expect(isFreshSessionForResume({ startedAt: '2026-12-09T00:00:00.000Z', endedAt: '2026-12-10T00:00:00.000Z' }, nowMs)).toBe(true);
    expect(isFreshSessionForResume({ startedAt: '2026-06-21T00:00:00.000Z', endedAt: '2026-06-21T01:00:00.000Z' }, nowMs)).toBe(false);
  });

  it('drops zombie sessions older than 14 days from getSessionResumeBrief and prefers recent memories', async () => {
    const dataDir = createTempDir('memorix-autopilot-fresh-');
    const projectId = 'org/fresh-test';
    await initSessionStore(dataDir);
    await initObservations(dataDir);

    const sessionStore = getSessionStore();
    await sessionStore.insert({
      id: 'sess-zombie',
      projectId,
      agent: 'codex',
      startedAt: '2026-06-21T00:00:00.000Z',
      endedAt: '2026-06-21T01:00:00.000Z',
      status: 'completed',
      summary: 'Old 1.1.0 release preparation',
    });

    const oldObs = await storeObservation({
      type: 'gotcha',
      entityName: 'legacy',
      title: 'Ancient gotcha from June',
      narrative: 'Old historical note',
      facts: ['old fact'],
      filesModified: [],
      concepts: ['legacy'],
      projectId,
    });
    // Backdate old observation in SQLite to 180 days ago
    const { getObservationStore } = await import('../../src/store/obs-store.js');
    await getObservationStore().update({
      ...oldObs.observation,
      createdAt: '2026-06-15T00:00:00.000Z',
      updatedAt: '2026-06-15T00:00:00.000Z',
    });

    const recentObs = await storeObservation({
      type: 'what-changed',
      entityName: 'recent-fix',
      title: 'Today critical stabilization fix',
      narrative: 'Freshly landed fix today',
      facts: ['fresh fact'],
      filesModified: [],
      concepts: ['stabilization'],
      projectId,
    });

    const brief = await getSessionResumeBrief(projectId, 'Continue work', undefined, {
      now: new Date('2026-12-11T15:00:00.000Z'),
    });

    expect(brief.previousSession).toBeUndefined();
    expect(brief.memories[0]?.id).toBe(recentObs.observation.id);
  });

  it('prunes orphan section headings and trailing blank lines when token budget truncates body items', () => {
    const rendered = renderTaskWorksetPrompt({
      task: 'Continue the current task.',
      lens: 'general',
      startHere: [],
      reliableMemory: [],
      cautionMemory: [],
      hiddenCautionMemoryCount: 0,
      cautions: [{ kind: 'stale', message: 'A very long caution message that exceeds the remaining budget completely when space is tight.' }],
      currentFacts: ['A very long current project fact that exceeds the remaining token budget when space is exhausted.'],
      claims: [],
      pages: [],
      durableMemory: [],
      workflows: [],
      verification: [],
      provenance: { projectId: 'org/repo', dataDirHash: 'h', sources: [] },
      budget: { maxTokens: 28 },
    } as Parameters<typeof renderTaskWorksetPrompt>[0]);

    expect(rendered.prompt).not.toMatch(/\n\s*Cautions\s*$/);
    expect(rendered.prompt).not.toMatch(/\n\s*Current project facts\s*$/);
    expect(rendered.prompt).not.toMatch(/\n{3,}/);
    expect(rendered.prompt.endsWith('\n')).toBe(false);
  });
});
