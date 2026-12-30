// Offline, disposable BANKING77 retrieval control. See docs/STDIO_MEMORY.md.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { createJiti } from 'jiti';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { env } from '@huggingface/transformers';

assert.ok(process.env.MX_VEC, 'Set MX_VEC to the offline fixture directory');
const ann = process.env.MX_ANN === '1';
const root = resolve(process.env.MX_VEC);
const read = async name => JSON.parse(await readFile(join(root, name + '.json'), 'utf8'));
const train = await read('train');
const test = await read('test');
assert.equal(train.length, 10003);
assert.equal(test.length, 3080);
const home = await mkdtemp(join(root, 'mx-soak-'));
const dir = join(home, 'library');
await mkdir(dir);
Object.assign(process.env, {
  HOME: home, USERPROFILE: home, MEMORIX_DATA_DIR: dir, MEMORIX_EMBEDDING: 'transformers',
  MEMORIX_SEMANTIC_INDEX: 'lancedb', MEMORIX_SEMANTIC_INDEX_THRESHOLD: ann ? '10000' : '20000',
  MEMORIX_LLM: 'off', MEMORIX_AUTO_UPDATE: 'off',
});
for (const settings of [env, createRequire(import.meta.url)('@huggingface/transformers').env]) {
  settings.cacheDir = root;
  settings.allowRemoteModels = false;
  settings.localModelPath = root + '/';
}
// Use one Jiti module cache, including the SQLite handles used by dependent modules.
const load = createJiti(import.meta.url, { tryNative: false });
const sem = load('../src/search/semantic-index.ts');
const { getEmbeddingProvider, releaseIdleEmbeddingModel } = load('../src/embedding/provider.ts');
const start = performance.now();
async function settledCycle(i) {
  // libuv closes the process handle after the child's exit event.
  for (let n = 0; n < 50 && process.getActiveResourcesInfo().includes('ProcessWrap'); n++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(!process.getActiveResourcesInfo().includes('ProcessWrap'), 'worker still running');
  sample('cycle', { i });
}
function sample(stage, details = {}) {
  global.gc?.();
  global.gc?.();
  if (stage === 'cycle') Object.assign(details, nativeCounters());
  const { rss, heapUsed, external } = process.memoryUsage();
  const mib = bytes => Math.round(bytes / 104857.6) / 10;
  console.log(JSON.stringify({ stage, elapsed: Math.round(performance.now() - start),
    rss: mib(rss), heap: mib(heapUsed), external: mib(external),
    peak: mib(process.resourceUsage().maxRSS * 1024), ...details }));
}
// Windows private commit also includes non-V8 allocators. Read only this process.
function nativeCounters() {
  if (process.platform !== 'win32') return {};
  const p = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$p=Get-Process -Id ' + process.pid + ';[Console]::WriteLine(("{0},{1},{2}" -f $p.PrivateMemorySize64,$p.HandleCount,$p.Threads.Count))'],
  { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  assert.equal(p.status, 0, p.stderr);
  const [bytes, handles, threads] = p.stdout.trim().split(',').map(Number);
  assert.ok(bytes > 0 && handles > 0 && threads > 0);
  return { privateMiB: Math.round(bytes / 104857.6) / 10, handles, threads };
}

async function churn(model, profile, projectId, cycles) {
  assert.ok(Number.isSafeInteger(cycles) && cycles > 0);
  await releaseIdleEmbeddingModel();
  await sem.releaseIdleSemanticIndexes();
  const scope = 'public/rotating';
  for (let i = 1; i <= cycles; i++) {
    // Unique prompts defeat the cache. Rotate import bursts and single queries.
    const batch = Array.from({ length: i % 5 ? 1 : 32 }, (_, j) => test[(i + j) % test.length][0] + ' ' + i);
    const [vector] = await model.embedBatch(batch);
    assert.equal(vector.length, 384);
    await sem.upsertSemanticVectors(dir, profile, [{ projectId: scope, observationId: 1, vector, status: 'active' }]);
    const hits = await sem.searchSemanticVectors({ dataDir: dir, profile, vector, projectId: scope, limit: 2 });
    assert.equal(hits?.length, 1);
    assert.ok(Math.abs(hits[0].distance) < 0.0001);
    for (let n = 0; n < 16; n++) {
      const query = await model.embed(test[(i * 16 + n) % test.length][0]);
      const found = await sem.searchSemanticVectors({ dataDir: dir, profile, vector: query, projectId, limit: 5 });
      assert.equal(found?.length, 5);
      assert.ok(found.every(hit => hit.projectId === projectId && Number.isFinite(hit.distance)));
    }
    await sem.ensureSemanticIndex(dir, profile);
    assert.equal(await sem.releaseIdleSemanticIndexes(), 1);
    assert.equal(await releaseIdleEmbeddingModel(), true);
    if (i === 1 || i % 10 === 0 || i === cycles) await settledCycle(i);
  }
  assert.equal((await sem.listSemanticVectorKeys(dir, profile)).size, train.length + 1);
}

async function probeModel(model, cycles) {
  assert.ok(Number.isSafeInteger(cycles) && cycles > 0);
  for (let i = 1; i <= cycles; i++) {
    const vector = await model.embed(test[i % test.length][0] + ' ' + i);
    assert.ok(vector.length === 384 && vector.every(Number.isFinite));
    assert.equal(await releaseIdleEmbeddingModel(), true);
    if (i === 1 || i % 20 === 0 || i === cycles) await settledCycle(i);
  }
}

async function singleQueries(model) {
  const hash = createHash('sha256');
  const start = performance.now();
  for (const [text] of test) {
    const vector = await model.embed(text);
    assert.ok(vector.length === 384 && vector.every(Number.isFinite));
    hash.update(Buffer.from(Float32Array.from(vector).buffer));
  }
  const digest = hash.digest('hex');
  sample('single', { digest, count: test.length, ms: Math.round(performance.now() - start), ...nativeCounters() });
  if (process.env.MX_SINGLE_DIGEST) assert.equal(digest, process.env.MX_SINGLE_DIGEST);
}

async function run() {
  const model = await getEmbeddingProvider();
  assert.equal(model?.name, 'transformers-minilm');
  if (process.env.MX_MODEL_CYCLES) return probeModel(model, Number(process.env.MX_MODEL_CYCLES));
  if (process.argv.includes('--single')) return singleQueries(model);
  const profile = sem.createSemanticIndexProfile(model);
  const projectId = 'public/banking77';
  sample('model', { ann, gc: !!global.gc });
  const encode = rows => model.embedBatch(rows.map(([text]) => text));
  const fingerprint = createHash('sha256');
  const importStart = performance.now();
  for (let offset = 0; offset < train.length; offset += 1024) {
    const records = [];
    for (let i = offset; i < offset + 1024 && i < train.length; i += 128) {
      const vectors = await encode(train.slice(i, i + 128));
      for (const vector of vectors) fingerprint.update(Buffer.from(Float32Array.from(vector).buffer));
      vectors.forEach((vector, j) => records.push({ projectId, observationId: i+j+1, vector, status: 'active' }));
    }
    await sem.upsertSemanticVectors(dir, profile, records);
    sample('ingest', { count: offset + records.length });
  }
  const digest = fingerprint.digest('hex');
  sample('imported', { digest, importMs: Math.round(performance.now() - importStart) });
  if (process.env.MX_VECTOR_DIGEST) assert.equal(digest, process.env.MX_VECTOR_DIGEST);
  assert.equal(await sem.ensureSemanticIndex(dir, profile), ann);
  assert.equal((await sem.listSemanticVectorKeys(dir, profile)).size, train.length);
  if (process.argv.includes('--ingest-only')) {
    await new Promise(resolve => setTimeout(resolve, 5000));
    sample('settled');
    await releaseIdleEmbeddingModel();
  } else if (process.env.MX_CYCLES) {
    await churn(model, profile, projectId, Number(process.env.MX_CYCLES));
  } else {
    const answers = [];
    for (let i = 0; i < test.length; i += 128) answers.push(...await encode(test.slice(i, i+128)));
    const rounds = Number(process.env.MX_ROUNDS || 2);
    assert.ok(Number.isSafeInteger(rounds) && rounds > 0);
    let first;
    for (let r = 0; r < rounds; r++) {
      let top1 = 0, top5 = 0;
      const hash = createHash('sha256');
      for (let i = 0; i < test.length; i++) {
        const hits = await sem.searchSemanticVectors({ dataDir: dir, profile, vector: answers[i], projectId, limit: 5 });
        assert.equal(hits?.length, 5);
        const ids = hits.map(h => h.observationId);
        hash.update(JSON.stringify(ids));
        const labels = ids.map(id => train[id-1][1]);
        top1 += Number(labels[0] === test[i][1]);
        top5 += Number(labels.includes(test[i][1]));
        if ((i + 1) % 1000 === 0) sample('query', { count: r * test.length + i + 1 });
      }
      const digest = hash.digest('hex');
      sample('round', { round: r+1, top1, top5, digest });
      first ??= digest;
      assert.equal(digest, first);
      if (process.env.MX_EXPECT_DIGEST) assert.equal(digest, process.env.MX_EXPECT_DIGEST);
      assert.equal(await sem.releaseIdleSemanticIndexes(), 1);
      // The bulk cooldown may already have retired the model during search.
      await releaseIdleEmbeddingModel();
      sample('idle');
      const fresh = await model.embed('A new question after wake ' + r);
      assert.ok(fresh.length === 384 && fresh.every(Number.isFinite));
      assert.equal((await sem.listSemanticVectorKeys(dir, profile)).size, train.length);
      sample('reopened');
    }
    if (process.argv.includes('--hybrid')) {
      // Simulate a client reconnecting to an already indexed library. Label
      // annotations stay outside both stores, including the SQLite metadata.
      await releaseIdleEmbeddingModel();
      await sem.closeSemanticIndexes();
      // Use one bundled module graph in a new process, as in the installed CLI.
      const { build } = await import('esbuild');
      const cwd = fileURLToPath(new URL('../', import.meta.url));
      const built = await build({
        absWorkingDir: cwd, entryPoints: ['scripts/semantic-hybrid-smoke.mjs'],
        bundle: true, platform: 'node', format: 'esm', packages: 'external', write: false,
        banner: { js: "import {createRequire as makeRequire} from 'node:module';const require=makeRequire(import.meta.url);" },
      });
      const child = spawnSync(process.execPath, ['--input-type=module', '-'], {
        cwd, input: built.outputFiles[0].contents, stdio: ['pipe', 'inherit', 'inherit'],
        windowsHide: true, timeout: 120000,
      });
      if (child.error) throw child.error;
      assert.equal(child.status, 0, 'cold hybrid process failed');
    }
  }
}

try {
  await run();
} finally {
  await releaseIdleEmbeddingModel();
  await sem.closeSemanticIndexes();
  await rm(home, { recursive: true, force: true, maxRetries: 1, retryDelay: 250 });
}
