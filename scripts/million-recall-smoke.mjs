// Synthetic selective-query benchmark. Never use production data or a configured model.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const operator = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));

async function run(root) {
  const cwd = join(root, 'workspace');
  const dataDir = join(root, 'data');
  const options = { cwd, encoding: 'utf8', windowsHide: true, timeout: 60_000 };
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [operator, ...args, '--json'], options));
  execFileSync('git', ['init', '--quiet', cwd], { windowsHide: true });
  const { observation } = cli('memory', 'store', '--text', 'cachemonochrome recovery',
    '--title', 'cachemonochrome restore', '--type', 'decision', '--concepts', 'recovery,interval');
  const { projectId, id } = observation;
  const db = new DatabaseSync(join(dataDir, 'memorix.db'));
  try {
    db.exec('PRAGMA journal_size_limit=16777216');
    const batch = db.prepare(`WITH RECURSIVE c(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM c WHERE i<?)
      INSERT INTO observations(entityName,type,title,narrative,projectId,createdAt)
      SELECT 'filler','decision','unrelated ' || (i+?), 'irrelevant', ?, datetime('now') FROM c`);
    for (let i = 1; i < 1_000_000; i += 10000) {
      batch.run(Math.min(10000, 1_000_000-i), i, projectId);
      if (i % 100000 === 1) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    }
    assert.equal(db.prepare('SELECT count(*) n FROM observations').get().n, 1_000_000);
  } finally { db.close(); }
  const { modules } = await import('../dist/native-memory.js');
  const runtime = await modules['memory/observations.js']();
  const { compactSearch } = await modules['compact/engine.js']();
  await runtime.initObservations(dataDir);
  const lookup = async project => (await compactSearch({
    query: 'cachemonochrome', projectId: project, automaticRecall: true, recallRoot: cwd, limit: 5,
  })).entries.map(e => e.id);
  assert.deepEqual(await lookup(projectId), [id]);
  assert.deepEqual(await lookup('other/project'), []);
  const times = [];
  for (let i = 0; i < 100; i++) {
    const start = performance.now();
    const hits = await lookup(projectId);
    times.push(performance.now() - start);
    assert.deepEqual(hits, [id]);
    assert.equal(runtime.getObservationCount(), 0);
  }
  times.sort((a,b) => a - b);
  console.log(JSON.stringify({ rows: 1_000_000, hydrated: runtime.getObservationCount(),
    samples: times.length, medianMs: times[49], p95Ms: times[94], maxRssKiB: process.resourceUsage().maxRSS }));
}

// Windows releases the runtime's cached database handles when the reader exits.
if (process.send) {
  const [root] = await once(process, 'message');
  process.disconnect();
  await run(root);
} else {
  const root = mkdtempSync(join(tmpdir(), 'memorix-scale-'));
  try {
    const env = { HOME: root, USERPROFILE: root, TMP: root, TEMP: root, TMPDIR: root,
      MEMORIX_DATA_DIR: join(root, 'data'), MEMORIX_PROJECT_ROOT: join(root, 'workspace'),
      MEMORIX_EMBEDDING: 'off', MEMORIX_ORAMA_HYDRATION_THRESHOLD: '10000', __MEMORIX_HEAP: '1' };
    for (const key of ['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const child = fork(fileURLToPath(import.meta.url), [], {
      windowsHide: true, timeout: 480_000, execArgv: ['--max-old-space-size=128'],
      env,
    });
    const closed = once(child, 'close');
    child.send(root);
    assert.equal((await closed)[0], 0);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  }
}
