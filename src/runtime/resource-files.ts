import { lstatSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const DAY = 86_400_000;
const marker = '.memorix-test-owner-v1';
const testName = /^mx-test-[a-zA-Z0-9]{6}$/;

export function ownTestRun(run: string) {
  writeFileSync(join(run, marker), JSON.stringify({
    owner: 'memorix-vitest', name: basename(run), pid: process.pid, created: Date.now(),
  }), { flag: 'wx', mode: 0o600 });
}

function gone(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

// Never walk a volume or the user's home looking for matching names. Only
// the designated test parent can contain a run that we own.
export function staleRuns(root: string, clean = false, now = Date.now()) {
  const result = { eligible: 0, removed: 0, failed: 0 };
  let parent: string;
  let names: string[];
  try {
    parent = realpathSync(root);
    if (dirname(parent) === parent || lstatSync(root).isSymbolicLink()) return result;
    names = readdirSync(parent);
  } catch { return result; }
  for (const name of names) {
    if (!testName.test(name)) continue;
    const dir = join(parent, name);
    const stamp = join(dir, marker);
    try {
      const entry = lstatSync(dir);
      if (!entry.isDirectory() || entry.isSymbolicLink() || realpathSync(dir) !== dir) continue;
      const info = lstatSync(stamp);
      if (!info.isFile() || info.size > 512 || info.nlink !== 1 || info.uid !== entry.uid) continue;
      if (process.getuid && info.uid !== process.getuid()) continue;
      const proof = JSON.parse(readFileSync(stamp, 'utf8'));
      if (proof.name !== name || proof.owner !== 'memorix-vitest' || !Number.isSafeInteger(proof.created)
          || now - Math.max(proof.created, entry.mtimeMs, info.mtimeMs) < 2 * DAY || !gone(proof.pid)) continue;
      result.eligible++;
      if (clean) {
        const check = lstatSync(dir);
        if (check.ino !== entry.ino || check.dev !== entry.dev || realpathSync(dir) !== dir) continue;
        try { rmSync(dir, { recursive: true, maxRetries: 2 }); result.removed++; }
        catch { result.failed++; }
      }
    } catch { /* unmarked, untrusted or already gone */ }
  }
  return result;
}

export function fileBytes(path: string): number {
  try {
    const s = lstatSync(path);
    return s.isFile() ? s.size : 0;
  } catch { return 0; }
}

export function diskUsage(home: string, data: string) {
  const read = (name: string) => fileBytes(join(data, name));
  const log = (name: string) => fileBytes(join(home, '.memorix', name));
  const embeddingBytes = read('.embedding-api-cache.jsonl') + read('.embedding-cache.json')
    + read('.embedding-api-cache.json') + read('.embedding-dims-cache.json')
    + read('.embedding-api-cache-meta.json') + read('.embedding-api-cache-stat.json');
  return {
    databaseBytes: read('memorix.db'), walBytes: read('memorix.db-wal'), shmBytes: read('memorix.db-shm'),
    embeddingBytes, apiCacheBytes: read('.embedding-api-cache.jsonl'), localCacheBytes: read('.embedding-cache.json'),
    logBytes: log('background.log') + log('background.log.prev') +
      log('background.log.stdout') + log('background.log.native'),
  };
}

// Walk explicitly selected installation/derived directories only on demand.
export async function treeBytes(root: string): Promise<{ bytes: number; incomplete: boolean }> {
  const { opendir, lstat } = await import('node:fs/promises');
  const pending = [root];
  let bytes = 0;
  let incomplete = false;
  while (pending.length) {
    const dir = pending.pop()!;
    try {
      if (!(await lstat(dir)).isDirectory()) { incomplete = true; continue; }
      for await (const item of await opendir(dir)) {
        const file = join(dir, item.name);
        if (item.isDirectory()) pending.push(file);
        else if (item.isFile()) bytes += fileBytes(file);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') incomplete = true;
    }
  }
  return { bytes, incomplete };
}

// Only the retired generation is eligible. Never open, compact or remove
// a database, an active log, a user export, or a potentially unique index.
export function retiredLog(home: string, clean = false, now = Date.now()) {
  const dir = join(home, '.memorix');
  const prev = join(dir, 'background.log.prev');
  try {
    const file = lstatSync(prev);
    if (file.isFile() && file.nlink === 1 && !lstatSync(dir).isSymbolicLink() && now - file.mtimeMs > 30 * DAY) {
      if (clean) unlinkSync(prev);
      return { bytes: file.size, removed: clean };
    }
  } catch { /* absent, in use or inaccessible */ }
  return { bytes: 0, removed: false };
}
