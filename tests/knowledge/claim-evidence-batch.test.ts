import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ClaimStore } from '../../src/knowledge/claim-store.js';
import { requalifyClaimsForCodeState } from '../../src/knowledge/claims.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import type { CodeGraphStore } from '../../src/codegraph/store.js';
import type { KnowledgeClaim } from '../../src/knowledge/types.js';

let dir = '';
afterEach(() => {
  closeAllDatabases();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

it('batches code evidence without changing the project, status or 500-claim window', async () => {
  dir = mkdtempSync(join(tmpdir(), 'claim-evidence-batch-'));
  const store = new ClaimStore();
  await store.init(dir);
  const base: KnowledgeClaim = {
    id: '', projectId: 'p', subject: 's', predicate: 'uses', objectValue: 'v',
    scope: 'project', claimKey: '', conflictKey: 'c', status: 'active', confidence: 0.8,
    observedAt: '2026-01-01', reviewState: 'approved', origin: 'explicit',
    createdAt: '2026-01-01', updatedAt: '2026-01-01',
  };
  for (let i = 0; i < 501; i++) {
    const id = String(i).padStart(3, '0');
    store.insertClaim({ ...base, id, claimKey: id });
    store.insertEvidence({ claimId: id, evidenceKind: 'code', evidenceId: 'code-ref:missing', relation: 'supports' });
  }
  store.insertClaim({ ...base, id: 'other', claimKey: 'other', projectId: 'other' });
  store.insertEvidence({ claimId: 'other', evidenceKind: 'code', evidenceId: 'code-ref:missing', relation: 'supports' });
  store.insertClaim({ ...base, id: '000-noncode', claimKey: 'noncode' });
  store.insertEvidence({ claimId: '000-noncode', evidenceKind: 'observation', evidenceId: 'missing', relation: 'supports' });
  store.insertClaim({ ...base, id: '000-retired', claimKey: 'retired', status: 'superseded' });
  store.insertEvidence({ claimId: '000-retired', evidenceKind: 'code', evidenceId: 'code-ref:missing', relation: 'supports' });
  const code = { latestSnapshot: () => undefined, listProjectObservationRefs: () => [] } as unknown as CodeGraphStore;
  const individual = vi.spyOn(store, 'listEvidence');
  const batch = vi.spyOn(store, 'listCodeEvidenceForClaims');
  const originalWindow = store.listClaims('p').map(claim => claim.id);
  const result = requalifyClaimsForCodeState(store, code, 'p');
  expect(batch).toHaveBeenCalledTimes(1);
  expect(individual).not.toHaveBeenCalled();
  expect(result.requalified).toBe(originalWindow.filter(id => !id.includes('-')).length);
  expect(store.getClaim('000-noncode')?.status).toBe('active');
  expect(store.getClaim('000-retired')?.status).toBe('superseded');
  expect(store.getClaim('other')?.status).toBe('active');
  expect(store.getClaim('500')?.status).toBe('active');
  expect(store.getClaim('000')?.status).toBe('unknown');
});
