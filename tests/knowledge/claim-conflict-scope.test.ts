import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ClaimStore } from '../../src/knowledge/claim-store.js';
import { deriveLowRiskClaimsFromObservation, writeClaim } from '../../src/knowledge/claims.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import type { Observation } from '../../src/types.js';

let dataDir = '';
afterEach(() => {
  closeAllDatabases();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  dataDir = '';
});

it('scopes conflict work while preserving the full public conflict result', async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'memorix-claim-scope-'));
  const store = new ClaimStore();
  await store.init(dataDir);
  const input = (projectId: string, subject: string, objectValue: string) => ({
    projectId, subject, predicate: 'decision', objectValue, scope: 'project' as const,
    evidence: [{ evidenceKind: 'observation' as const, evidenceId: objectValue, relation: 'supports' as const }],
  });
  const first = writeClaim(store, input('org/a', 'auth', 'one')).claim;
  const pending = { ...first, id: 'pending', claimKey: 'pending-key', objectValue: 'pending', reviewState: 'needs-review' as const };
  const rejected = { ...first, id: 'rejected', claimKey: 'rejected-key', objectValue: 'rejected', status: 'disputed' as const, reviewState: 'rejected' as const };
  const retired = { ...first, id: 'retired', claimKey: 'retired-key', objectValue: 'retired', status: 'superseded' as const };
  store.insertClaim(pending);
  store.insertClaim(rejected);
  store.insertClaim(retired);
  for (let i = 0; i < 20; i++) store.insertClaim({ ...pending, id: `pending-${i}`, claimKey: `pending-key-${i}` });
  writeClaim(store, input('org/a', 'other', 'other-one'));
  writeClaim(store, input('org/a', 'other', 'other-two'));
  writeClaim(store, input('org/b', 'auth', 'one'));
  writeClaim(store, input('org/b', 'auth', 'two'));

  const fullList = vi.spyOn(store, 'listClaimsByConflictKey');
  const conflicts = vi.spyOn(store, 'listConflicts');
  const observation: Observation = {
    id: 42, entityName: 'auth', type: 'decision', title: 'new derived', narrative: 'detail',
    facts: [], filesModified: [], concepts: [], tokens: 1, createdAt: '2026-01-01T00:00:00.000Z',
    projectId: 'org/a', status: 'active', source: 'manual', sourceDetail: 'explicit',
  };
  expect(deriveLowRiskClaimsFromObservation(store, observation)).toHaveLength(1);
  expect(fullList).not.toHaveBeenCalled();
  expect(store.listApprovedConflictClaims('org/a', first.conflictKey)).toEqual([first]);
  expect(conflicts).toHaveBeenCalledWith('org/a', first.conflictKey);

  const second = writeClaim(store, input('org/a', 'auth', 'two'));
  expect(fullList).not.toHaveBeenCalled();
  const legacy = store.listConflicts('org/a').filter(item => item.conflictKey === first.conflictKey);
  expect(second.conflicts).toEqual(legacy);
  expect(legacy).toHaveLength(1);
  const oldClaims = store.listClaimsByConflictKey('org/a', first.conflictKey)
    .filter(claim => claim.status === 'active' || claim.status === 'disputed');
  expect(legacy[0].claims).toEqual(oldClaims);
  expect(legacy[0].claims.map(claim => claim.id)).toEqual(expect.arrayContaining([first.id, second.claim.id, pending.id, rejected.id]));
  expect(legacy[0].claims.map(claim => claim.id)).not.toContain(retired.id);
  expect(store.listClaimsByConflictKey('org/a', first.conflictKey).map(claim => claim.id)).toContain(retired.id);
  expect(store.listConflicts('org/b')).toHaveLength(1);
  const repeated = writeClaim(store, input('org/a', 'auth', 'two'));
  expect(repeated.conflicts).toEqual(store.listConflicts('org/a').filter(item => item.conflictKey === first.conflictKey));
});
