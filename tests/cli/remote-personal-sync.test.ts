import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildReviewedPersonalSync, syncReviewedPersonal } from '../../src/cli/remote-personal-sync.js';
import { approveLongTermMemory, createManualLongTermMemory, getLongTermMemoryDetail, maybeAutoQualifyLongTermMemory, qualifyLongTermMemory } from '../../src/memory/long-term.js';
import { resolveLocalMemoryOwner } from '../../src/memory/owner.js';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';
import { runPersonalRequest } from '../../src/server/personal-memory.js';

let root: string;
let owner: string;
const projectId = 'test/repository';
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'mx-reviewed-sync-'));
  owner = (await resolveLocalMemoryOwner(root, { create: true }))!.id;
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); closeAllDatabases(); rmSync(root, { recursive: true, force: true }); });
const reader = () => ({ projectId, ownerId: owner });
const make = (text: string) => createManualLongTermMemory({ dataDir: root, projectId, scope: 'user', kind: 'semantic', portability: 'portable', title: 'Review rule', content: text, reader: reader() });
const build = (id: string, r = reader()) => buildReviewedPersonalSync({ dataDir: root, projectRoot: root, projectId, id, reader: r });

it('requires the local owner and explicit approval before forming a sync request', async () => {
  const entry = await make('Use blue ink.');
  await expect(build(entry.memory.id)).rejects.toThrow();
  await maybeAutoQualifyLongTermMemory({ dataDir: root, id: entry.memory.id, source: 'manual', reader: reader() });
  await expect(build(entry.memory.id)).rejects.toThrow();
  await approveLongTermMemory({ dataDir: root, id: entry.memory.id, reason: 'human reviewed', reader: reader() });
  const result = await build(entry.memory.id);
  expect(result).toMatchObject({ action: 'add', scope: 'user', title: 'Review rule', content: 'Use blue ink.' });
  await expect(build(entry.memory.id, { projectId, ownerId: 'wrong-owner' })).rejects.toThrow();
  await expect(build(crypto.randomUUID())).rejects.toThrow();
});

it('preserves a manual proposal for normal local review but never exports unresolved wording', async () => {
  const entry = await make('Maybe use blue ink.');
  expect(await maybeAutoQualifyLongTermMemory({ dataDir: root, id: entry.memory.id, source: 'manual', reader: reader() })).toBeNull();
  expect((await getLongTermMemoryDetail({ dataDir: root, id: entry.memory.id, reader: reader() })).memory.state).toBe('candidate');
  await expect(build(entry.memory.id)).rejects.toThrow();
  await qualifyLongTermMemory({ dataDir: root, id: entry.memory.id, reason: 'reviewed locally', reader: reader() });
  await approveLongTermMemory({ dataDir: root, id: entry.memory.id, reason: 'approved locally', reader: reader() });
  expect((await getLongTermMemoryDetail({ dataDir: root, id: entry.memory.id, reader: reader() })).memory.state).toBe('approved');
  await expect(build(entry.memory.id)).rejects.toThrow(/confirm/i);
});

it('permits a deliberate qualification event but rejects a forged state without the event', async () => {
  const candidate = await make('Use green ink.');
  await qualifyLongTermMemory({ dataDir: root, id: candidate.memory.id, reason: 'reviewed by operator', reader: reader() });
  await expect(build(candidate.memory.id)).resolves.toMatchObject({ content: 'Use green ink.' });
  const { getDatabase } = await import('../../src/store/sqlite-db.js');
  getDatabase(root).prepare("DELETE FROM long_term_memory_events WHERE memoryId=? AND kind='qualified'").run(candidate.memory.id);
  await expect(build(candidate.memory.id)).rejects.toThrow();
});

it('syncs the approved local record through the real remote handler and replays the same receipt', async () => {
  const repo = join(root, 'repo'); mkdirSync(repo);
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://example.test/test/repository.git']);
  const remoteDir = join(root, 'remote'); mkdirSync(remoteDir);
  getDatabase(remoteDir); closeAllDatabases();
  const remote = new DatabaseSync(join(remoteDir, 'memorix.db'));
  const cwd = process.cwd();
  const grant = { accountId: 'account', deviceId: 'device', projectId, ownerId: 'remote-owner', canWrite: true };
  const origin = 'https://example.test/test/repository';
  const fetcher = vi.fn(async (_url: string, options: RequestInit) => {
    const request = JSON.parse(String(options.body));
    const value = runPersonalRequest(remote, grant, request.params.arguments, { write: true, context: true });
    return Response.json({ jsonrpc: '2.0', id: request.id, result: { structuredContent: { ...value, origin } } });
  });
  try {
    const item = await make('Use violet ink.');
    await qualifyLongTermMemory({ dataDir: root, id: item.memory.id, reason: 'reviewed', reader: reader() });
    vi.stubEnv('MEMORIX_DATA_DIR', root); vi.stubGlobal('fetch', fetcher); process.chdir(repo);
    const target = { url: 'http://127.0.0.1:12345', token: 'a'.repeat(43), origin };
    const first = await syncReviewedPersonal(target, ['--id', item.memory.id]);
    const second = await syncReviewedPersonal(target, ['--id', item.memory.id]);
    expect(first).toMatchObject({ action: 'add', replayed: false, memory: { content: 'Use violet ink.' } });
    expect(second).toMatchObject({ action: 'add', replayed: true });
    if (first.action !== 'add' || second.action !== 'add') throw new Error('wrong action');
    expect(second.receipt).toEqual(first.receipt);
    expect(remote.prepare('SELECT COUNT(*) n FROM long_term_memories').get()?.n).toBe(1);
  } finally { process.chdir(cwd); remote.close(); }
});
