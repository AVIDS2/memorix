// Bundled into a fresh child by semantic-soak.mjs. Do not run against a user database.
import assert from 'node:assert/strict';
import { env } from '@huggingface/transformers';
import * as sqlite from '../src/store/sqlite-db.ts';
import * as store from '../src/store/obs-store.ts';
import * as memory from '../src/memory/observations.ts';
import * as index from '../src/store/orama-store.ts';
import { releaseIdleEmbeddingModel } from '../src/embedding/provider.ts';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, basename, join, resolve } from 'node:path';

const dir = process.env.MEMORIX_DATA_DIR;
const root = resolve(process.env.MX_VEC);
assert.ok(dir && basename(dir) === 'library' && dirname(dirname(dir)) === root);
assert.match(basename(dirname(dir)), /^mx-soak-[A-Za-z0-9]{6}$/);
assert.ok(!existsSync(join(dir, 'memorix.db')));
env.cacheDir = root;
env.localModelPath = root + '/';
env.allowRemoteModels = false;
const read = name => JSON.parse(readFileSync(join(root, name + '.json'), 'utf8'));
const train = read('train');
const test = read('test');
const projectId = 'public/banking77';
const sample = (stage, details = {}) => console.log(JSON.stringify({stage, ...details}));
try {
  await store.initObservationStore(dir);
  const db = sqlite.getDatabase(dir);
  const insert = db.prepare(`INSERT INTO observations(id,entityName,type,title,narrative,createdAt,projectId)
    VALUES(?,'customer','discovery',?,'','2026-01-01T00:00:00Z',?)`);
  db.exec('BEGIN');
  train.forEach(([text], i) => insert.run(i+1, text, projectId));
  db.exec('COMMIT');
  sample('committed');
  await memory.initObservations(dir);
  await memory.prepareSearchIndex();
  sample('rebound', { missing: memory.getVectorMissingIds(projectId).length });
  assert.equal(memory.getAllObservations().length, 0);
  assert.equal(memory.getVectorMissingIds(projectId).length, 0);
  assert.equal(index.getVectorDimensions(), 384);
  assert.equal(await releaseIdleEmbeddingModel(), false, 'startup loaded model weights');
  const cases = [...new Map(test.map(row => [row[1], row])).values()];
  let top1 = 0, top5 = 0, semantic = 0;
  for (const [query, label] of cases) {
    const { entries, diagnostics } = await index.searchObservationsDetailed({ query, projectId, limit: 5 });
    if (/^(hybrid|vector)$/.test(diagnostics.mode)) semantic++;
    const labels = entries.map(hit => train[hit.id - 1][1]);
    top1 += Number(labels[0] === label);
    top5 += Number(labels.includes(label));
  }
  sample('cold-hybrid', { cases: cases.length, semantic, top1, top5 });
  assert.ok(semantic > 0);
  assert.equal(memory.getAllObservations().length, 0);
} finally {
  memory.resetObservationRuntime();
  store.resetObservationStore();
  sqlite.closeAllDatabases();
  await index.resetDb();
}
