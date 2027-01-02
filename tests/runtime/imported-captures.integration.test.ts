import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../src/embedding/provider.js', () => ({
  getEmbeddingProvider: async () => null,
  isVectorSearchAvailable: async () => false,
  isEmbeddingExplicitlyDisabled: () => true,
  resetProvider: () => {},
}));

import { compactDetail, compactSearch } from '../../src/compact/engine.js';
import { handleHookEvent, resetCooldowns } from '../../src/hooks/handler.js';
import { initObservations, prepareSearchIndex, storeObservation } from '../../src/memory/observations.js';
import { getSessionContext } from '../../src/memory/session.js';
import { filterReadableObservations } from '../../src/memory/visibility.js';
import { createProjectMaintenanceHandler } from '../../src/runtime/project-maintenance.js';
import { getObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { resetDb } from '../../src/store/orama-store.js';
import { initSessionStore, resetSessionStore } from '../../src/store/session-store.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { FsRemote } from '../../src/sync/adapters/fs.js';
import { runSync } from '../../src/sync/engine.js';
import { syncNamespace } from '../../src/sync/namespace.js';
import { createSqliteSyncStore } from '../../src/sync/store-port.js';

const PROJECT = 'org/repo';
const saved = process.env.MEMORIX_SYNC_CAPTURES;
let sandbox = '';

async function open(device: string): Promise<string> {
  const dataDir = path.join(sandbox, device);
  resetObservationStore();
  resetSessionStore();
  await resetDb();
  await initObservations(dataDir);
  await initSessionStore(dataDir);
  await prepareSearchIndex();
  return dataDir;
}

async function sync(dataDir: string) {
  const port = createSqliteSyncStore(dataDir, getObservationStore(), PROJECT);
  const remote = new FsRemote({ root: path.join(sandbox, 'relay'), namespace: syncNamespace(PROJECT) });
  return runSync(port, remote, { deviceId: port.deviceId(), dryRun: false, push: true, pull: true });
}

async function qualify(dataDir: string) {
  const handler = createProjectMaintenanceHandler(PROJECT, dataDir, path.join(sandbox, 'repo'));
  for (const kind of ['codegraph-refresh', 'observation-qualify'] as const) {
    await handler({
      id: kind, projectId: PROJECT, kind, dedupeKey: kind, payload: {}, status: 'running', attempts: 1,
      maxAttempts: 8, runAfter: Date.now(), createdAt: Date.now(), updatedAt: Date.now(),
    });
  }
}

/** What each kind of reader gets to see of the captured edit. */
async function visibleTo(dataDir: string) {
  const [row] = await getObservationStore().loadByProject(PROJECT);
  const seen = async (agentId?: string) => {
    const reader = { projectId: PROJECT, ...(agentId ? { agentId } : {}) };
    return {
      search: (await compactSearch({ query: 'verifySession', projectId: PROJECT, reader })).entries.length,
      detail: (await compactDetail([{ id: row.id, projectId: PROJECT }], { reader })).documents.length,
      session: (await getSessionContext(dataDir, PROJECT, 3, reader)).includes('Changed auth.ts'),
      dashboard: filterReadableObservations([row], reader).length,
    };
  };
  return { unbound: await seen(), otherAgent: await seen('agent-1'), hookActor: await seen(row.createdByAgentId) };
}

beforeEach(async () => {
  sandbox = await fs.mkdtemp(path.join(tmpdir(), 'memorix-imported-captures-'));
  await fs.mkdir(path.join(sandbox, 'repo', 'src'), { recursive: true });
  await fs.writeFile(path.join(sandbox, 'repo', 'src', 'auth.ts'), 'export function verifySession() { return true; }\n');
  process.env.MEMORIX_SYNC_CAPTURES = 'all';
  resetCooldowns();
});

afterEach(async () => {
  if (saved === undefined) delete process.env.MEMORIX_SYNC_CAPTURES;
  else process.env.MEMORIX_SYNC_CAPTURES = saved;
  resetObservationStore();
  resetSessionStore();
  await resetDb();
  closeAllDatabases();
  await fs.rm(sandbox, { recursive: true, force: true });
});

it('keeps an imported capture private even after the origin automatically qualifies it', async () => {
  const origin = await open('origin');
  const { observation } = await handleHookEvent({
    event: 'post_edit', agent: 'claude', sessionId: 'session-1', cwd: path.join(sandbox, 'repo'),
    timestamp: new Date().toISOString(), raw: {}, filePath: 'src/auth.ts',
    edits: [{ oldString: 'return false', newString: 'return true // verifySession accepts the session' }],
  } as never, { deferMaintenance: true });
  await storeObservation({ ...observation!, projectId: PROJECT, sourceDetail: 'hook' });
  const onOrigin = await visibleTo(origin);
  expect((await sync(origin)).pushed).toBe(1);

  const peer = await open('peer');
  expect((await sync(peer)).applied).toBe(1);
  await open('peer');
  expect(await visibleTo(peer)).toEqual(onOrigin);
  expect(onOrigin.unbound).toEqual({ search: 0, detail: 0, session: false, dashboard: 0 });
  expect(onOrigin.otherAgent).toEqual(onOrigin.unbound);
  expect(onOrigin.hookActor).toMatchObject({ search: 1, detail: 1, dashboard: 1 });

  await qualify(peer);
  expect(await getObservationStore().loadByProject(PROJECT)).toMatchObject([{ visibility: 'personal', admissionState: 'candidate' }]);

  await open('origin');
  await qualify(origin);
  expect(await getObservationStore().loadByProject(PROJECT)).toMatchObject([{ visibility: 'project', admissionState: 'qualified' }]);
  expect((await sync(origin)).pushed).toBe(0);
  await open('peer');
  await sync(peer);
  expect(await getObservationStore().loadByProject(PROJECT)).toMatchObject([{ visibility: 'personal', admissionState: 'candidate' }]);
  expect(await visibleTo(peer)).toEqual(onOrigin);
});
