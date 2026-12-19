// Exercise a resident reader across external CLI checks in a disposable large store.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  const file = join(cwd, 'cache.ts');
  execFileSync('git', ['init', '--quiet', cwd], { windowsHide: true });
  writeFileSync(file, 'export const ttl = 1;');
  const { observation } = cli('memory', 'store', '--text', 'cachemonochrome recovery',
    '--title', 'cachemonochrome restore', '--files', 'cache.ts');
  const { projectId, id } = observation;
  const database = join(dataDir, 'memorix.db');
  const db = new DatabaseSync(database);
  try {
    assert.equal(db.prepare('SELECT count(*) n FROM observations').get().n, 1);
    // Simulate the pre-review schema in this new fixture only.
    db.exec('DROP INDEX idx_evidence_card_events_kind');
    db.exec("DELETE FROM schema_migrations WHERE id='1.14-source-check-lookup'");
    db.prepare(`WITH RECURSIVE counter(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM counter WHERE i<10000)
      INSERT INTO observations(entityName,type,title,narrative,projectId,createdAt)
      SELECT 'filler','decision','unrelated '||i,'unrelated',?,datetime('now') FROM counter`).run(projectId);
    assert.equal(db.prepare('SELECT count(*) n FROM observations').get().n, 10_001);
  } finally {
    db.close();
  }

  const evidence = (action, ...args) => cli('evidence', action, '--id', String(id), ...args).result;
  const { snapshot } = evidence('check');
  assert.equal(evidence('pin', '--snapshot', snapshot).status, 'pinned');
  const { modules } = await import('../dist/native-memory.js');
  const runtime = await modules['memory/observations.js']();
  const { compactSearch } = await modules['compact/engine.js']();
  await runtime.initObservations(dataDir);
  const recall = async (expected) => {
    const { entries } = await compactSearch({
      query: 'cachemonochrome', automaticRecall: true, recallRoot: cwd, projectId, limit: 5,
    });
    assert.deepEqual(entries.map(e => e.id), expected);
    assert.equal(runtime.getObservationCount(), 0);
  };
  await recall([id]);
  writeFileSync(file, 'export const ttl = 2;');
  assert.equal(evidence('check').status, 'changed');
  await recall([]);
  writeFileSync(file, 'export const ttl = 1;');
  assert.equal(evidence('check').status, 'match');
  await recall([id]);
  const reader = new DatabaseSync(database, { readOnly: true });
  try {
    const plan = reader.prepare(`EXPLAIN QUERY PLAN SELECT id, detail FROM evidence_card_events
      WHERE card_id = ? AND project_id = ? AND kind = ? ORDER BY rowid DESC LIMIT 1`)
      .all('test', projectId, 'source-policy');
    assert.match(plan[0].detail, /idx_evidence_card_events_kind/);
    console.log(JSON.stringify({ count: 10001, hydrated: 0, states: ['recalled', 'held', 'recalled'], plan: plan[0].detail }));
  } finally {
    reader.close();
  }
}

// Windows releases the runtime's cached database handles when the reader exits.
if (process.send) {
  const [root] = await once(process, 'message');
  process.disconnect();
  await run(root);
} else {
  const root = mkdtempSync(join(tmpdir(), 'memorix-review-'));
  try {
    const child = fork(fileURLToPath(import.meta.url), [], {
      windowsHide: true, timeout: 240_000, execArgv: ['--max-old-space-size=128'],
      env: { ...process.env, HOME: root, USERPROFILE: root, MEMORIX_DATA_DIR: join(root, 'data'),
        MEMORIX_PROJECT_ROOT: join(root, 'workspace'), MEMORIX_EMBEDDING: 'off',
        MEMORIX_ORAMA_HYDRATION_THRESHOLD: '10000', __MEMORIX_HEAP: '1' },
    });
    const closed = once(child, 'close');
    child.send(root);
    assert.equal((await closed)[0], 0);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  }
}
