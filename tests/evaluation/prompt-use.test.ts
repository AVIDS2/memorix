import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promptEvidence, recallQuery } from '../../src/hooks/prompt-recall.js';
import { initObservations, resetObservationRuntime, storeObservation } from '../../src/memory/observations.js';
import { resetObservationStore } from '../../src/store/obs-store.js';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';
import { resetDb } from '../../src/store/orama-store.js';
import { searchObservationLexically } from '../../src/store/sqlite-fts.js';

// The model never sees these labels. This replay checks routing, evidence
// identity and warm-cache behavior separately from generation quality.
describe('prompt recall replay', () => {
  it('distinguishes similar settings across languages and suppresses unrelated prompts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mx-replay-'));
    const projectId = 'demo/project';
    vi.stubEnv('MEMORIX_DATA_DIR', dir);
    vi.stubEnv('MEMORIX_EMBEDDING', 'off');
    try {
      await initObservations(dir);
      const prompts: [string, string | undefined][] = [];
      const seed = async (title: string, narrative: string) => storeObservation({
        projectId, title, entityName: title, narrative, type: 'decision',
      });
      for (const [idx, name] of ['Otter', 'Quartz', 'Hydra', 'Puma', 'Koala', 'Violet', 'Wren', 'Aspen'].entries()) {
        const key = name.toUpperCase() + '_HTTP_PORT';
        const port = String(5301 + idx);
        await seed(name + ' worker', name + ' worker TCP port is ' + port + '. ' + key + '=' + port);
        await seed(name + ' test environment', key + '_TEST=' + (6301 + idx));
        prompts.push(
          ['Which TCP port does the ' + name + ' worker use?', port],
          ['What is ' + key + '?', port],
          ['What is ' + key + '_TEMP?', undefined],
          ['Translate this to Spanish. ' + key, undefined],
          ['Do not use memory. What is ' + key + '?', undefined],
        );
      }
      for (const [idx, name] of ['苍鹭', '海豚', '海星', '白鹭'].entries()) {
        const port = String(7040 + idx);
        await seed(name + '服务', name + '服务的端口为 ' + port + '。');
        prompts.push([name + '服务的端口是多少？', port], ['不用记忆，' + name + '服务的端口是多少？', undefined]);
      }
      prompts.push(['Hello!', undefined], ['Fix the failing tests', undefined], ['Which TCP port does the Badger worker use?', undefined]);
      const times: number[][] = [[], []];
      const hits = [0, 0];
      for (const pass of [0, 1]) {
        for (const [prompt, expected] of prompts) {
          const t = performance.now();
          const q = recallQuery(prompt);
          const result = q ? await promptEvidence(dir, projectId, dir, q) : undefined;
          if (result) times[pass].push(performance.now() - t);
          if (result?.hit) hits[pass]++;
          if (expected) expect(result?.text, prompt).toContain(expected);
          else expect(result?.text, prompt).toBeUndefined();
        }
      }
      expect(hits[1]).toBe(times[1].length);
      for (const values of times) values.sort((a, b) => a - b);
      console.log(JSON.stringify({ prompts: prompts.length, useful: prompts.filter(c => c[1]).length,
        lookups: times.map(v => v.length), hits, medianMs: times.map(v => v[Math.floor(v.length * 0.5)]),
        p95Ms: times.map(v => v[Math.floor(v.length * 0.95)]) }));
      const db = getDatabase(dir);
      // Background lookup cannot drain an arbitrarily large CJK backlog.
      for (let i = 0; i < 40; i++) db.prepare('INSERT OR IGNORE INTO observations_fts_cjk_dirty(id) VALUES (?)').run(10000 + i);
      const options = { query: '苍鹭服务', projectId, limit: 4 };
      expect(searchObservationLexically(db, { ...options, backgroundRecall: true })).toEqual([]);
      expect(searchObservationLexically(db, options).length).toBeGreaterThan(0);
    } finally {
      resetObservationRuntime();
      resetObservationStore();
      closeAllDatabases();
      await resetDb();
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
