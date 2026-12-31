import { describe, expect, it } from 'vitest';

import { computeChanges, contentHash, deriveSyncKey } from '../../src/sync/journal.js';
import type { SyncRowState } from '../../src/sync/types.js';
import type { Observation } from '../../src/types.js';

function obs(id: number, title = `note ${id}`): Observation {
  return {
    id, entityName: 'e', type: 'insight', title, narrative: '', facts: [], filesModified: [],
    concepts: [], tokens: 0, createdAt: '2026-01-01T00:00:00.000Z', projectId: 'p', status: 'active',
  } as Observation;
}

function live(row: Observation, syncKey = deriveSyncKey(row, 'A')): SyncRowState {
  return {
    projectId: 'p', syncKey, obsId: row.id, revision: 1, writer: 'A', kind: 'upsert',
    contentHash: contentHash(row), shippedSeq: 1,
  };
}

/** Counts how many recorded rows are visited through iteration. */
class CountingState extends Map<string, SyncRowState> {
  visited = 0;
  override *values(): MapIterator<SyncRowState> {
    for (const row of super.values()) {
      this.visited++;
      yield row;
    }
  }
}

function compute(current: Observation[], states: SyncRowState[]) {
  return computeChanges({
    current, state: new Map(states.map((row) => [row.syncKey, row])), deviceId: 'A', projectId: 'p',
  }).map(({ entry }) => [entry.syncKey, entry.kind, entry.version.revision]);
}

describe('computeChanges', () => {
  it('visits recorded state a constant number of times per row', () => {
    const rows = Array.from({ length: 500 }, (_, index) => obs(index + 1));
    const state = new CountingState();
    for (const row of rows) state.set(deriveSyncKey(row, 'A'), live(row));
    expect(computeChanges({ current: rows, state, deviceId: 'A', projectId: 'p' })).toEqual([]);
    expect(state.visited).toBeLessThanOrEqual(2 * rows.length);
  });

  it('uses the first live key when two keys record the same local id', () => {
    const row = obs(1);
    expect(compute([obs(1, 'edited')], [live(row, 'p:p:u:B:7'), live(row, 'p:p:u:C:9')])).toEqual([
      ['p:p:u:B:7', 'upsert', 2],
      ['p:p:u:C:9', 'tombstone', 2],
    ]);
  });

  it('ignores a tombstone that still names the local id', () => {
    const row = obs(1);
    const deleted: SyncRowState = { ...live(row, 'p:p:u:B:7'), kind: 'tombstone', contentHash: '' };
    expect(compute([row], [deleted, live(row, 'p:p:u:C:9')])).toEqual([]);
    expect(compute([row], [deleted])).toEqual([['p:p:u:A:1', 'upsert', 1]]);
  });
});
