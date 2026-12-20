import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closeDatabase } from '../../src/store/sqlite-db.js';
import { evaluateTaskContinuity, TaskContinuityStore } from '../../src/knowledge/task-continuity.js';
import { readContinuityBrief } from '../../src/knowledge/continuity-brief.js';
import { countTextTokens } from '../../src/compact/token-budget.js';
import { buildTaskWorkset } from '../../src/knowledge/workset.js';

const roots: string[] = [];

function tempDir(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'memorix-continuity-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    closeDatabase(root);
    rmSync(root, { recursive: true, force: true });
  }
});

describe('task continuity', () => {
  it('keeps requirements, decisions, verification, and outcomes append-only', async () => {
    const dataDir = tempDir();
    const store = new TaskContinuityStore();
    await store.init(dataDir);

    const started = store.start({
      projectId: 'org/repo',
      task: 'Harden the release path',
      requirements: ['Keep the package version on the 1.9.x line.'],
      actor: 'codex',
    });
    store.record({
      projectId: 'org/repo',
      taskId: started.taskId,
      kind: 'decision',
      content: 'Use the existing release gate instead of adding a second publisher.',
      sourceRef: 'reasoning:release-gate',
      evidenceRefs: ['file:package.json'],
    });
    store.record({
      projectId: 'org/repo',
      taskId: started.taskId,
      kind: 'verification',
      content: 'Run the full cross-platform CI matrix.',
      verificationStatus: 'pending',
      sourceRef: 'plan:ci',
    });
    store.record({
      projectId: 'org/repo',
      taskId: started.taskId,
      kind: 'verification',
      content: 'Full cross-platform CI matrix passed.',
      verificationStatus: 'passed',
      sourceRef: 'ci:run-42',
    });
    store.close({
      projectId: 'org/repo',
      taskId: started.taskId,
      status: 'completed',
      content: 'Release path is ready.',
      sourceRef: 'release:1.9.x',
    });

    const ledger = store.get('org/repo', started.taskId);
    expect(ledger).toMatchObject({
      taskId: started.taskId,
      task: 'Harden the release path',
      status: 'completed',
      requirements: ['Keep the package version on the 1.9.x line.'],
      decisions: ['Use the existing release gate instead of adding a second publisher.'],
      outcomes: ['Release path is ready.'],
    });
    expect(ledger?.verification).toEqual([
      expect.objectContaining({ content: 'Run the full cross-platform CI matrix.', status: 'pending' }),
      expect.objectContaining({ content: 'Full cross-platform CI matrix passed.', status: 'passed' }),
    ]);
    expect(ledger?.events).toHaveLength(6);
    expect(ledger?.events[2]).toMatchObject({
      sourceRef: 'reasoning:release-gate',
      evidenceRefs: ['file:package.json'],
    });
    expect(ledger?.outcome).toMatchObject({
      state: 'unverified',
      score: 0.4,
      verification: { passed: 1, failed: 0, pending: 1, skipped: 0 },
    });
  });

  it('redacts credentials and isolates ledgers by project', async () => {
    const dataDir = tempDir();
    const store = new TaskContinuityStore();
    await store.init(dataDir);
    const started = store.start({
      projectId: 'org/repo-a',
      task: 'Investigate api_key=super-secret-value',
      requirements: ['Do not expose token=another-secret.'],
    });

    expect(store.get('org/repo-a', started.taskId)?.task).toContain('api_key=[REDACTED]');
    expect(store.get('org/repo-a', started.taskId)?.requirements[0]).toContain('token=[REDACTED]');
    expect(store.get('org/repo-b', started.taskId)).toBeUndefined();
  });

  it('delivers a bounded continuity section in the task workset', async () => {
    const root = tempDir();
    const workset = await buildTaskWorkset({
      projectId: 'org/repo',
      dataDir: root,
      task: 'Continue the release hardening task.',
      lens: 'release',
      continuity: {
        taskId: 'task-release',
        projectId: 'org/repo',
        task: 'Harden the release path',
        status: 'open',
        requirements: ['Keep the 1.9.x version line.'],
        decisions: ['Use the existing release workflow.'],
        verification: [{ content: 'Run the remote CI matrix.', status: 'pending' }],
        risks: ['Do not publish before CI is green.'],
        outcomes: [],
        outcome: evaluateTaskContinuity({
          status: 'open',
          verification: [{ content: 'Run the remote CI matrix.', status: 'pending', evidenceRefs: [] }],
          outcomes: [],
          risks: ['Do not publish before CI is green.'],
        }),
        updatedAt: '2026-09-21T00:00:00.000Z',
        events: [],
      },
      currentFacts: ['Git: clean worktree'],
      startHere: ['package.json'],
      reliableMemory: [],
      cautionMemory: [],
      verificationHints: ['Run the focused smoke.'],
      worktreeDirty: false,
      freshness: { suspect: 0, stale: 0 },
    });

    expect(workset.prompt).toContain('Task continuity');
    expect(workset.prompt).toContain('Keep the 1.9.x version line.');
    expect(workset.prompt).toContain('Run the remote CI matrix.');
    expect(workset.prompt).toContain('Outcome: in-progress');
    expect(workset.receipt.selected).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'continuity', id: 'continuity:task-release' }),
    ]));
  });

  it('replays outcome boundaries deterministically without changing memory content', () => {
    const cases = [
      {
        status: 'completed' as const,
        verification: [{ content: 'CI', status: 'passed' as const, evidenceRefs: [] }],
        outcomes: ['done'],
        risks: [],
        expected: { state: 'validated', score: 1 },
      },
      {
        status: 'completed' as const,
        verification: [],
        outcomes: ['done'],
        risks: [],
        expected: { state: 'unverified', score: 0.4 },
      },
      {
        status: 'blocked' as const,
        verification: [{ content: 'CI', status: 'failed' as const, evidenceRefs: [] }],
        outcomes: ['blocked'],
        risks: [],
        expected: { state: 'at-risk', score: 0.2 },
      },
      {
        status: 'open' as const,
        verification: [],
        outcomes: [],
        risks: [],
        expected: { state: 'in-progress', score: 0.5 },
      },
    ];
    for (const item of cases) {
      expect(evaluateTaskContinuity(item)).toMatchObject(item.expected);
      expect(evaluateTaskContinuity(item)).toEqual(evaluateTaskContinuity(item));
    }
  });

  it('treats a verification id as a stateful obligation and supports idempotent retries', async () => {
    const dataDir = tempDir();
    const store = new TaskContinuityStore();
    await store.init(dataDir);
    const started = store.start({ projectId: 'org/repo', task: 'Verify a deployment' });

    store.record({
      projectId: 'org/repo',
      taskId: started.taskId,
      kind: 'verification',
      verificationId: 'smoke',
      verificationStatus: 'pending',
      content: 'Run the production smoke test.',
    });
    const passed = store.record({
      projectId: 'org/repo',
      taskId: started.taskId,
      kind: 'verification',
      verificationId: 'smoke',
      verificationStatus: 'passed',
      content: 'Production smoke test passed.',
      idempotencyKey: 'verify-smoke-pass',
    });
    const retried = store.record({
      projectId: 'org/repo',
      taskId: started.taskId,
      kind: 'verification',
      verificationId: 'smoke',
      verificationStatus: 'passed',
      content: 'This retry must not append another event.',
      idempotencyKey: 'verify-smoke-pass',
    });

    expect(retried.event.id).toBe(passed.event.id);
    expect(retried.ledger.verification).toEqual([
      expect.objectContaining({ id: 'smoke', status: 'passed', content: 'Production smoke test passed.' }),
    ]);
    expect(retried.ledger.outcome.verification).toMatchObject({ passed: 1, pending: 0 });
  });

  it('distinguishes completed work with open risks from fully validated work', () => {
    expect(evaluateTaskContinuity({
      status: 'completed',
      verification: [{ content: 'CI', status: 'passed', evidenceRefs: [] }],
      outcomes: ['done'],
      risks: ['rollback not rehearsed'],
    })).toMatchObject({ state: 'validated-with-risks', score: 0.8 });
  });

  it('retries the entire start exactly once, including its requirements', async () => {
    const store = new TaskContinuityStore();
    await store.init(tempDir());
    const input = { projectId: 'org/repo', task: 'Ship', requirements: ['Review', 'Check'], idempotencyKey: 'run-1' };
    const first = store.start(input);
    expect(store.start(input)).toEqual(first);
    expect(store.start({ ...input, requirements: ['unexpected'] })).toEqual(first);
  });

  it('separates verification conditions, resolves only the matching failure and preserves history', async () => {
    const store = new TaskContinuityStore();
    const root = tempDir();
    await store.init(root);
    const projectId = 'org/repo';
    const { taskId } = store.start({ projectId, task: 'Ship' });
    const verify = { projectId, taskId, kind: 'verification' as const, verificationId: 'test', root };
    const view = (conditions?: string) => store.forContext(projectId, taskId, { root, conditions })!;
    const fail = { ...verify, conditions: 'windows-node24', verificationStatus: 'failed' as const,
      idempotencyKey: 'try-1', content: 'WINDOWS_FAILURE' };
    const first = store.record(fail);
    expect(store.record(fail).event.id).toBe(first.event.id);
    expect(() => store.record({ ...fail, conditions: 'linux' })).toThrow(/idempotency/i);
    const linux = store.record({ ...verify, conditions: 'linux', verificationStatus: 'environment-blocked',
      content: 'LINUX_NEEDS_RUNTIME' });
    expect(linux.event.supersedesId).toBeUndefined();
    expect(view('linux').outcome.verification).toMatchObject({ failed: 0, environmentBlocked: 1 });
    expect(view('linux').outcome.state).toBe('in-progress');
    expect(JSON.stringify(view('linux'))).not.toContain('WINDOWS_FAILURE');
    expect(view('windows-node24').outcome.verification.failed).toBe(1);
    expect(view('windows-node24').verification[0].eventId).toBe(first.event.id);
    for (const scope of [undefined, 'mac']) {
      expect(JSON.stringify(view(scope))).not.toMatch(/WINDOWS_FAILURE|LINUX_NEEDS_RUNTIME/);
      expect(view(scope).outcome.verification.pending).toBe(1);
    }
    const retry = store.record({ ...verify, conditions: 'windows-node24', verificationStatus: 'attempted',
      content: 'Explicit retry' });
    expect(retry.event.supersedesId).toBe(first.event.id);
    expect(view('windows-node24').outcome.verification).toMatchObject({ attempted: 1, failed: 0 });
    const passed = store.record({ ...verify, conditions: 'windows-node24', verificationStatus: 'passed',
      content: 'Rerun passed' });
    expect(passed.event.supersedesId).toBe(retry.event.id);
    store.close({ projectId, taskId, status: 'completed', content: 'Done' });
    expect(view('windows-node24').outcome.state).toBe('validated');
    expect(view('windows-node24').verification[0]).toMatchObject({ status: 'passed', recoveredFrom: first.event.id });
    expect(JSON.stringify(view('windows-node24'))).not.toMatch(/WINDOWS_FAILURE|LINUX_NEEDS_RUNTIME/);
    expect(view('linux').outcome.state).toBe('unverified');
    expect(view('mac').outcome.state).toBe('unverified');
    const audit = store.get(projectId, taskId)!;
    expect(audit.events).toHaveLength(6);
    expect(JSON.stringify(audit)).not.toContain('windows-node24');
    expect(audit.verification).toHaveLength(2);
    expect(audit.outcome.state).toBe('unverified');
    expect(store.forContext('other/project', taskId, { root })).toBeUndefined();
  });

  it('does not revive a generic pass once that obligation has environment-specific results', async () => {
    const store = new TaskContinuityStore();
    const root = tempDir();
    await store.init(root);
    const projectId = 'org/repo';
    const { taskId } = store.start({ projectId, task: 'Validate the release' });
    const input = { projectId, taskId, kind: 'verification' as const, verificationId: 'build' };
    const view = (conditions?: string) => store.forContext(projectId, taskId, { root, conditions })!;
    store.record({ ...input, verificationStatus: 'passed', content: 'OLD_PASS' });
    store.close({ projectId, taskId, status: 'completed', content: 'Release' });
    expect(view().outcome.state).toBe('validated');
    store.record({ ...input, conditions: 'linux', verificationStatus: 'failed', content: 'LINUX_FAILED' });
    store.record({ ...input, conditions: 'windows', verificationStatus: 'passed', content: 'WINDOWS_PASS' });
    for (const label of [undefined, 'mac']) {
      expect(view(label).outcome.verification).toMatchObject({ pending: 1, passed: 0, failed: 0 });
      expect(JSON.stringify(view(label))).not.toMatch(/OLD_PASS|WINDOWS_PASS|LINUX_FAILED/);
    }
    expect(view('linux').outcome.state).toBe('at-risk');
    expect(view('windows').outcome.state).toBe('validated');
    expect(store.get(projectId, taskId)?.verification).toHaveLength(3);
  });

  it.each(['completed', 'blocked', 'abandoned'] as const)('scopes a %s close without falling back to an older outcome', async status => {
    const store = new TaskContinuityStore();
    const root = tempDir();
    await store.init(root);
    const projectId = 'org/repo';
    const { taskId } = store.start({ projectId, task: 'Release' });
    const view = (conditions?: string) => store.forContext(projectId, taskId, { root, conditions })!;
    store.close({ projectId, taskId, status: 'completed', content: 'OLD_CLOSE' });
    const input = { projectId, taskId, status, content: 'SCOPED_CLOSE', conditions: ' node24-buildA ', idempotencyKey: 'close' };
    const { event } = store.close(input);
    expect(event.conditionHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(store.get(projectId, taskId))).not.toContain('node24-buildA');
    expect(view('node24-buildA')).toMatchObject({ status, outcomes: ['SCOPED_CLOSE'] });
    for (const conditions of [undefined, 'node24-buildB', 'node24-builda']) {
      expect(view(conditions)).toMatchObject({ status: 'open', outcomes: [] });
      expect(JSON.stringify(view(conditions))).not.toMatch(/OLD_CLOSE|SCOPED_CLOSE/);
      expect(() => store.close({ ...input, conditions })).toThrow(/idempotency/i);
    }
    expect(store.close({ ...input, conditions: 'node24-buildA' }).event.id).toBe(event.id);
    expect(() => store.close({ ...input, conditions: '  ' })).toThrow(/nonempty/i);
    expect(store.get(projectId, taskId)?.outcomes).toEqual(['OLD_CLOSE', 'SCOPED_CLOSE']);
  });

  it('bounds a native handoff and keeps audit-only fields, foreign projects and mismatched results out', async () => {
    const store = new TaskContinuityStore();
    const root = tempDir();
    await store.init(root);
    const projectId = 'org/repo';
    const { taskId } = store.start({ projectId, task: 'Release', requirements: ['Keep the fixture offline'] });
    const scope = { projectId, taskId, root, dataDir: root };
    expect(await readContinuityBrief({ ...scope, projectId: 'org/other' })).toBeUndefined();
    const verify = { ...scope, kind: 'verification' as const, verificationId: 'test', conditions: 'linux' };
    const failed = store.record({ ...verify, content: 'OLD_ERROR', verificationStatus: 'failed' });
    store.record({ ...verify, content: 'RECOVERY', verificationStatus: 'passed',
      sourceRef: 'ci:PRIVATE_SOURCE', actor: 'PRIVATE_ACTOR', idempotencyKey: 'PRIVATE_KEY' });
    store.close({ ...scope, status: 'completed', conditions: 'linux', content: 'RELEASED' });
    const other = await readContinuityBrief({ ...scope, conditions: 'windows' });
    expect(other).toContain('pending');
    expect(other).not.toMatch(/OLD_ERROR|RECOVERY|RELEASED/);
    for (let i = 0; i < 12; i++) {
      store.record({ ...scope, kind: 'risk', content: '注意 '.repeat(300) });
    }
    const brief = (await readContinuityBrief({ ...scope, conditions: 'linux' }))!;
    expect(countTextTokens(brief)).toBeLessThanOrEqual(600);
    expect(brief).toContain(failed.event.id);
    expect(brief).toContain('RECOVERY');
    expect(brief).toContain('RELEASED');
    expect(brief).toContain('omitted');
    expect(brief).not.toMatch(/OLD_ERROR|PRIVATE_|conditionHash|sourceBinding/);
    expect(store.get(projectId, taskId)?.events).toHaveLength(17);
  });

  it('keeps unscoped failure details in explicit history only', async () => {
    const store = new TaskContinuityStore();
    const root = tempDir();
    await store.init(root);
    const projectId = 'org/repo';
    const { taskId } = store.start({ projectId, task: 'Ship' });
    store.record({ projectId, taskId, kind: 'verification', content: 'LEGACY_FAILURE', verificationStatus: 'failed' });
    expect(store.get(projectId, taskId)!.outcome.state).toBe('at-risk');
    expect(JSON.stringify(store.forContext(projectId, taskId, { root }))).not.toContain('LEGACY_FAILURE');
  });

  it('enforces the event cap inside the write transaction', async () => {
    const dataDir = tempDir();
    const store = new TaskContinuityStore();
    await store.init(dataDir);
    const started = store.start({ projectId: 'org/repo', task: 'Bound the ledger' });
    for (let index = 0; index < 199; index++) {
      store.record({
        projectId: 'org/repo',
        taskId: started.taskId,
        kind: 'decision',
        content: `Decision ${index}`,
      });
    }
    expect(() => store.record({
      projectId: 'org/repo',
      taskId: started.taskId,
      kind: 'decision',
      content: 'This must be rejected at 200 events.',
    })).toThrow(/200-event limit/);
    expect(store.get('org/repo', started.taskId)?.events).toHaveLength(200);
  });
});
