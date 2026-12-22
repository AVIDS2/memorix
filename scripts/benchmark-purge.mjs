// Exercise the built CLI against an isolated synthetic store, never the user's DB.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const count = Number(process.argv[2] ?? 100_000);
assert.ok(Number.isInteger(count) && count >= 1 && count <= 100_000);
const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'memorix-purge-bench-'));
const cwd = join(root, 'repo');
const data = join(root, 'data');
const dbFile = join(data, 'memorix.db');
const report = join(root, 'usage.json');
const options = {
  cwd, windowsHide: true, timeout: 900_000, encoding: 'utf8',
  env: { ...process.env, HOME: root, USERPROFILE: root, MEMORIX_DATA_DIR: data,
    MEMORIX_EMBEDDING: 'off', MEMORIX_ORAMA_HYDRATION_THRESHOLD: '1', __MEMORIX_HEAP: '1' },
};
function withDatabase(fn) {
  const db = new DatabaseSync(dbFile);
  try { return fn(db); } finally { db.close(); }
}

try {
  mkdirSync(cwd);
  execFileSync('git', ['init', '--quiet'], options);
  const seed = JSON.parse(execFileSync(process.execPath, [cli, 'memory', 'store', '--title',
    'Purge bench', '--text', 'Seed an isolated project', '--json'], options)).observation;
  withDatabase(db => {
    assert.equal(db.prepare('SELECT projectId FROM observations WHERE id = ?').get(seed.id)?.projectId, seed.projectId);
    const insert = db.prepare(`INSERT INTO observations
      (entityName, type, title, narrative, createdAt, projectId) VALUES ('bench','decision',?,?,?,?)`);
    const body = 'x'.repeat(1024);
    db.exec('BEGIN');
    for (let i = 1; i < count; i++) insert.run('Record ' + i, body, seed.createdAt, seed.projectId);
    insert.run('Foreign', body, seed.createdAt, 'control/other');
    db.exec('COMMIT');
  });
  const preload = join(root, 'usage.cjs');
  writeFileSync(preload, "process.on('exit', () => require('node:fs').writeFileSync(" +
    JSON.stringify(report) + ", JSON.stringify(process.resourceUsage())))");
  const args = ['--max-old-space-size=128', '--require', preload, cli, 'purge', '--yes', '--json'];
  const start = performance.now();
  const result = JSON.parse(execFileSync(process.execPath, args, options));
  const elapsedMs = Math.round(performance.now() - start);
  const { maxRSS } = JSON.parse(readFileSync(report, 'utf8'));
  assert.equal(result.observationsArchived, count);
  assert.equal(result.scope, seed.projectId);
  withDatabase(db => {
    assert.equal(db.prepare("SELECT count(*) AS n FROM observations WHERE projectId = ? AND status = 'archived'").get(seed.projectId).n, count);
    assert.equal(db.prepare("SELECT status FROM observations WHERE projectId = 'control/other'").get().status, 'active');
  });
  const retry = JSON.parse(execFileSync(process.execPath, args, options));
  assert.equal(retry.observationsArchived, 0);
  console.log(JSON.stringify({ count, elapsedMs, oldSpaceLimitMiB: 128, peakRssKiB: maxRSS, retryCount: 0, foreign: 'active' }));
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
