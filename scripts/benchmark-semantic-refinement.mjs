// Run from the repository root. Uses two disposable tables and no embedding provider.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';
import { VectorQuery } from '@lancedb/lancedb';

const root = mkdtempSync(join(tmpdir(), 'memorix-refinement-'));
try {
  const outfile = join(root, 'semantic.mjs');
  buildSync({
    entryPoints: ['src/search/semantic-index.ts'], outfile, platform: 'node',
    bundle: true, packages: 'external', format: 'esm',
    define: { 'import.meta.url': JSON.stringify(import.meta.url) },
  });
  const index = await import(pathToFileURL(outfile).href);
  // Do not count a fallback scan as a successful approximate search.
  const bypass = VectorQuery.prototype.bypassVectorIndex;
  VectorQuery.prototype.bypassVectorIndex = function (...args) {
    assert.notEqual(process.env.MEMORIX_SEMANTIC_INDEX, 'refined', 'Unexpected exact fallback');
    return bypass.apply(this, args);
  };
  try {
    await benchmark(index);
  } finally {
    VectorQuery.prototype.bypassVectorIndex = bypass;
    await index.closeSemanticIndexes();
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

async function benchmark(index) {
  const size = 4085, dimensions = 2560, runs = 40;
  const profile = index.createSemanticIndexProfile({ name: 'bench', dimensions });
  const flat = join(root, 'flat'), repaired = join(root, 'repaired');
  let seed = 7705;
  function random() {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 4294967296;
  }
  function unit(v) {
    const scale = 1 / Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    return v.map(x => x * scale);
  }
  const vector = () => unit(Array.from({ length: dimensions }, () => random() * 2 - 1));
  const centers = Array.from({ length: 64 }, vector);
  const queries = Array.from({ length: runs + 4 }, () => {
    const ids = Array.from({ length: 3 }, () => Math.floor(random() * size));
    while (new Set(ids).size < 3) ids[Math.floor(random() * 3)] = Math.floor(random() * size);
    return { ids, vectors: [] };
  });
  process.env.MEMORIX_SEMANTIC_INDEX = 'exact';
  process.env.MEMORIX_SEMANTIC_OPTIMIZE_EVERY = '1000';
  assert.ok(await index.isSemanticIndexAvailable(), 'Install the optional LanceDB package');
  for (let batch = 0; batch < 51; batch++) {
    const rows = [];
    for (let i = Math.floor(size * batch / 51); i < Math.floor(size * (batch + 1) / 51); i++) {
      const v = unit(vector().map((x, d) => x + 0.9 * centers[i % centers.length][d]));
      for (const q of queries) {
        const position = q.ids.indexOf(i);
        if (position >= 0) q.vectors[position] = v;
      }
      rows.push({ observationId: i + 1, projectId: 'p' + (i % 2 ? 1 + Math.floor(i / 2) % 24 : 0), status: 'active', vector: v });
    }
    await index.upsertSemanticVectors(flat, profile, rows);
  }
  await index.closeSemanticIndexes();
  cpSync(flat, repaired, { recursive: true });
  process.env.MEMORIX_SEMANTIC_INDEX = 'refined';
  process.env.MEMORIX_SEMANTIC_INDEX_THRESHOLD = String(size);
  const started = performance.now();
  const ready = [];
  await index.optimizeSemanticIndexes(repaired, (name, indexed) => ready.push(indexed));
  assert.deepEqual(ready, [true]);
  console.log({ size, dimensions, runs, repairMs: performance.now() - started });
  const inputs = queries.map(({ vectors: [a, b, c] }) =>
    unit(a.map((x, i) => 0.45 * x + 0.35 * b[i] + 0.2 * c[i])));
  for (const [projectId, limit] of [[undefined, 10], ['p0', 10], ['p0', 80], ['p0', 160], ['p0', 320]]) {
    const timings = { auto: [], exact: [], refined: [] };
    let top1 = 0, overlap = 0, sameOrder = 0;
    for (const [i, v] of inputs.entries()) {
      const results = {};
      const modes = Object.keys(timings);
      for (let j = 0; j < modes.length; j++) {
        const mode = modes[(i + j) % modes.length];
        process.env.MEMORIX_SEMANTIC_INDEX = mode;
        const start = performance.now();
        const rows = await index.searchSemanticVectors({
          dataDir: mode === 'auto' ? flat : repaired, profile, vector: v, projectId, limit,
        });
        if (i >= 4) timings[mode].push(performance.now() - start);
        assert.equal(rows.length, limit);
        if (projectId) assert.ok(rows.every(row => row.projectId === projectId));
        results[mode] = rows.map(row => row.projectId + ':' + row.observationId);
      }
      if (i < 4) continue;
      const hits = new Set(results.refined);
      overlap += results.exact.filter(id => hits.has(id)).length;
      top1 += Number(results.exact[0] === results.refined[0]);
      sameOrder += Number(results.exact.join() === results.refined.join());
    }
    const times = {};
    for (const [mode, ms] of Object.entries(timings)) {
      ms.sort((a, b) => a - b);
      times[mode] = { p50: ms[Math.ceil(runs * 0.5) - 1], p95: ms[Math.ceil(runs * 0.95) - 1] };
    }
    console.log(JSON.stringify({ projectId, limit, times, top1, sameOrder, overlap, total: runs * limit }));
    if (top1 !== runs || overlap !== runs * limit || sameOrder !== runs) process.exitCode = 1;
  }
}
