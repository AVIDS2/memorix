import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { TaskContinuityStore } from '../../src/knowledge/task-continuity.js';
import { CodeGraphStore } from '../../src/codegraph/store.js';
import { refreshProjectLite } from '../../src/codegraph/lite-provider.js';
import { reviewSource } from '../../src/memory/source-review.js';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getByID } from '@orama/orama';
import { compactSearch } from '../../src/compact/engine.js';
import { readProjectGraphContext } from '../../src/memory/project-graph-context.js';
import { MemoryFeedbackStore } from '../../src/memory/feedback.js';
import { EvidenceCardStore } from '../../src/store/evidence-store.js';
import { initObservations, resetObservationRuntime, storeObservation } from '../../src/memory/observations.js';
import { retrievalFacade } from '../../src/search/retrieval-facade.js';
import { resetObservationStore } from '../../src/store/obs-store.js';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';
import { getDb, makeOramaObservationId, resetDb, searchObservations } from '../../src/store/orama-store.js';

describe('retrieval feedback policy', () => {
  let dataDir = '';
  let defaultDir = '';
  let originalDataDir: string | undefined;
  let originalEmbedding: string | undefined;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-retrieval-bound-'));
    defaultDir = await mkdtemp(path.join(tmpdir(), 'memorix-retrieval-decoy-'));
    originalDataDir = process.env.MEMORIX_DATA_DIR;
    originalEmbedding = process.env.MEMORIX_EMBEDDING;
    process.env.MEMORIX_DATA_DIR = defaultDir;
    process.env.MEMORIX_EMBEDDING = 'off';
    await resetDb();
    resetObservationRuntime();
    resetObservationStore();
    closeAllDatabases();
    await initObservations(dataDir);
  });

  afterEach(async () => {
    await resetDb();
    resetObservationRuntime();
    resetObservationStore();
    closeAllDatabases();
    if (originalDataDir === undefined) delete process.env.MEMORIX_DATA_DIR;
    else process.env.MEMORIX_DATA_DIR = originalDataDir;
    if (originalEmbedding === undefined) delete process.env.MEMORIX_EMBEDDING;
    else process.env.MEMORIX_EMBEDDING = originalEmbedding;
    await rm(dataDir, { recursive: true, force: true });
    await rm(defaultDir, { recursive: true, force: true });
  });

  it('refreshes only enrolled sources in their worktree and holds stale automatic recall until rollback', async () => {
    const projectId = 'org/repo';
    const file = path.join(defaultDir, 'main.ts');
    const original = 'export const value = 1;';
    await writeFile(file, original);
    const cards = new EvidenceCardStore();
    const feedback = new MemoryFeedbackStore();
    const graph = new CodeGraphStore();
    await Promise.all([cards.init(dataDir), feedback.init(dataDir), graph.init(dataDir)]);
    const add = async (title: string, onRefresh: boolean) => {
      const { observation } = await storeObservation({
        projectId, entityName: 'review', type: 'decision', title,
        narrative: 'Check the current value.', filesModified: ['main.ts'],
      });
      const { snapshot } = await reviewSource(cards, observation, defaultDir, 'check');
      await reviewSource(cards, observation, defaultDir, 'pin', snapshot, { onRefresh });
      return observation;
    };
    const overview = async (rootPath = defaultDir) => JSON.stringify(await readProjectGraphContext({
      dataDir, rootPath, projectId, query: 'tracked automatically',
    }));
    const automatic = await add('Tracked automatically', true);
    const manual = await add('Manual checks only', false);
    const hidden = await add('Private after pin', true);
    getDatabase(dataDir).prepare("UPDATE observations SET visibility='personal' WHERE id=?").run(hidden.id);
    const hold = (id: number) => feedback.recallHold(projectId, String(id), defaultDir);
    const refresh = (extra = {}) => refreshProjectLite(graph, { projectId, projectRoot: defaultDir, ...extra });
    const events = () => cards.listEvents(cards.get(projectId, 'observation', String(automatic.id))!.id);
    await writeFile(file, 'export const value = 2;');
    expect(hold(automatic.id)).toBeUndefined();
    const first = await refresh();
    expect(hold(automatic.id)).toBe('source-changed');
    expect(hold(manual.id)).toBeUndefined();
    expect(first.sourceReview).toMatchObject({ checked: 1, held: 1 });
    expect(await overview()).not.toMatch(/Tracked automatically|Private after pin/);
    expect(await overview()).toContain('Manual checks only');
    expect(await overview(dataDir)).not.toMatch(/Tracked automatically|Manual checks only|Private after pin/);
    const cardId = cards.get(projectId, 'observation', String(automatic.id))!.id;
    const policy = cards.sourcePin(projectId, cardId)!;
    expect(() => cards.recordSourceCheck(projectId, cardId, policy.pin.workspace, policy.id,
      undefined, JSON.stringify({ pin: policy.id, status: 'match', snapshot: policy.pin.snapshot }), true))
      .toThrow(/Concurrent/);
    expect(hold(automatic.id)).toBe('source-changed');
    const count = events().length;
    await refresh();
    expect(events()).toHaveLength(count);
    const other = await mkdtemp(path.join(defaultDir, 'other-'));
    await writeFile(path.join(other, 'main.ts'), original);
    expect((await refresh({ projectRoot: other })).sourceReview.checked).toBe(0);
    expect(hold(automatic.id)).toBe('source-changed');
    await writeFile(file, original);
    await refresh({ exclude: ['main.ts'] });
    expect(hold(automatic.id)).toBe('source-unavailable');
    await refresh({ maxFileBytes: 1 });
    expect(hold(automatic.id)).toBe('source-unavailable');
    await refresh();
    expect(hold(automatic.id)).toBeUndefined();
    expect(await overview()).toContain('Tracked automatically');
    await rm(file);
    await refresh();
    expect(hold(automatic.id)).toBe('source-missing');
    await reviewSource(cards, automatic, defaultDir, 'unpin');
    expect(() => cards.recordSourceCheck(projectId, cardId, policy.pin.workspace, policy.id, undefined, '{}', true))
      .toThrow(/pin changed/);
    expect((await refresh()).sourceReview.checked).toBe(0);
    expect(hold(automatic.id)).toBeUndefined();
  });

  it('withholds handoff claims after source drift, withdrawal, privacy changes or a replacement pin', async () => {
    const projectId = 'org/repo';
    const file = path.join(defaultDir, 'main.ts');
    await writeFile(file, 'export const value = 1;');
    const { observation } = await storeObservation({
      projectId, entityName: 'review', type: 'decision', title: 'Pinned source',
      narrative: 'Check the current value.', filesModified: ['main.ts'],
    });
    const cards = new EvidenceCardStore();
    const tasks = new TaskContinuityStore();
    await cards.init(dataDir);
    await tasks.init(dataDir);
    const { taskId } = tasks.start({ projectId, task: 'Recheck assumptions' });
    const sourceRef = 'obs:' + observation.id + '@' + projectId;
    const input = { projectId, taskId, kind: 'verification' as const, verificationId: 'check',
      conditions: 'node24', root: defaultDir, sourceRef, content: 'CHECK_SUCCESS', verificationStatus: 'passed' as const };
    const view = (root = defaultDir) => tasks.forContext(projectId, taskId, { root, conditions: 'node24' })!;
    const check = () => reviewSource(cards, observation, defaultDir, 'check');
    const pin = async () => reviewSource(cards, observation, defaultDir, 'pin', (await check()).snapshot);
    expect(() => tasks.record(input)).toThrow(/pinned/);
    await pin();
    expect(() => tasks.record({ ...input, sourceRef: 'obs:1@other' })).toThrow(/project/);
    const recorded = tasks.record(input);
    expect(tasks.record({ ...input, actor: 'second host' }).event.id).toBe(recorded.event.id);
    expect(view().verification[0].status).toBe('passed');
    expect(JSON.stringify(view(dataDir))).not.toContain('CHECK_SUCCESS');
    await writeFile(file, 'export const value = 2;');
    await check();
    expect(view().verification[0].status).toBe('pending');
    await writeFile(file, 'export const value = 1;');
    await check();
    expect(view().verification[0].status).toBe('passed');
    const update = getDatabase(dataDir).prepare('UPDATE observations SET visibility = ? WHERE id = ?');
    update.run('personal', observation.id);
    expect(JSON.stringify(view())).not.toContain('CHECK_SUCCESS');
    expect(() => tasks.record(input)).toThrow(/project-visible/);
    update.run('project', observation.id);
    const feedback = new MemoryFeedbackStore();
    await feedback.init(dataDir);
    const target = { projectId, candidateKind: 'observation' as const, candidateId: sourceRef, sourceRef: 'test:user' };
    const correction = feedback.record({ ...target, signal: 'user-correction' });
    expect(view().verification[0].status).toBe('pending');
    feedback.record({ ...target, signal: 'revoke', targetEventId: correction.event.id });
    expect(view().verification[0].status).toBe('passed');
    await pin();
    expect(view().verification[0].status).toBe('pending');
    expect(tasks.record(input).event.id).not.toBe(recorded.event.id);
    expect(view().verification[0].status).toBe('passed');
    await reviewSource(cards, observation, defaultDir, 'unpin');
    expect(view().verification[0].status).toBe('pending');
    expect(tasks.get(projectId, taskId)!.events).toHaveLength(3);
  });

  it('rechecks every linked handoff entry, including the latest close, and masks private audit data', async () => {
    const projectId = 'org/repo';
    const file = path.join(defaultDir, 'ship.ts');
    await writeFile(file, 'export const ready = true;');
    const { observation } = await storeObservation({
      projectId, entityName: 'ship', type: 'decision', title: 'Manifest source',
      narrative: 'Check before shipping.', filesModified: ['ship.ts'],
    });
    const cards = new EvidenceCardStore();
    const tasks = new TaskContinuityStore();
    await cards.init(dataDir);
    await tasks.init(dataDir);
    const { taskId } = tasks.start({ projectId, task: 'Ship', requirements: ['Public requirement'] });
    const ref = 'obs:' + observation.id + '@' + projectId;
    const scope = { projectId, taskId, root: defaultDir };
    const check = () => reviewSource(cards, observation, defaultDir, 'check');
    const pin = async () => reviewSource(cards, observation, defaultDir, 'pin', (await check()).snapshot);
    const view = (root = defaultDir) => tasks.forContext(projectId, taskId, { root })!;
    await pin();
    tasks.close({ ...scope, status: 'completed', content: 'Older completed result' });
    const decision = { ...scope, kind: 'decision' as const, content: 'BOUND_DECISION', sourceRef: ref,
      idempotencyKey: 'BOUND_KEY', actor: 'BOUND_AUTHOR' };
    const recorded = tasks.record(decision);
    for (const kind of ['risk', 'requirement'] as const) {
      tasks.record({ ...scope, kind, content: 'BOUND_' + kind, evidenceRefs: ['ci:42', ref] });
    }
    const verification = { ...scope, kind: 'verification' as const, verificationId: 'ship',
      verificationStatus: 'passed' as const, content: 'BOUND_PASSED', sourceRef: ref };
    tasks.record(verification);
    const closing = { ...scope, content: 'BOUND_OUTCOME', status: 'blocked' as const, evidenceRefs: [ref],
      idempotencyKey: 'BOUND_CLOSE' };
    const closed = tasks.close(closing);
    expect(view()).toMatchObject({ status: 'blocked', decisions: ['BOUND_DECISION'], risks: ['BOUND_risk'],
      requirements: ['Public requirement', 'BOUND_requirement'], outcomes: ['BOUND_OUTCOME'] });
    expect(JSON.stringify(view(dataDir))).not.toMatch(/BOUND_|Older completed/);
    await writeFile(file, 'export const ready = false;');
    await check();
    expect(JSON.stringify(view())).not.toMatch(/BOUND_|Older completed/);
    expect(view()).toMatchObject({ status: 'open', requirements: ['Public requirement'], decisions: [], outcomes: [] });
    expect(view().risks.join(' ')).toMatch(/review/i);
    expect(tasks.get(projectId, taskId)!.decisions).toEqual(['BOUND_DECISION']);
    await writeFile(file, 'export const ready = true;');
    await check();
    expect(view().status).toBe('blocked');
    const update = getDatabase(dataDir).prepare('UPDATE observations SET visibility = ? WHERE id = ?');
    update.run('personal', observation.id);
    const retry = tasks.record(decision);
    const retryClose = tasks.close(closing);
    expect(retry.event.id).toBe(recorded.event.id);
    expect(retryClose.event.id).toBe(closed.event.id);
    for (const item of [view(), retry, retryClose, tasks.list(projectId), tasks.get(projectId, taskId)]) {
      expect(JSON.stringify(item)).not.toMatch(/BOUND_|obs:/);
    }
    expect(retry.ledger.status).toBe('open');
    expect(retry.ledger.verification[0].status).toBe('pending');
    expect(retry.ledger.events).toHaveLength(closed.ledger.events.length);
    expect(() => tasks.record({ ...decision, idempotencyKey: undefined })).toThrow(/project-visible/);
    expect(() => tasks.close({ ...closing, idempotencyKey: undefined })).toThrow(/project-visible/);
    update.run('project', observation.id);
    expect(tasks.get(projectId, taskId)!.decisions).toEqual(['BOUND_DECISION']);
    expect(view().status).toBe('blocked');
    tasks.record({ ...verification, verificationStatus: 'failed', content: 'BOUND_FAILURE' });
    await pin();
    expect(JSON.stringify(view())).not.toMatch(/BOUND_/);
    tasks.record(verification);
    expect(view().verification[0].recoveredFrom).toBeUndefined();
    expect(() => tasks.record({ ...decision, idempotencyKey: undefined, sourceRef: 'obs:1@other' })).toThrow(/project/);
    expect(() => tasks.close({ ...closing, idempotencyKey: undefined, evidenceRefs: [
      ...Array.from({ length: 8 }, (_, i) => 'ci:' + i), 'obs:1@other',
    ] })).toThrow(/8/);
    // A damaged evidence list must not turn into a valid empty provenance list.
    getDatabase(dataDir).prepare('UPDATE task_continuity_events SET evidence_json = ? WHERE id = ?')
      .run('[', closed.event.id);
    expect(JSON.stringify(tasks.get(projectId, taskId))).not.toContain('BOUND_OUTCOME');
    expect(tasks.get(projectId, taskId)!.status).toBe('open');
    getDatabase(dataDir).prepare('DELETE FROM observations WHERE projectId = ? AND id = ?')
      .run(projectId, observation.id);
    expect(JSON.stringify(tasks.list(projectId))).not.toMatch(/BOUND_|obs:/);
  });

  it('ties explicit review to the exact files, worktree and pin across branches and rollback', async () => {
    const projectId = 'org/repo';
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: defaultDir, stdio: 'pipe' });
    git('init', '-b', 'stable');
    const file = path.join(defaultDir, 'lib/main.ts');
    await mkdir(path.dirname(file));
    const original = 'export function work(n: number) { return n; }\n';
    await writeFile(file, original);
    git('add', 'lib/main.ts');
    git('commit', '-m', 'baseline');
    const { observation } = await storeObservation({
      projectId, entityName: 'review', type: 'decision', title: 'Reusable function',
      narrative: 'Use work with a number.', filesModified: ['lib/main.ts'],
    });
    const store = new EvidenceCardStore();
    await store.init(dataDir);
    const feedback = new MemoryFeedbackStore();
    await feedback.init(dataDir);
    const id = String(observation.id);
    const query = { projectId, query: observation.title };
    const recall = async (root?: string) => (await compactSearch({
      ...query, automaticRecall: true, recallRoot: root,
    })).entries.map(e => e.id);
    const check = (action: 'pin' | 'check' | 'unpin' = 'check', snapshot?: string, root = defaultDir) =>
      reviewSource(store, observation, root, action, snapshot);
    const preview = await check();
    expect(preview.status).toBe('unpinned');
    expect(await recall()).toEqual([observation.id]);
    await check('pin', preview.snapshot);
    expect(await recall(defaultDir)).toEqual([observation.id]);
    expect(await recall()).toEqual([]);
    expect(await recall(dataDir)).toEqual([]);
    // A failed projection may leave the old card intact after a canonical edit.
    const change = getDatabase(dataDir).prepare('UPDATE observations SET narrative = ? WHERE id = ?');
    change.run('A newer instruction', observation.id);
    expect(feedback.recallHold(projectId, id, defaultDir)).toBe('source-unchecked');
    change.run(observation.narrative, observation.id);
    await mkdir(path.join(dataDir, 'lib'));
    await writeFile(path.join(dataDir, 'lib/main.ts'), original);
    expect((await check('check', undefined, dataDir)).status).toBe('match');
    git('switch', '-c', 'changed');
    await writeFile(file, original.replace('number', 'string'));
    git('commit', '-am', 'change signature');
    await expect(check('pin', preview.snapshot)).rejects.toThrow(/snapshot/i);
    expect(await check()).toMatchObject({ status: 'changed', files: [{ reason: 'signature' }] });
    feedback.record({ projectId, candidateKind: 'observation', candidateId: id, signal: 'verification-success', sourceRef: 'test:old' });
    expect(feedback.describe(projectId, 'observation', id, defaultDir)).toMatchObject({ automaticRecallHold: 'source-changed' });
    expect(await recall(defaultDir)).toEqual([]);
    expect(await recall(dataDir)).toEqual([observation.id]);
    expect((await compactSearch(query)).entries).toHaveLength(1);
    git('switch', 'stable');
    await writeFile(path.join(defaultDir, 'main.ts'), 'unrelated');
    expect((await check()).status).toBe('match');
    expect(await recall(defaultDir)).toEqual([observation.id]);
    await writeFile(file, '// comment\n' + original);
    const commented = await check();
    expect(commented.files[0].reason).toBe('comments-or-format');
    expect(await recall(defaultDir)).toEqual([]);
    await check('pin', commented.snapshot);
    expect(await recall(dataDir)).toEqual([]);
    await rm(file);
    expect((await check()).status).toBe('missing');
    expect(await recall(defaultDir)).toEqual([]);
    const events = JSON.stringify(store.listEvents(store.get(projectId, 'observation', id)!.id));
    expect(events).not.toContain('export function');
    expect(events).not.toContain(JSON.stringify(defaultDir).slice(1, -1));
    store.markStaleForPaths(projectId, ['lib/main.ts']);
    await check('unpin');
    expect(feedback.recallHold(projectId, id, defaultDir)).toBe('stale-source');
  });

  it('explains an unambiguous function move and invalidates a changed observation without retargeting the old pin', async () => {
    const paths = Array.from({ length: 8 }, (_, i) => 'unit' + i + '.ts');
    const contents = paths.map((_, i) => 'export function work' + i + '(n: number) { return n; }');
    const write = (index: number, text: string) => writeFile(path.join(defaultDir, paths[index]), text);
    await Promise.all(contents.map((text, i) => write(i, text)));
    const projectId = 'org/repo';
    const { observation } = await storeObservation({
      projectId, entityName: 'review', type: 'decision', title: 'Function movement',
      narrative: 'Review all modules.', filesModified: paths,
    });
    const store = new EvidenceCardStore();
    await store.init(dataDir);
    const preview = await reviewSource(store, observation, defaultDir, 'check');
    await reviewSource(store, observation, defaultDir, 'pin', preview.snapshot);
    await write(0, '');
    await write(1, contents[0]);
    const result = await reviewSource(store, observation, defaultDir, 'check');
    expect(result.files[0].reason).toBe('possible-move');
    expect(result.status).toBe('changed');
    await write(2, contents[0]);
    const ambiguous = await reviewSource(store, observation, defaultDir, 'check');
    expect(ambiguous.files[0].reason).toBe('content');
    const feedback = new MemoryFeedbackStore();
    await feedback.init(dataDir);
    store.upsertObservation({ ...observation, narrative: 'Changed premise.' });
    expect(feedback.recallHold(projectId, String(observation.id), defaultDir)).toBe('source-unchecked');
  });

  it('does not read through unsafe paths, a junction, or oversized inputs, or pin incomplete evidence', async () => {
    await symlink(dataDir, path.join(defaultDir, 'linked'), 'junction');
    await writeFile(path.join(dataDir, 'secret.ts'), 'secret');
    await writeFile(path.join(defaultDir, 'large.ts'), 'x'.repeat(1024 * 1024 + 1));
    const { observation } = await storeObservation({
      projectId: 'org/repo', entityName: 'review', type: 'decision', title: 'Unsafe paths',
      narrative: 'Do not follow.', filesModified: ['../out.ts', 'linked/secret.ts', 'large.ts', '.env', 'C:/x.ts'],
    });
    const store = new EvidenceCardStore();
    await store.init(dataDir);
    const result = await reviewSource(store, observation, defaultDir, 'check');
    expect(result.files.map(f => f.reason)).toEqual(['unsupported', 'unsupported', 'oversized', 'unsupported', 'unsupported']);
    expect(result.snapshot).toBeUndefined();
    await expect(reviewSource(store, observation, defaultDir, 'pin')).rejects.toThrow(/snapshot/i);
  });

  it('withholds corrected evidence from automatic recall until rechecked or revoked, without hiding manual history', async () => {
    const projectId = 'org/repo';
    const { observation } = await storeObservation({
      projectId, entityName: 'pi', type: 'decision',
      title: 'Pi workspace migration', narrative: 'Remove the Pi workspace.',
      filesModified: ['packages/memcode/package.json'],
    });
    const feedback = new MemoryFeedbackStore();
    await feedback.init(dataDir);
    const candidateId = 'obs:' + observation.id + '@' + projectId;
    const target = { projectId, candidateKind: 'observation' as const, candidateId, sourceRef: 'test:pi' };
    const query = { projectId, query: 'Pi workspace migration' };
    const recall = async () => (await compactSearch({ ...query, automaticRecall: true })).entries.map(e => e.id);
    expect(await recall()).toEqual([observation.id]);
    expect(() => feedback.record({ ...target, projectId: 'other/repo', signal: 'user-correction' })).toThrow(/project/i);
    const correction = feedback.record({ ...target, signal: 'user-correction' });
    expect(correction.event.candidateId).toBe(String(observation.id));
    feedback.record({ ...target, signal: 'used' });
    feedback.record({ ...target, signal: 'strengthen' });
    expect(await recall()).toEqual([]);
    expect((await compactSearch(query)).entries).toHaveLength(1);
    const verified = feedback.record({ ...target, signal: 'verification-success' });
    expect(await recall()).toEqual([observation.id]);
    feedback.record({ ...target, signal: 'revoke', targetEventId: verified.event.id });
    expect(await recall()).toEqual([]);
    feedback.record({ ...target, signal: 'revoke', targetEventId: correction.event.id });
    expect(await recall()).toEqual([observation.id]);
    expect(feedback.audit(projectId, 'observation', candidateId)).toHaveLength(6);
    const cards = new EvidenceCardStore();
    await cards.init(dataDir);
    cards.upsertObservation(observation);
    expect(cards.markStaleForPaths(projectId, ['packages/memcode/package.json'])).toBe(1);
    expect(await recall()).toEqual([]);
    expect((await compactSearch(query)).entries).toHaveLength(1);
  });

  it('uses only returned candidate weights even with many ids, and scopes negative signals', async () => {
    const feedback = new MemoryFeedbackStore();
    await feedback.init(dataDir);
    for (const [i, signal] of (['verification-failure', 'code-conflict', 'code-change'] as const).entries()) {
      const id = String(500 + i);
      feedback.record({ projectId: 'org/repo', candidateKind: 'observation',
        candidateId: id, signal, sourceRef: 'test:source' });
      expect(feedback.recallHold('org/repo', id)).toBe(signal);
      expect(feedback.recallHold('org/other', id)).toBeUndefined();
    }
    const states = feedback.observationWeights('org/repo', Array.from({ length: 502 }, (_, i) => String(i)));
    expect([...states.keys()].sort()).toEqual(['500', '501']);
    expect(states.get('500')).toEqual({ weight: 0.75, status: 'active' });
    await expect(retrievalFacade.search({ query: 'invalid', automaticRecall: true })).rejects.toThrow(/project/);
  });

  it('applies feedback from the bound store and reports omitted results', async () => {
    const { observation } = await storeObservation({
      projectId: 'org/repo', entityName: 'auth', type: 'decision',
      title: 'Reversible authentication policy', narrative: 'Use a reviewable auth decision.',
    });
    const feedback = new MemoryFeedbackStore();
    await feedback.init(dataDir);
    for (let index = 0; index < 2; index++) {
      feedback.record({
        projectId: 'org/repo', candidateKind: 'observation',
        candidateId: String(observation.id), signal: 'user-correction',
        sourceRef: `test:correction:${index}`,
      });
    }

    const compact = await compactSearch({ query: 'Reversible authentication', projectId: 'org/repo' });
    expect(compact.entries).toEqual([]);
    expect(compact.receipt.candidateCount).toBeGreaterThan(0);
    expect(compact.receipt.selectedCount).toBe(0);
    expect(compact.receipt.omittedCount).toBe(compact.receipt.candidateCount);
    expect(compact.receipt.omittedByFeedback).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const indexed = getByID(await getDb(), makeOramaObservationId('org/repo', observation.id)) as { accessCount?: number } | undefined;
    expect(indexed?.accessCount ?? 0).toBe(0);

    const direct = await retrievalFacade.search({ query: 'Reversible authentication', projectId: 'org/repo' });
    expect(direct.entries).toEqual([]);
    expect(direct.receipt.selectedCount).toBe(0);
    expect(direct.receipt.omittedByFeedback).toBe(1);

    const all = await retrievalFacade.search({ query: 'Reversible authentication', projectId: 'org/repo', status: 'all' });
    expect(all.entries).toEqual([expect.objectContaining({ id: observation.id, feedbackStatus: 'archived' })]);
  });

  it('keeps access tracking on the legacy array search API', async () => {
    const { observation } = await storeObservation({
      projectId: 'org/repo', entityName: 'auth', type: 'decision',
      title: 'Legacy search access policy', narrative: 'Only delivered records count as accessed.',
    });
    const results = await searchObservations({ query: 'Legacy search access', projectId: 'org/repo' });
    expect(results).toEqual([expect.objectContaining({ id: observation.id })]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const indexed = getByID(await getDb(), makeOramaObservationId('org/repo', observation.id)) as { accessCount?: number } | undefined;
    expect(indexed?.accessCount).toBe(1);
  });
});
