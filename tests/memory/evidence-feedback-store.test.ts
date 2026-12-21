import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';
import { createObservationStore } from '../../src/store/obs-store.js';
import { EvidenceCardStore } from '../../src/store/evidence-store.js';
import { MemoryFeedbackStore } from '../../src/memory/feedback.js';
import type { Observation } from '../../src/types.js';

let tempDir = '';

afterEach(async () => {
  closeAllDatabases();
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
  tempDir = '';
});

function observation(): Observation {
  return {
    id: 7,
    entityName: 'http',
    type: 'decision',
    title: 'Keep project handle explicit',
    narrative: 'The handle is a durable project binding, not a chat session id.',
    facts: ['Survives service restart'],
    filesModified: ['src/cli/commands/serve-http.ts'],
    concepts: ['mcp', 'stateless'],
    tokens: 18,
    createdAt: '2026-08-23T00:00:00.000Z',
    projectId: 'org/project',
    status: 'active',
    source: 'manual',
    sourceDetail: 'explicit',
    relatedEntities: ['mcp-server'],
  };
}

describe('1.8 persisted evidence and feedback', () => {
  it('persists evidence cards, stale state, and events across a reopened database', async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'memorix-evidence-'));
    const first = new EvidenceCardStore();
    await first.init(tempDir);
    const store = await createObservationStore(tempDir);
    await store.insert(observation());
    const card = first.upsertObservation(observation());
    expect(card.sourceRef).toBe('observation:7');
    expect(card.capturedHash).toMatch(/^[a-f0-9]{64}$/);
    expect(first.list('org/project')).toHaveLength(1);
    expect(first.markStaleForPaths('org/project', ['src/cli/commands/serve-http.ts'])).toBe(1);
    first.recordEvent('org/project', card.id, 'source-changed', 'HTTP handler changed');

    closeAllDatabases();
    const reopened = new EvidenceCardStore();
    await reopened.init(tempDir);
    const restored = reopened.get('org/project', 'observation', '7');
    expect(restored?.freshness).toBe('stale');
    const [unchanged] = reopened.syncObservations([observation()]);
    expect(unchanged.freshness).toBe('stale');
    expect(unchanged.staleReason).toBe(restored?.staleReason);
    expect(reopened.upsertObservation({ ...observation(), narrative: 'Reviewed after the change.' }).freshness).toBe('current');
    expect(reopened.listEvents(card.id)).toHaveLength(1);
  });

  it('pages through private records and checks visibility again before returning a sync preview', async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'memorix-evidence-'));
    const store = await createObservationStore(tempDir);
    const cards = new EvidenceCardStore();
    await cards.init(tempDir);
    const obs = observation();
    for (let id = 1; id <= 130; id++) {
      await store.insert({ ...obs, id, visibility: id === 129 ? 'team' : 'project' });
    }
    const load = store.loadByProject.bind(store);
    const cursors: number[] = [];
    store.loadByProject = async (projectId, options) => {
      expect(options?.limit).toBe(128);
      cursors.push(options!.afterId!);
      if (options?.afterId === 128) await store.insert({ ...obs, id: 1, visibility: 'personal' });
      return load(projectId, options);
    };
    const result = await cards.syncProject(store, obs.projectId, 2);
    expect(cursors).toEqual([0, 128]);
    expect(result.cards.map(c => c.candidateId)).toEqual(['2']);
    expect(cards.get(obs.projectId, 'observation', '1')).toBeUndefined();
    expect(cards.get(obs.projectId, 'observation', '129')).toBeUndefined();
    expect(cards.get(obs.projectId, 'observation', '130')).toBeDefined();
    expect(cards.markStaleForPaths(obs.projectId, obs.filesModified)).toBe(128);
    expect(cards.markStaleForPaths(obs.projectId, obs.filesModified)).toBe(0);
  });

  it('replays legacy feedback on upgrade without duplicating history or trusting stale weights', async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'memorix-upgrade-'));
    const db = getDatabase(tempDir);
    db.exec(`
      DELETE FROM schema_migrations WHERE id IN ('1.20-feedback-experience', '1.21-transfer-support');
      DROP INDEX idx_transfer_support;
      ALTER TABLE memory_feedback_states DROP COLUMN last_check_id;
      ALTER TABLE memory_feedback_states DROP COLUMN recall_hold;
      ALTER TABLE memory_feedback_states DROP COLUMN verified_hash;
      INSERT INTO memory_feedback_states VALUES ('p', 'observation', '7', 1.5, 'active', '2026-08-01');
      INSERT INTO memory_feedback_events (id, project_id, candidate_kind, candidate_id, signal, source_ref, observed_at)
      VALUES ('a','p','observation','7','verification-success','run:one','2026-08-01'),
             ('b','p','observation','7','verification-failure','run:two','2026-08-02'),
             ('c','p','observation','7','verification-success','run:one','2026-08-03');
    `);
    closeAllDatabases();
    const store = new MemoryFeedbackStore();
    await store.init(tempDir);
    expect(getDatabase(tempDir).prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_transfer_support'").get()).toBeDefined();
    expect(store.observationWeights('p', ['7']).get('7')?.weight).toBe(0.75);
    expect(store.recallHold('p', '7')).toBe('verification-failure');
    expect(store.audit('p', 'observation', '7')).toHaveLength(3);
    const other = store.record({ projectId: 'other', candidateId: '7', candidateKind: 'observation',
      signal: 'verification-success', sourceRef: 'run:one' });
    expect(other.state.experience.checks).toBe(1);
    expect(store.recallHold('p', '7')).toBe('verification-failure');
  });

  it('requires a new check after failure even when the same run also reports a pass', async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'memorix-conflicted-run-'));
    const store = new MemoryFeedbackStore();
    await store.init(tempDir);
    const target = { projectId: 'p', candidateKind: 'observation' as const, candidateId: '7', sourceRef: 'run:one' };
    store.record({ ...target, signal: 'verification-failure' });
    store.record({ ...target, signal: 'verification-success' });
    expect(store.recallHold('p', '7')).toBe('verification-failure');
    store.record({ ...target, signal: 'verification-success', sourceRef: 'run:two' });
    expect(store.recallHold('p', '7')).toBeUndefined();
    for (let i = 0; i < 5; i++) store.record({ ...target, signal: 'weaken' });
    store.record({ ...target, signal: 'user-correction' });
    const result = store.record({ ...target, signal: 'verification-success', sourceRef: 'run:three' });
    expect(result.state.status).toBe('archived');
  });

  it('automatically suspends verified advice on content changes including atomic and bulk writes', async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'memorix-recheck-'));
    const store = new MemoryFeedbackStore();
    const obs = await createObservationStore(tempDir);
    await store.init(tempDir);
    await obs.insert(observation());
    const verify = (sourceRef: string) => store.record({ projectId: 'org/project', candidateKind: 'observation',
      candidateId: '7', signal: 'verification-success', sourceRef });
    const check = () => store.recallHold('org/project', '7');
    verify('run:1');
    const cards = new EvidenceCardStore();
    await cards.init(tempDir);
    expect(cards.upsertObservation(observation()).verification).toBe('verified');
    await obs.update({ ...observation(), updatedAt: new Date().toISOString() });
    expect(check()).toBeUndefined();
    await obs.atomic(async tx => { await tx.update({ ...observation(), facts: ['Revised advice'] }); });
    expect(check()).toBe('code-change');
    verify('run:1');
    expect(check()).toBe('code-change');
    expect(verify('run:2').state.weight).toBe(1.25);
    await obs.bulkReplace([observation()]);
    expect(check()).toBe('code-change');
    expect(cards.get('org/project', 'observation', '7')?.verification).toBe('conflicted');
  });

  it('counts distinct checks, holds contradictions and replays recovery and undo across adapters', async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'memorix-evolve-'));
    const store = new MemoryFeedbackStore();
    const cards = new EvidenceCardStore();
    await store.init(tempDir);
    await cards.init(tempDir);
    await (await createObservationStore(tempDir)).insert(observation());
    cards.upsertObservation(observation());
    const target = { projectId: 'org/project', candidateKind: 'observation' as const, candidateId: '7' };
    const send = (signal: Parameters<typeof store.record>[0]['signal'], sourceRef: string, targetEventId?: string) =>
      store.record({ ...target, signal, sourceRef, targetEventId, at: '2026-08-23T00:00:00.000Z' });
    const show = () => store.describe('org/project', 'observation', '7');
    const card = () => cards.get('org/project', 'observation', '7')?.verification;
    send('strengthen', 'vote');
    expect(card()).toBe('unverified');
    const first = send('verification-success', 'run:a');
    expect(send('verification-success', ' run:a ').state.weight).toBe(first.state.weight);
    send('verification-success', 'run:b');
    expect(show()).toMatchObject({ experience: { stage: 'reinforced', checks: 2 } });
    expect(card()).toBe('verified');
    send('verification-failure', 'run:c');
    send('used', 'read');
    send('strengthen', 'vote');
    send('verification-success', 'run:a');
    expect(show()).toMatchObject({ automaticRecallHold: 'verification-failure', weight: 0.75,
      experience: { stage: 'held', checks: 0 } });
    expect(card()).toBe('conflicted');
    send('user-correction', 'user:1');
    expect(show().status).toBe('archived');
    const recovery = send('verification-success', 'run:d');
    expect(show()).toMatchObject({ status: 'active', weight: 1.25, experience: { stage: 'verified', checks: 1 } });
    expect(store.recallHold('org/project', '7')).toBeUndefined();
    send('revoke', 'undo', recovery.event.id);
    expect(card()).toBe('conflicted');
    expect(store.recallHold('org/project', '7')).toBe('user-correction');
    expect(show().audit).toHaveLength(11);
  });

  it('strengthens, weakens, and revokes feedback without deleting audit history', async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'memorix-feedback-'));
    const store = new MemoryFeedbackStore();
    await store.init(tempDir);
    const observedAt = '2026-08-23T00:00:00.000Z';
    const positive = store.record({
      projectId: 'org/project', candidateKind: 'observation', candidateId: '7',
      signal: 'verification-success', sourceRef: 'test:verification', actor: 'agent-a', at: observedAt,
    });
    expect(positive.state.weight).toBeGreaterThan(1);
    expect(positive.state.audit.map((event) => event.id)).toEqual([positive.event.id]);
    const negative = store.record({
      projectId: 'org/project', candidateKind: 'observation', candidateId: '7',
      signal: 'user-correction', sourceRef: 'test:user', actor: 'human', note: 'The premise changed.', at: observedAt,
    });
    expect(negative.state.weight).toBeLessThan(positive.state.weight);
    expect(negative.state.audit.map((event) => event.id)).toEqual([positive.event.id, negative.event.id]);
    const revoked = store.record({
      projectId: 'org/project', candidateKind: 'observation', candidateId: '7',
      signal: 'revoke', sourceRef: 'test:undo', actor: 'human', targetEventId: negative.event.id, at: observedAt,
    });
    expect(revoked.state.weight).toBe(positive.state.weight);
    const auditIds = revoked.state.audit.map((event) => event.id);
    expect(auditIds).toEqual([positive.event.id, negative.event.id, revoked.event.id]);
    expect(new Set(auditIds).size).toBe(auditIds.length);
    expect(store.audit('org/project', 'observation', '7').map((event) => event.id)).toEqual([
      revoked.event.id, negative.event.id, positive.event.id,
    ]);

    closeAllDatabases();
    const reopened = new MemoryFeedbackStore();
    await reopened.init(tempDir);
    expect(reopened.getState('org/project', 'observation', '7').audit.map((event) => event.id)).toEqual(auditIds);
    expect(reopened.audit('org/project', 'observation', '7').map((event) => event.id)).toEqual([
      revoked.event.id, negative.event.id, positive.event.id,
    ]);
  });
});
