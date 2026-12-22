import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/embedding/provider.js', () => ({
  getEmbeddingProvider: async () => null,
  isVectorSearchAvailable: async () => false,
  isEmbeddingExplicitlyDisabled: () => true,
  resetProvider: () => {},
}));

import { getObservation, initObservations, storeObservation } from '../../src/memory/observations.js';
import { MaintenanceJobStore } from '../../src/runtime/maintenance-jobs.js';
import { createProjectMaintenanceHandler } from '../../src/runtime/project-maintenance.js';
import { handleHookEvent, resetCooldowns } from '../../src/hooks/handler.js';
import { getObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { resetDb } from '../../src/store/orama-store.js';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';

let sandbox = '';
let projectRoot = '';
let dataDir = '';

beforeEach(async () => {
  sandbox = await fs.mkdtemp(path.join(tmpdir(), 'memorix-observation-qualification-'));
  projectRoot = path.join(sandbox, 'repo');
  dataDir = path.join(sandbox, 'data');
  await fs.mkdir(path.join(projectRoot, 'src'), { recursive: true });
  await fs.writeFile(
    path.join(projectRoot, 'src', 'auth.ts'),
    'export function verifySession(token: string) { return token.length > 0; }\n',
    'utf8',
  );
  resetCooldowns();
  await resetDb();
  await initObservations(dataDir);
});

afterEach(async () => {
  resetObservationStore();
  closeAllDatabases();
  await resetDb();
  if (sandbox) await fs.rm(sandbox, { recursive: true, force: true });
});

async function scanAndQualify() {
  const queue = new MaintenanceJobStore(dataDir);
  const handler = createProjectMaintenanceHandler('org/repo', dataDir, projectRoot);
  await handler({
    id: 'refresh-code-memory',
    projectId: 'org/repo',
    kind: 'codegraph-refresh',
    dedupeKey: 'codegraph-refresh',
    payload: {},
    status: 'running',
    attempts: 1,
    maxAttempts: 8,
    runAfter: Date.now(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  const qualification = queue.list({ projectId: 'org/repo' })
    .find((job) => job.kind === 'observation-qualify');
  expect(qualification).toBeDefined();
  await handler(qualification!);
}

describe('automatic observation qualification', () => {
  it('does not promote a prompt, generated claim, failed edit or failed command on a matching symbol', async () => {
    const captures = [
      { event: 'user_prompt', userPrompt: 'Should we change verifySession in src/auth.ts because the cache might be stale?' },
      { event: 'user_prompt', userPrompt: '要不要修改 src/auth.ts 的 verifySession 试试，因为现在缓存可能失效？' },
      { event: 'post_response', aiResponse: 'I fixed verifySession in src/auth.ts because we need to invalidate the cache. All tests passed.' },
      { event: 'post_tool', toolName: 'Edit', filePath: 'src/auth.ts', raw: { isError: true },
        toolResult: 'Could not change verifySession because the original text did not match.' },
      { event: 'post_command', command: 'npx vitest run src/auth.test.ts',
        commandOutput: 'FAIL verifySession in src/auth.ts expected an authenticated session, received null.' },
    ] as const;
    const ids: number[] = [];
    for (const [index, capture] of captures.entries()) {
      const { observation } = await handleHookEvent({
        agent: 'memcode', sessionId: 'test-' + index, cwd: projectRoot,
        timestamp: new Date().toISOString(), raw: {}, ...capture,
      }, { deferMaintenance: true });
      if (!observation) throw new Error('Expected a private candidate for event ' + index);
      const stored = await storeObservation({ ...observation, projectId: 'org/repo', sourceDetail: 'hook' });
      ids.push(stored.observation.id);
    }
    await scanAndQualify();
    const rows = await getObservationStore().loadByProject('org/repo');
    expect(rows.map(row => row.id)).toEqual(ids);
    expect(rows.map(row => [row.visibility, row.admissionState])).toEqual(ids.map(() => ['personal', 'candidate']));
  });

  it('requires a current reference to the edited file, not a symbol mentioned in a different file', async () => {
    const { observation } = await storeObservation({
      entityName: 'old', type: 'what-changed', title: 'Changed retired.ts',
      narrative: 'Changed src/retired.ts to call verifySession in src/auth.ts.',
      filesModified: ['src/retired.ts'], projectId: 'org/repo', sourceDetail: 'hook',
      visibility: 'personal', createdByAgentId: 'hook:old', admissionState: 'candidate',
      admissionReason: 'file mutation awaits Code Memory qualification',
    });
    await scanAndQualify();
    expect(await getObservationStore().getById(observation.id)).toMatchObject({
      admissionState: 'candidate', visibility: 'personal',
    });
  });

  it('keeps failed orchestration private while admitting a gate-confirmed fix after a fresh scan', async () => {
    for (const passed of [false, true]) {
      await storeObservation({
        entityName: 'auth', type: 'problem-solution', title: 'Session check ' + passed,
        narrative: 'The test for verifySession in src/auth.ts ran.', projectId: 'org/repo',
        sourceDetail: 'hook', admissionState: 'candidate', visibility: 'personal', createdByAgentId: 'hook:gate',
        admissionReason: passed ? 'verified orchestration fix awaits current Code Memory qualification'
          : 'automatic orchestration failure awaits current Code Memory qualification',
      });
    }
    await scanAndQualify();
    const rows = await getObservationStore().loadByProject('org/repo');
    expect(rows.map(row => [row.visibility, row.admissionState])).toEqual([
      ['personal', 'candidate'], ['project', 'qualified'],
    ]);
  });


  it('holds an edit changed after binding and ignores a stale scan after a revision', async () => {
    const { observation } = await storeObservation({
      entityName: 'auth', type: 'what-changed', title: 'Edited auth.ts', narrative: 'Changed src/auth.ts.',
      filesModified: ['src/auth.ts'], projectId: 'org/repo', sourceDetail: 'hook', admissionState: 'candidate',
      admissionReason: 'file mutation awaits Code Memory qualification', visibility: 'personal', createdByAgentId: 'hook:edit',
    });
    const store = getObservationStore();
    const atomic = store.atomic.bind(store);
    vi.spyOn(store, 'atomic').mockImplementationOnce(async fn => {
      getDatabase(dataDir).prepare("UPDATE observations SET narrative = 'Changed after scan', updatedAt = '2099-01-01' WHERE id = ?")
        .run(observation.id);
      return atomic(fn);
    });
    await scanAndQualify();
    await scanAndQualify();
    expect(await store.getById(observation.id)).toMatchObject({
      narrative: 'Changed after scan', admissionState: 'candidate', visibility: 'personal',
    });
  });

  it('qualifies a completed edit as a change without treating words in code as a verified fix', async () => {
    const { observation } = await handleHookEvent({
      event: 'post_tool', agent: 'memcode', sessionId: 'native', cwd: projectRoot, timestamp: new Date().toISOString(),
      toolName: 'edit', filePath: path.join(projectRoot, 'src', 'auth.ts'), raw: { isError: false },
      toolInput: { content: 'throw new Error("failed verification because the key was missing");' },
      toolResult: 'Successfully replaced text.',
    }, { deferMaintenance: true });
    if (!observation) throw new Error('Expected a file edit');
    expect(observation).toMatchObject({ type: 'what-changed', visibility: 'personal' });
    const stored = await storeObservation({ ...observation, projectId: 'org/repo', sourceDetail: 'hook' });
    await scanAndQualify();
    expect(await getObservationStore().getById(stored.observation.id)).toMatchObject({
      admissionState: 'qualified', visibility: 'project', type: 'what-changed',
      admissionReason: expect.stringContaining('not been verified'),
    });
  });

  it('keeps a hook capture out of automatic delivery until a later Code Memory scan binds it', async () => {
    const { observation } = await storeObservation({
      entityName: 'auth',
      type: 'what-changed',
      title: 'Hook observed session verification edit',
      narrative: 'Changed src/auth.ts to update session verification.',
      filesModified: ['src/auth.ts'],
      projectId: 'org/repo',
      source: 'agent',
      sourceDetail: 'hook',
      valueCategory: 'contextual',
      admissionState: 'candidate',
      admissionReason: 'file mutation awaits Code Memory qualification',
    });

    expect(getObservation(observation.id, 'org/repo')?.admissionState).toBe('candidate');

    await scanAndQualify();

    expect(getObservation(observation.id, 'org/repo')).toMatchObject({
      admissionState: 'qualified',
    });
  });
});
