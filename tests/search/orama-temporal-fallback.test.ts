import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  insertObservation, makeOramaObservationId, resetDb, searchObservations,
} from '../../src/store/orama-store.js';

const projectId = 'org/temporal-fallback';
const early = '2026-01-01T00:00:00.000Z';
const late = '2026-06-01T00:00:00.000Z';

async function add(id: number, title: string, createdAt: string, admissionState = 'qualified') {
  await insertObservation({
    id: makeOramaObservationId(projectId, id),
    observationId: id, projectId, title, createdAt, admissionState,
    entityName: 'cache', type: 'discovery', status: 'active', source: 'agent',
    narrative: title, facts: '', filesModified: '', concepts: '', tokens: 10,
    accessCount: 0, lastAccessedAt: createdAt,
  });
}

async function matches(range: { since?: string; until?: string } = {}) {
  const entries = await searchObservations({ query: 'cache', projectId, quality: 'fast', ...range });
  return entries.map(entry => entry.id);
}

describe('Orama search fallbacks within a date range', () => {
  beforeEach(async () => {
    vi.stubEnv('MEMORIX_EMBEDDING', 'off');
    await resetDb();
  });

  afterEach(async () => {
    await resetDb();
    vi.unstubAllEnvs();
  });

  it('keeps a candidate when the only qualified match predates since', async () => {
    await add(1, 'Cache migration design', early);
    await add(2, 'Cache migration follow-up', late, 'candidate');

    expect(await matches()).toEqual([1]);
    expect(await matches({ since: late })).toEqual([2]);
  });

  it('keeps a command log when the only regular match is after until', async () => {
    await add(1, 'Ran: npm cache verify', early);
    await add(2, 'Cache verification notes', late);

    expect(await matches()).toEqual([2]);
    expect(await matches({ until: early })).toEqual([1]);
  });
});
