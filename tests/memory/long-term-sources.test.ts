import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { backfillMissingObservationCodeRefs } from '../../src/codegraph/binder.js';
import { refreshProjectLite } from '../../src/codegraph/lite-provider.js';
import { CodeGraphStore } from '../../src/codegraph/store.js';
import { MemoryFeedbackStore } from '../../src/memory/feedback.js';
import {
  approveLongTermMemory, archiveLongTermMemory, getLongTermMemoryDetail, listLongTermMemories,
  promoteObservationToLongTermMemory, qualifyLongTermMemory, selectLongTermMemoriesForTask,
} from '../../src/memory/long-term.js';
import { LongTermMemoryStore } from '../../src/memory/long-term-store.js';
import { runSleepReflection } from '../../src/memory/sleep-reflection.js';
import { reviewSource } from '../../src/memory/source-review.js';
import { EvidenceCardStore } from '../../src/store/evidence-store.js';
import { getObservationStore, initObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';
import type { Observation } from '../../src/types.js';

const projectId = 'local:fixture/repo';
const reader = { projectId };
let dataDir: string;
let ledger: LongTermMemoryStore;
let feedback: MemoryFeedbackStore;
const subject = (id: number, overrides: Partial<Observation> = {}): Observation => ({
  id, projectId, entityName: 'cache', type: id === 1 ? 'gotcha' : 'problem-solution',
  title: 'Cache receipt ' + id, narrative: 'MARIGOLD advice ' + id, facts: ['TTL in seconds'],
  filesModified: ['cache.ts'], concepts: ['duration'], tokens: 12, status: 'active',
  createdAt: new Date().toISOString(), ...overrides,
});
const correct = () => feedback.record({ projectId, candidateKind: 'observation',
  candidateId: '1', sourceRef: 'test', signal: 'user-correction' }).event.id;
const undo = (targetEventId: string) => feedback.record({ projectId, candidateKind: 'observation',
  candidateId: '1', sourceRef: 'test', signal: 'revoke', targetEventId });
const list = () => listLongTermMemories({ dataDir, reader, includeInactive: true });
const qualify = (id: string) => qualifyLongTermMemory({ dataDir, id, reason: 'checked' });
const promote = (observation: Observation) => promoteObservationToLongTermMemory({
  observation, dataDir, kind: 'procedural', scope: 'project', reader,
});
const reflect = (synthesizeWithLLM?: Parameters<typeof runSleepReflection>[0]['synthesizeWithLLM']) =>
  runSleepReflection({ dataDir, projectId, useLLM: Boolean(synthesizeWithLLM), codeStore: null, synthesizeWithLLM });

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-durable-source-'));
  await initObservationStore(dataDir);
  ledger = new LongTermMemoryStore();
  feedback = new MemoryFeedbackStore();
  await Promise.all([feedback.init(dataDir), ledger.init(dataDir)]);
});
afterEach(async () => {
  resetObservationStore();
  closeAllDatabases();
  await rm(dataDir, { recursive: true, force: true });
});

describe('durable observation evidence', () => {
  it('checks corrections before provider input and again when an embedding returns', async () => {
    const source = subject(1);
    await getObservationStore().insert(source);
    const { memory: { id } } = await promote(source);
    await qualify(id);
    const event = correct();
    const sent: string[] = [];
    const select = (task: string, onEmbed?: () => void) => selectLongTermMemoriesForTask({
      dataDir, projectId, task, embeddingProvider: {
        async embedBatch(texts) {
          sent.push(...texts);
          onEmbed?.();
          return texts.map(() => [1, 0]);
        },
      },
    });
    expect(await select('unrelated')).toEqual([]);
    expect(sent).toEqual([]);
    expect(await select('cache')).toEqual([]);
    expect(await list()).toEqual([]);
    await expect(getLongTermMemoryDetail({ dataDir, id, reader })).rejects.toThrow(/not found/);
    await expect(approveLongTermMemory({ dataDir, id, reason: 'test' })).rejects.toThrow(/evidence/i);
    undo(event);
    expect(await select('unrelated', correct)).toEqual([]);
    expect(sent.join(' ')).toContain('MARIGOLD');
    expect(ledger.get(id)?.accessCount).toBe(0);
    expect(ledger.listEvents(id).map(item => item.kind)).toEqual(['created', 'qualified']);
  });

  it('does not widen visibility on promotion and uses the current reader on personal and team records', async () => {
    for (const [visibility, scope, id] of [['personal', 'user', 1], ['team', 'team', 2]] as const) {
      const observation = subject(id, { visibility, createdByAgentId: 'alice' });
      await getObservationStore().insert(observation);
      const author = { projectId, agentId: 'alice', isTeamMember: true };
      const input = { dataDir, observation, kind: 'semantic' as const, reader: author };
      await expect(promoteObservationToLongTermMemory({ ...input, scope: 'project' })).rejects.toThrow(/source|evidence/i);
      const { memory } = await promoteObservationToLongTermMemory({ ...input, scope });
      const owner = { ...author, ownerId: memory.ownerId };
      await qualifyLongTermMemory({ dataDir, id: memory.id, reason: 'checked', reader: owner });
      const read = (agentId: string, isTeamMember: boolean) =>
        getLongTermMemoryDetail({ dataDir, reader: { ...owner, agentId, isTeamMember }, id: memory.id });
      expect((await read('alice', true)).memory.id).toBe(memory.id);
      await expect(read('bob', false)).rejects.toThrow(/not found/);
    }
  });

  it('reuses explicit promotions, preserves old receipts and checks pinned worktrees', async () => {
    const source = subject(1);
    await getObservationStore().insert(source);
    const { memory } = await promote(source);
    await qualify(memory.id);
    expect((await promote(source)).memory.id).toBe(memory.id);
    expect(ledger.listEvents(memory.id)).toHaveLength(2);
    const db = getDatabase(dataDir);
    db.prepare('UPDATE long_term_memory_evidence SET capturedHash=NULL').run();
    expect(await list()).toHaveLength(1);
    const cards = new EvidenceCardStore();
    await cards.init(dataDir);
    cards.upsertObservation(source);
    await writeFile(path.join(dataDir, 'cache.ts'), 'export const ttl = 1;');
    const check = () => reviewSource(cards, source, dataDir, 'check');
    await reviewSource(cards, source, dataDir, 'pin', (await check()).snapshot);
    const local = () => listLongTermMemories({ dataDir, reader, projectRoot: dataDir });
    expect(await list()).toEqual([]);
    expect(await local()).toHaveLength(1);
    await writeFile(path.join(dataDir, 'cache.ts'), 'export const ttl = 2;');
    await check();
    expect(await local()).toEqual([]);
    await reviewSource(cards, source, dataDir, 'unpin');
    db.prepare("UPDATE observations SET narrative='revised' WHERE id=1").run();
    expect(await local()).toEqual([]);
    expect(ledger.get(memory.id)?.state).toBe('qualified');
  });

  it('rejects changed, missing and foreign evidence even when the durable record is approved', async () => {
    const source = subject(1);
    await getObservationStore().insert(source);
    const { memory: { id } } = await promote(source);
    await qualify(id);
    await approveLongTermMemory({ dataDir, id, reason: 'verified' });
    expect(await list()).toHaveLength(1);
    const db = getDatabase(dataDir);
    const setReference = db.prepare('UPDATE long_term_memory_evidence SET referenceId=? WHERE memoryId=?');
    for (const invalid of ['obs:foreign:1', 'obs:' + projectId + ':01', 'obs:' + projectId + ':2']) {
      setReference.run(invalid, id);
      expect(await list()).toEqual([]);
    }
    setReference.run('obs:' + projectId + ':1', id);
    db.prepare("UPDATE observations SET filesModified='[]' WHERE id=1").run();
    expect(await list()).toEqual([]);
    await expect(promote(source)).rejects.toThrow(/evidence/);
    db.prepare('UPDATE observations SET filesModified=?, validUntil=? WHERE id=1')
      .run(JSON.stringify(source.filesModified), '2000-01-01');
    expect(await list()).toEqual([]);
    db.prepare('UPDATE observations SET validUntil=NULL WHERE id=1').run();
    expect((await list())[0].memory.state).toBe('approved');
    db.prepare("UPDATE observations SET status='archived' WHERE id=1").run();
    expect(await list()).toEqual([]);
    expect(ledger.get(id)?.accessCount).toBe(0);
  });

  it('does not send held sources to synthesis or commit a result withdrawn in flight', async () => {
    for (const id of [1, 2]) await getObservationStore().insert(subject(id));
    const event = correct();
    const synthesize = async () => {
      correct();
      return { title: 'Old summary', content: 'should be discarded', facts: [] };
    };
    expect((await reflect(synthesize)).llmCallsUsed).toBe(0);
    undo(event);
    const result = await reflect(synthesize);
    expect(result.llmCallsUsed).toBe(1);
    expect(result.candidatesCreated).toBe(0);
    expect(ledger.list()).toEqual([]);
  });

  it('respects the reviewed file baseline when a late graph binding disagrees after rollback', async () => {
    const root = path.join(dataDir, 'worktree');
    const file = path.join(root, 'cache.ts');
    await mkdir(root);
    const codeStore = new CodeGraphStore();
    const cards = new EvidenceCardStore();
    await Promise.all([codeStore.init(dataDir), cards.init(dataDir)]);
    const pinned = subject(1);
    const unreviewed = subject(2);
    const refresh = async (n: number) => {
      await writeFile(file, 'export const ttl = ' + n + ';');
      await refreshProjectLite(codeStore, { projectRoot: root, projectId });
    };
    for (const source of [pinned, unreviewed]) {
      await getObservationStore().insert(source);
      cards.upsertObservation(source);
    }
    await refresh(1);
    const preview = await reviewSource(cards, pinned, root, 'check');
    await reviewSource(cards, pinned, root, 'pin', preview.snapshot, { onRefresh: true });
    await refresh(22);
    await backfillMissingObservationCodeRefs(codeStore, [pinned, unreviewed]);
    await refresh(1);
    expect((await reviewSource(cards, pinned, root, 'check')).status).toBe('match');
    const report = await runSleepReflection({ dataDir, projectId, projectRoot: root, useLLM: false, codeStore });
    expect(report.staleFindings.map(item => item.observationId)).toEqual([2]);
    expect(cards.get(projectId, 'observation', '1')?.freshness).toBe('current');
    expect(cards.get(projectId, 'observation', '2')?.freshness).toBe('stale');
  });

  it('excludes stale peers beyond the write budget before synthesis', async () => {
    for (const id of [1, 2, 3]) {
      await getObservationStore().insert(subject(id, { title: 'Old policy', type: 'gotcha' }));
    }
    const run = () => runSleepReflection({ dataDir, projectId, maxStaleMarks: 1, useLLM: false, codeStore: null });
    expect(await run()).toMatchObject({ evidenceCardsMarked: 1, candidatesCreated: 0 });
    expect(await run()).toMatchObject({ evidenceCardsMarked: 1, candidatesCreated: 0 });
    expect(await run()).toMatchObject({ evidenceCardsMarked: 0, candidatesCreated: 0 });
  });

  it('does not use future advice as a reason to retire a current source', async () => {
    const store = getObservationStore();
    await store.insert(subject(1));
    await store.insert(subject(2, { type: 'gotcha', title: 'Cache receipt 1', validFrom: '2999-01-01' }));
    expect(await reflect()).toMatchObject({ evidenceCardsMarked: 0, candidatesCreated: 0 });
  });

  it('revalidates each legacy reflection member and permits fresh evidence without inheriting approval', async () => {
    const members = [subject(1), subject(2)];
    for (const source of members) await getObservationStore().insert(source);
    const [id] = (await reflect()).synthesizedIds;
    const db = getDatabase(dataDir);
    for (const source of members) {
      const hash = createHash('sha256').update([source.title, source.narrative, ...source.facts].join('\0')).digest('hex').slice(0, 16);
      db.prepare('UPDATE long_term_memory_evidence SET capturedHash=? WHERE referenceId=?')
        .run(hash, 'obs:' + projectId + ':' + source.id);
    }
    await qualify(id);
    expect(await list()).toHaveLength(1);
    expect((await reflect()).candidatesCreated).toBe(0);
    db.prepare("UPDATE observations SET visibility='personal' WHERE id=2").run();
    expect(await list()).toEqual([]);
    db.prepare("UPDATE observations SET visibility='project', narrative='new advice' WHERE id=2").run();
    expect(await list()).toEqual([]);
    expect((await reflect()).candidatesCreated).toBe(1);
    expect((await list()).map(item => item.memory.state)).toEqual(['candidate']);
    expect(ledger.get(id)?.state).toBe('qualified');
  });

  it('keeps one candidate across concurrent reflection and beyond the 1,000 record browse limit', async () => {
    for (const id of [1, 2]) await getObservationStore().insert(subject(id));
    const two = await Promise.all([reflect(), reflect()]);
    expect(two.flatMap(result => result.synthesizedIds)).toHaveLength(1);
    const [memory] = ledger.list();
    await archiveLongTermMemory({ dataDir, id: memory.id, reason: 'dismissed' });
    ledger.transaction(() => {
      for (let i = 0; i < 1001; i++) {
        ledger.insert({ ...memory, id: 'other-' + i, tags: [], updatedAt: '2999-01-01' });
      }
    });
    const db = getDatabase(dataDir);
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT m.id FROM long_term_memory_evidence e
      JOIN long_term_memories m ON m.id = e.memoryId
      WHERE e.kind = 'observation' AND e.referenceId = ? AND m.originProjectId = ?
    `).all('obs:' + projectId + ':1', projectId);
    expect(plan.some((step: { detail: string }) => step.detail.includes('idx_durable_observation_source'))).toBe(true);
    expect((await reflect()).candidatesCreated).toBe(0);
    expect(ledger.listEvents(memory.id)).toHaveLength(2);
  });
});
