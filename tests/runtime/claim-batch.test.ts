import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { getDatabase, closeAllDatabases } from '../../src/store/sqlite-db.js';
import { initObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { createProjectMaintenanceHandler } from '../../src/runtime/project-maintenance.js';

it('rolls back a failed claim chunk and resumes from the original cursor without duplicates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'claim-batch-'));
  try {
    await initObservationStore(dir);
    const db = getDatabase(dir);
    db.exec(`
      WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<23)
      INSERT INTO observations(id,entityName,type,title,narrative,createdAt,projectId,source,sourceDetail)
      SELECT i,'fixture'||i,'decision','note '||i,'detail','2026-01-01T00:00:00Z','p','manual','explicit' FROM ids;
      CREATE TRIGGER interrupt_claim BEFORE INSERT ON knowledge_claims
      WHEN NEW.objectValue = 'note 15' BEGIN SELECT RAISE(ABORT, 'interrupted'); END;
    `);
    const handler = createProjectMaintenanceHandler('p', dir);
    const job = { kind: 'claim-requalification', projectId: 'p', payload: { limit: 23 } } as Parameters<typeof handler>[0];
    await expect(handler(job)).rejects.toThrow('interrupted');
    const count = () => db.prepare('SELECT COUNT(*) AS n FROM knowledge_claims').get().n;
    expect(count()).toBe(10);
    db.exec('DROP TRIGGER interrupt_claim');
    await expect(handler(job)).resolves.toMatchObject({ action: 'reschedule', payload: { cursor: 23 } });
    expect(count()).toBe(23);
    expect(db.prepare('SELECT COUNT(*) AS n FROM knowledge_claim_evidence').get().n).toBe(23);
  } finally {
    resetObservationStore();
    closeAllDatabases();
    rmSync(dir, { recursive: true, force: true });
  }
});
