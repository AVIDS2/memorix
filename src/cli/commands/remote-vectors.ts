import { closeSync, existsSync, lstatSync, openSync, readSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  closeSemanticIndexes, createSemanticIndexProfile, deleteSemanticVector, getSemanticIndexStats,
  isSemanticIndexAvailable, publishSemanticChange, semanticIndexEnabled,
} from '../../search/semantic-index.js';
import { checkVectorSync, initializeVectorSync, processVectorChange } from '../../server/remote-vector-sync.js';
import { acquireLock, releaseLock } from '../../store/file-lock.js';

function positive(value: unknown, max: number, name: string) {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || Number(value) > max) {
    throw new Error('Expected ' + name + ' between 1 and ' + max);
  }
  return Number(value);
}

function openStore(dir: string) {
  const file = join(dir, 'memorix.db');
  if (!lstatSync(file).isFile()) throw new Error('Expected a dedicated SQLite file');
  const fd = openSync(file, 'r');
  try {
    const bytes = Buffer.alloc(2);
    if (readSync(fd, bytes, 0, 2, 18) !== 2 || bytes[0] !== 1 || bytes[1] !== 1) {
      throw new Error('Expected a prepared rollback-journal database');
    }
  } finally { closeSync(fd); }
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF');
  return db;
}

export async function runRemoteVectors(args: Record<string, unknown>) {
  const env = process.env;
  const dir = env.MEMORIX_REMOTE_WRITE_DIR;
  const model = env.MEMORIX_REMOTE_EMBED_MODEL;
  if (env.MEMORIX_REMOTE_VECTOR_SYNC !== '1' || !dir || !isAbsolute(dir) || !model?.trim() || model !== model.trim()) {
    throw new Error('Remote vector sync requires explicit enablement, an absolute writer directory and a model');
  }
  const dimensions = positive(env.MEMORIX_REMOTE_EMBED_DIMENSIONS, 65536, 'dimensions');
  const profile = createSemanticIndexProfile({ name: 'api-' + model.replace(/\//g, '-'), dimensions });
  const root = join(dir, 'semantic-index');
  if (existsSync(root) && !lstatSync(root).isDirectory()) throw new Error('Expected a local index directory');
  const db = openStore(dir);
  try {
    if (args.initialize) {
      if (args['project-id'] || args['max-changes'] || args['watch-seconds'] || args['retry-id']) {
        throw new Error('Initialize separately from draining changes');
      }
      const existing = existsSync(root);
      if (existing && (!args['adopt-existing'] || !await getSemanticIndexStats(dir, profile))) {
        throw new Error('Adopting a matching, consistent vector snapshot requires --adopt-existing');
      }
      initializeVectorSync(db, model, dimensions);
      return { initialized: true, adopted: existing, embeddingRequests: 0 };
    }
    const project = args['project-id'];
    if (args['adopt-existing'] || typeof project !== 'string' || !project.trim()) throw new Error('Specify one project ID');
    const limit = positive(args['max-changes'], 100, '--max-changes');
    const seconds = args['watch-seconds'] == null ? 0 : positive(args['watch-seconds'], 600, '--watch-seconds');
    const retry = args['retry-id'] == null ? undefined : positive(args['retry-id'], Number.MAX_SAFE_INTEGER, '--retry-id');
    if (retry !== undefined && (limit !== 1 || seconds)) throw new Error('Retry one ID separately with --max-changes 1');
    const url = env.MEMORIX_REMOTE_EMBED_URL;
    const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/v1\/embeddings$/.exec(url ?? '')?.[1];
    if (!url || !port || Number(port) > 65535) throw new Error('A dedicated loopback embedding endpoint is required');
    checkVectorSync(db, model, dimensions);
    if (!semanticIndexEnabled() || !await isSemanticIndexAvailable()) throw new Error('LanceDB is required for publication');
    const result = { published: 0, removed: 0, superseded: 0, embeddingRequests: 0, pending: 0, uncertain: 0 };
    const lock = join(dir, '.remote-vector-publish.lock');
    const available = db.prepare("SELECT 1 FROM remote_vector_dirty WHERE project_id=? AND phase!='sending' LIMIT 1");
    const deadline = Date.now() + seconds * 1000;
    let attempts = 0;
    while (attempts < limit) {
      if (retry === undefined && !available.get(project)) {
        if (Date.now() >= deadline) break;
        await delay(200);
        continue;
      }
      await acquireLock(lock);
      try {
        const state = await processVectorChange(db, project, {
          async embed(input) {
            result.embeddingRequests++;
            const response = await fetch(url, {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ model, dimensions, input }), redirect: 'error', signal: AbortSignal.timeout(5000),
            });
            if (!response.ok) throw new Error('Remote embedding failed. Review uncertain changes before retrying.');
            const body = await response.json() as { model?: string; data?: { embedding?: number[] }[] };
            if (body.model !== model || !Array.isArray(body.data) || body.data.length !== 1 || !body.data[0]?.embedding) {
              throw new Error('Invalid remote embedding response');
            }
            return body.data[0].embedding;
          },
          async publish(observationId, vector) {
            if (!vector) return deleteSemanticVector(dir, profile, observationId, project);
            await publishSemanticChange(dir, profile, {
              projectId: project, observationId, status: 'active', visibility: 'project', vector,
            });
          },
        }, retry);
        if (state !== 'idle') {
          result[state]++;
          attempts++;
        }
      } finally { await releaseLock(lock); }
      if (seconds && Date.now() >= deadline) break;
    }
    const counts = db.prepare(`SELECT count(*) AS pending, count(*) FILTER (WHERE phase='sending') AS uncertain
      FROM remote_vector_dirty WHERE project_id=?`).get(project);
    result.pending = Number(counts?.pending);
    result.uncertain = Number(counts?.uncertain);
    return result;
  } finally {
    db.close();
    await closeSemanticIndexes();
  }
}
