import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeConsolidation, findConsolidationCandidates } from '../../src/memory/consolidation.js';
import { EvidenceCardStore } from '../../src/store/evidence-store.js';
import { reviewSource } from '../../src/memory/source-review.js';
import { MemoryFeedbackStore } from '../../src/memory/feedback.js';
import { createProjectMaintenanceHandler } from '../../src/runtime/project-maintenance.js';
import { initObservationStore, resetObservationStore, type ObservationStore } from '../../src/store/obs-store.js';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';
import type { Observation } from '../../src/types.js';

const enabled = vi.hoisted(() => vi.fn(() => false));
const decide = vi.hoisted(() => vi.fn(async () => ({ action: 'DELETE', targetId: 999 })));
vi.mock('../../src/llm/provider.js', () => ({ isLLMEnabled: enabled }));
vi.mock('../../src/llm/memory-manager.js', () => ({ deduplicateMemory: decide }));

const projectId = 'owner/repo';
const note = (id: number, extra: Partial<Observation> = {}): Observation => ({
  projectId, id, entityName: 'cache', type: 'decision', status: 'active',
  title: 'Default cache expiry', narrative: 'Use the agreed cache expiry interval.',
  facts: [], concepts: [], filesModified: [], tokens: 12, createdAt: new Date(1700000000000 + id).toISOString(),
  ...extra,
});

describe('consolidation boundaries', () => {
  let store: ObservationStore;
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'memorix-consolidation-'));
    store = await initObservationStore(dir);
    enabled.mockReturnValue(false);
    decide.mockClear();
  });
  afterEach(async () => {
    resetObservationStore();
    closeAllDatabases();
    await rm(dir, { recursive: true, force: true });
  });

  const run = (payload = {}) => createProjectMaintenanceHandler(projectId, dir)({
    id: 'cleanup', projectId, kind: 'consolidation', dedupeKey: 'startup-consolidation', payload,
    status: 'running', attempts: 1, maxAttempts: 3, runAfter: 0, createdAt: 0, updatedAt: 0,
  });

  it('retains distinct numbers, punctuation, case, facts and Chinese decisions', async () => {
    for (let id = 1; id <= 9; id++) await store.insert(note(id, { title: 'Retry limit ' + id }));
    for (const [index, fact] of ['T < 5', 'T > 5', 'A', 'a', '开', '关'].entries()) {
      await store.insert(note(10 + index, { facts: [fact] }));
    }
    const before = await store.loadByProject(projectId);
    await run();
    expect(await store.countByProject(projectId)).toBe(15);
    expect(await store.loadByProject(projectId)).toEqual(before);
  });

  it('never sends cleanup candidates to a model or applies arbitrary target IDs', async () => {
    enabled.mockReturnValue(true);
    await store.insert(note(999, { projectId: 'another/repo' }));
    for (let id = 1; id <= 12; id++) {
      await store.insert(note(id, { visibility: id % 2 ? 'personal' : 'team', title: 'Private ' + id }));
    }
    await run();
    expect((await store.getById(999))?.status).toBe('active');
    expect(decide).not.toHaveBeenCalled();
    expect(await store.countByProject(projectId, { status: 'active' })).toBe(12);
  });

  it('resolves only exact copies, keeps their IDs and queues projection once across retries', async () => {
    for (const id of [1, 2, 3]) await store.insert(note(id));
    const db = getDatabase(dir);
    const next = await run({ limit: 2 });
    expect(next).toMatchObject({ action: 'reschedule', payload: { cursor: 2, limit: 2 } });
    expect((await store.getById(1))?.status).toBe('resolved');
    expect((await store.getById(2))?.status).toBe('active');
    await run({ cursor: 2, limit: 2 });
    await run();
    await run();
    expect(await store.countByProject(projectId)).toBe(3);
    expect((await store.loadByProject(projectId, { status: 'active' })).map(o => o.id)).toEqual([3]);
    const jobs = db.prepare("SELECT payload_json FROM maintenance_jobs WHERE kind='observation-project' ORDER BY dedupe_key").all();
    expect(jobs.map((j: any) => JSON.parse(j.payload_json))).toEqual([{ observationId: 1 }, { observationId: 2 }]);
  });

  it('skips distinct sources, temporal records and reviewed observations', async () => {
    const feedback = new MemoryFeedbackStore();
    await feedback.init(dir);
    for (const [index, extra] of [
      { topicKey: 'ttl' }, { admissionState: 'candidate' }, { visibility: 'team' },
      { validUntil: '2099-01-01' }, { source: 'git', commitHash: 'abc' },
      { filesModified: ['other.ts'] }, { sessionId: 'older' }, { progress: { status: 'blocked' } },
      {}, {},
    ].entries()) await store.insert(note(index + 1, extra as Partial<Observation>));
    feedback.record({ projectId, candidateKind: 'observation', candidateId: '9', signal: 'user-correction', sourceRef: 'user' });
    await run();
    expect(await store.countByProject(projectId, { status: 'active' })).toBe(10);
    expect((await findConsolidationCandidates(dir, projectId)).flatMap(c => c.ids)).not.toContain(9);
  });

  it('keeps verified evidence and its duplicate in place', async () => {
    const cards = new EvidenceCardStore();
    await cards.init(dir);
    for (const id of [1, 2]) {
      await store.insert(note(id));
      const card = cards.upsertObservation(note(id));
      if (id === 1) cards.setVerification(projectId, card.id, 'verified');
    }
    await run();
    expect(await store.countByProject(projectId, { status: 'active' })).toBe(2);
    expect(await findConsolidationCandidates(dir, projectId)).toEqual([]);
  });

  it('preserves pinned files, code references, linked media and skill sources', async () => {
    const cards = new EvidenceCardStore();
    await cards.init(dir);
    await writeFile(join(dir, 'main.ts'), 'export const ttl = 60;');
    for (const id of [1, 2, 3, 4, 5]) await store.insert(note(id, { filesModified: ['main.ts'] }));
    const source = (await store.getById(1))!;
    cards.upsertObservation(source);
    const { snapshot } = await reviewSource(cards, source, dir, 'check');
    await reviewSource(cards, source, dir, 'pin', snapshot);
    const db = getDatabase(dir);
    db.prepare(`INSERT INTO observation_code_refs (id, projectId, observationId, status, createdAt)
      VALUES ('ref', ?, 2, 'current', datetime('now'))`).run(projectId);
    db.prepare(`INSERT INTO media_assets (id, project_id, sha256, kind, mime_type, byte_size, storage_rel_path,
      source_kind, created_at, updated_at) VALUES ('asset', ?, 'hash', 'image', 'image/png', 1, 'a.png', 'local', 1, 1)`).run(projectId);
    db.prepare(`INSERT INTO media_asset_links (id, asset_id, project_id, observation_id, role, created_at)
      VALUES ('link', 'asset', ?, 3, 'evidence', 1)`).run(projectId);
    db.prepare(`INSERT INTO mini_skills (sourceObservationIds, title, projectId, createdAt)
      VALUES ('[4]', 'cache', ?, datetime('now'))`).run(projectId);
    await run();
    expect(await store.countByProject(projectId, { status: 'active' })).toBe(5);
    expect(await findConsolidationCandidates(dir, projectId)).toEqual([]);
  });

  it('protects evidence used by knowledge claims and long-term memories', async () => {
    for (const id of [1, 2, 3]) await store.insert(note(id));
    const db = getDatabase(dir);
    db.prepare(`INSERT INTO knowledge_claims (id, projectId, subject, predicate, objectValue, scope,
      claimKey, conflictKey, status, confidence, observedAt, reviewState, origin, createdAt, updatedAt)
      VALUES ('claim', ?, 'cache', 'ttl', '60', 'project', 'k', 'c', 'active', 1, 'now', 'approved', 'manual', 'now', 'now')`)
      .run(projectId);
    db.prepare(`INSERT INTO knowledge_claim_evidence (id, claimId, evidenceKind, evidenceId, relation, evidenceKey, createdAt)
      VALUES ('e', 'claim', 'observation', 'observation:1', 'supports', 'k', 'now')`).run();
    db.prepare(`INSERT INTO long_term_memories (id, originProjectId, ownerId, scope, kind, state, title,
      content, origin, createdAt, updatedAt)
      VALUES ('memory', ?, 'user', 'project', 'decision', 'approved', 'cache', '60', 'manual', 'now', 'now')`).run(projectId);
    db.prepare(`INSERT INTO long_term_memory_evidence (id, memoryId, kind, referenceId, relation, createdAt)
      VALUES ('ref', 'memory', 'observation', ?, 'supports', 'now')`).run('obs:' + projectId + ':2');
    await run();
    expect(await store.countByProject(projectId, { status: 'active' })).toBe(3);
    expect(await findConsolidationCandidates(dir, projectId)).toEqual([]);
  });

  it('rolls back status changes if the index update cannot be queued', async () => {
    for (const id of [1, 2]) await store.insert(note(id));
    getDatabase(dir).exec(`CREATE TRIGGER fail_projection BEFORE INSERT ON maintenance_jobs
      WHEN NEW.kind = 'observation-project'
      BEGIN SELECT RAISE(ABORT, 'queue unavailable'); END`);
    await expect(run()).rejects.toThrow(/queue unavailable/);
    expect(await store.countByProject(projectId, { status: 'active' })).toBe(2);
  });

  it('rejects an entire planned merge when a member becomes private before the transaction', async () => {
    for (const id of [1, 2, 3]) await store.insert(note(id));
    const atomic = store.atomic.bind(store);
    vi.spyOn(store, 'atomic').mockImplementationOnce(async fn => {
      getDatabase(dir).prepare("UPDATE observations SET visibility='personal', facts=? WHERE id=1")
        .run('["PRIVATE_CHANGE"]');
      return atomic(fn);
    });
    await expect(executeConsolidation(dir, projectId)).rejects.toThrow(/changed/i);
    expect(await store.countByProject(projectId)).toBe(3);
    expect((await store.getById(1))?.visibility).toBe('personal');
    expect((await store.getById(3))?.facts).toEqual([]);
  });
});
