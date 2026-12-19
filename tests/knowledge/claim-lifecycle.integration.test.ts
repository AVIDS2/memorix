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

import { refreshProjectLite } from '../../src/codegraph/lite-provider.js';
import { CodeGraphStore } from '../../src/codegraph/store.js';
import { ClaimStore } from '../../src/knowledge/claim-store.js';
import { filterContextObservations, MemoryFeedbackStore } from '../../src/memory/feedback.js';
import { reviewSource } from '../../src/memory/source-review.js';
import { EvidenceCardStore } from '../../src/store/evidence-store.js';
import { initializeKnowledgeWorkspace } from '../../src/knowledge/workspace.js';
import { applyKnowledgeProposal, compileKnowledgeWorkspace, lintKnowledgeWorkspace } from '../../src/knowledge/wiki.js';
import { buildTaskWorkset } from '../../src/knowledge/workset.js';
import { deriveLowRiskClaimsFromObservation, reviewClaim, selectClaimsForTask, writeClaim } from '../../src/knowledge/claims.js';
import { initObservations, storeObservation } from '../../src/memory/observations.js';
import { MaintenanceJobStore, MaintenanceJobWorker } from '../../src/runtime/maintenance-jobs.js';
import { createProjectMaintenanceHandler } from '../../src/runtime/project-maintenance.js';
import { resetObservationStore } from '../../src/store/obs-store.js';
import { resetDb } from '../../src/store/orama-store.js';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';

let sandbox = '';
let projectRoot = '';
let dataDir = '';

beforeEach(async () => {
  sandbox = await fs.mkdtemp(path.join(tmpdir(), 'memorix-claim-lifecycle-'));
  projectRoot = path.join(sandbox, 'repo');
  dataDir = path.join(sandbox, 'data');
  await fs.mkdir(path.join(projectRoot, 'src'), { recursive: true });
  await fs.writeFile(
    path.join(projectRoot, 'src', 'auth.ts'),
    'export function createSession() { return true; }\n',
    'utf8',
  );
  await resetDb();
  await initObservations(dataDir);
});

afterEach(async () => {
  resetObservationStore();
  closeAllDatabases();
  await resetDb();
  if (sandbox) await fs.rm(sandbox, { recursive: true, force: true });
});

describe('claim lifecycle integration', () => {
  const projectId = 'org/repo';
  const task = 'auth cookies';
  async function fixture() {
    const { observation } = await storeObservation({
      entityName: 'auth', type: 'decision', title: 'Use RETIRED_RECEIPT cookies',
      narrative: 'Session lifetime was reviewed.', filesModified: ['src/auth.ts'],
      projectId, source: 'manual', sourceDetail: 'explicit',
    });
    const claims = new ClaimStore();
    const feedback = new MemoryFeedbackStore();
    await Promise.all([claims.init(dataDir), feedback.init(dataDir)]);
    const select = (root?: string) => selectClaimsForTask(claims, { projectId, task, projectRoot: root }).claims;
    return { observation, claims, feedback, select };
  }

  it('never derives project claims from restricted or ineligible observations', async () => {
    const { observation, claims } = await fixture();
    for (const overrides of [
      { visibility: 'personal' }, { visibility: 'team' }, { admissionState: 'candidate' },
      { admissionState: 'ephemeral' }, { valueCategory: 'ephemeral' }, { supersededBy: 99 },
      { validUntil: '2000-01-01' }, { validFrom: '2999-01-01' },
    ] as const) {
      expect(deriveLowRiskClaimsFromObservation(claims, { ...observation, ...overrides })).toEqual([]);
    }
    expect(claims.listClaims(projectId)).toEqual([]);
  });

  it('keeps one audit trail and checks current evidence at selection, review and proposal apply', async () => {
    const { observation, claims, feedback, select } = await fixture();
    const [claim] = deriveLowRiskClaimsFromObservation(claims, observation);
    const events = claims.listEvents(claim.id);
    expect(deriveLowRiskClaimsFromObservation(claims, observation)[0].id).toBe(claim.id);
    expect(claims.listEvidence(claim.id)).toHaveLength(1);
    expect(claims.listEvents(claim.id)).toEqual(events);
    const approve = () => reviewClaim(claims, { claimId: claim.id, reviewState: 'approved', detail: 'checked source' });
    approve();
    expect(select()).toHaveLength(1);
    const workspace = await initializeKnowledgeWorkspace({ projectId, dataDir, mode: 'local' });
    const compile = () => compileKnowledgeWorkspace({ workspace, claims });
    const [proposal] = (await compile()).proposals;
    const apply = () => applyKnowledgeProposal({ workspace, proposalId: proposal.id });
    const base = { projectId, candidateKind: 'observation' as const, candidateId: String(observation.id), sourceRef: 'test' };
    const { event } = feedback.record({ ...base, signal: 'user-correction' });
    expect(select()).toEqual([]);
    expect(approve).toThrow(/evidence/i);
    expect((await compile()).proposals).toEqual([]);
    await expect(apply()).rejects.toThrow(/evidence/i);
    await expect(fs.access(proposal.targetPath)).rejects.toThrow();
    feedback.record({ ...base, signal: 'revoke', targetEventId: event.id });
    expect(select()).toHaveLength(1);
    await apply();
    const db = getDatabase(dataDir);
    db.prepare("UPDATE observations SET visibility='personal' WHERE id=?").run(observation.id);
    expect(select()).toEqual([]);
    db.prepare("UPDATE observations SET visibility='project', narrative='corrected' WHERE id=?").run(observation.id);
    expect(select()).toEqual([]);
    expect(claims.getClaim(claim.id)?.reviewState).toBe('approved');
    const [rebound] = deriveLowRiskClaimsFromObservation(claims, { ...observation, narrative: 'corrected' });
    expect(rebound).toMatchObject({ id: claim.id, reviewState: 'needs-review' });
    expect(select()).toHaveLength(1);
    expect((await compile()).proposals).toEqual([]);
    approve();
    expect((await compile()).proposals).toHaveLength(1);
  });

  it('does not resurrect a rejected assertion when the same maintenance job is retried', async () => {
    const { observation, claims, select } = await fixture();
    const [claim] = deriveLowRiskClaimsFromObservation(claims, observation);
    reviewClaim(claims, { claimId: claim.id, reviewState: 'rejected', detail: 'Incorrect advice' });
    const events = claims.listEvents(claim.id);
    deriveLowRiskClaimsFromObservation(claims, observation);
    expect(select()).toEqual([]);
    expect(claims.listClaims(projectId)).toHaveLength(1);
    expect(claims.listEvents(claim.id)).toEqual(events);
  });

  it('withholds a merged assertion and its mixed page when any contributing source disappears', async () => {
    const { observation, claims, select } = await fixture();
    const [first] = deriveLowRiskClaimsFromObservation(claims, observation);
    const { observation: second } = await storeObservation({
      projectId, entityName: observation.entityName, type: 'decision', title: observation.title,
      narrative: 'Different evidence about browser storage.', sourceDetail: 'explicit',
      source: 'manual', topicKey: 'auth/browser-storage',
    });
    expect(second.id).not.toBe(observation.id);
    expect(deriveLowRiskClaimsFromObservation(claims, second)[0].id).toBe(first.id);
    expect(claims.listEvidence(first.id)).toHaveLength(2);
    reviewClaim(claims, { claimId: first.id, reviewState: 'approved', detail: 'checked both' });
    const independent = writeClaim(claims, {
      projectId, subject: 'auth', predicate: 'test', objectValue: 'Independent cookies',
      scope: 'project', evidence: [{ evidenceKind: 'test', evidenceId: 'test-auth', relation: 'supports' }],
    }).claim;
    const workspace = await initializeKnowledgeWorkspace({ projectId, dataDir, mode: 'local' });
    const { proposals } = await compileKnowledgeWorkspace({ workspace, claims });
    await applyKnowledgeProposal({ workspace, proposalId: proposals[0].id });
    const workset = () => buildTaskWorkset({ dataDir, projectId, projectRoot, task, lens: 'task',
      startHere: [], verificationHints: [], worktreeDirty: false, maxTokens: 320 });
    expect((await workset()).pages).toHaveLength(1);
    getDatabase(dataDir).prepare("UPDATE observations SET projectId='other' WHERE id=?").run(second.id);
    expect(select().map(item => item.id)).toEqual([independent.id]);
    expect((await workset()).pages).toEqual([]);
    const lint = await lintKnowledgeWorkspace({ workspace, claims });
    expect(lint.issues.some(issue => issue.kind === 'missing-evidence' && issue.claimId === first.id)).toBe(true);
  });

  it('honors worktree checks and cannot restore held claims via conflict expansion', async () => {
    const { observation, claims, select } = await fixture();
    const cards = new EvidenceCardStore();
    await cards.init(dataDir);
    const check = () => reviewSource(cards, observation, projectRoot, 'check');
    await reviewSource(cards, observation, projectRoot, 'pin', (await check()).snapshot);
    const [claim] = deriveLowRiskClaimsFromObservation(claims, observation);
    const workset = () => buildTaskWorkset({ dataDir, projectId, projectRoot, task, lens: 'task',
      startHere: [], verificationHints: [], worktreeDirty: false });
    const batch = [
      ...Array.from({ length: 510 }, (_, i) => ({ ...observation, id: 1000 + i })),
      observation,
    ];
    const context = (rootPath: string) => filterContextObservations(batch, { id: projectId, rootPath }, dataDir);
    expect(await context(projectRoot)).toHaveLength(511);
    expect(await context(dataDir)).toHaveLength(510);
    expect(select(projectRoot)).toHaveLength(1);
    expect(select()).toEqual([]);
    expect(select(dataDir)).toEqual([]);
    expect(JSON.stringify(await workset())).toContain('RETIRED_RECEIPT');
    await fs.writeFile(path.join(projectRoot, 'src', 'auth.ts'), 'export const changed = true;');
    await check();
    expect(await context(projectRoot)).toHaveLength(510);
    writeClaim(claims, {
      projectId, subject: claim.subject, predicate: claim.predicate, objectValue: 'Current cookies',
      scope: 'project', confidence: 0.9, evidence: [{ evidenceKind: 'test', evidenceId: 'suite', relation: 'supports' }],
    });
    expect(select(projectRoot).map(item => item.objectValue)).toEqual(['Current cookies']);
    expect(JSON.stringify(await workset())).not.toContain('RETIRED_RECEIPT');
  });

  it('keeps an explicit-memory claim reviewable until evidence is checked, then downgrades it after a bound symbol changes', async () => {
    const code = new CodeGraphStore();
    await code.init(dataDir);
    const first = await refreshProjectLite(code, {
      projectId: 'org/repo',
      projectRoot,
    });

    const { observation } = await storeObservation({
      entityName: 'auth',
      type: 'decision',
      title: 'Use createSession signed cookies',
      narrative: 'The auth flow uses createSession in src/auth.ts.',
      filesModified: ['src/auth.ts'],
      projectId: 'org/repo',
      source: 'manual',
      sourceDetail: 'explicit',
    });
    const claims = new ClaimStore();
    await claims.init(dataDir);
    const queue = new MaintenanceJobStore(dataDir);
    const pendingDerivation = queue.list({ projectId: 'org/repo' })
      .find(job => job.kind === 'claim-derive');

    expect(claims.listClaims('org/repo')).toEqual([]);
    expect(pendingDerivation).toMatchObject({
      kind: 'claim-derive',
      payload: { observationId: observation.id },
    });

    const worker = new MaintenanceJobWorker(
      queue,
      createProjectMaintenanceHandler('org/repo', dataDir, projectRoot),
      { workerId: 'claim-lifecycle-test' },
    );
    await worker.runOnce();

    const claim = claims.listClaims('org/repo')[0];
    const evidence = claims.listEvidence(claim.id);

    expect(claim).toMatchObject({
      subject: 'auth',
      predicate: 'decision',
      status: 'active',
      reviewState: 'needs-review',
    });
    expect(evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({
        evidenceKind: 'observation',
        evidenceId: 'observation:' + observation.id,
      }),
      expect.objectContaining({
        evidenceKind: 'code',
        snapshotId: first.snapshot.id,
      }),
    ]));
    expect(reviewClaim(claims, {
      claimId: claim.id,
      reviewState: 'approved',
      detail: 'Checked the linked current code snapshot before publication.',
    })).toMatchObject({ reviewState: 'approved', status: 'active' });

    await fs.writeFile(
      path.join(projectRoot, 'src', 'auth.ts'),
      'export function createToken() { return "new"; }\n',
      'utf8',
    );
    await createProjectMaintenanceHandler('org/repo', dataDir, projectRoot)({
      ...pendingDerivation!,
      id: 'codegraph-refresh-job',
      kind: 'codegraph-refresh',
      dedupeKey: 'codegraph-refresh',
      payload: {},
    });
    const requalification = queue.list({ projectId: 'org/repo' })
      .find(job => job.kind === 'claim-requalification');
    expect(requalification).toBeDefined();
    await createProjectMaintenanceHandler('org/repo', dataDir, projectRoot)(requalification!);

    expect(claims.getClaim(claim.id)).toMatchObject({
      status: 'unknown',
      reviewState: 'needs-review',
    });
  });
});
