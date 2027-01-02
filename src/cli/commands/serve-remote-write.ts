import { defineCommand } from 'citty';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod/v4';
import { resolveGitRemoteIdentity } from '../../project/remote-identity.js';
import { projectMutation, writeBinding } from '../../remote/write-contract.js';
import {
  acknowledgeProjectWrite, applyProjectWrite, prepareProjectWrite, retireProjectWrites, WriteConflict, WriteRetired,
} from '../../server/project-write.js';
import { getCliInvocation } from '../invocation.js';
import { parseTcpPort } from '../port.js';
import { parseJsonBody } from './serve-http.js';

const load = createRequire(import.meta.url);
const envelope = z.strictObject({ binding: writeBinding, operation: projectMutation });

// Require administrator-prepared, standalone rollback-journal databases.
// A grant read lock must prevent a concurrent revoke from committing during the write.
function open(file: string, readOnly: boolean) {
  if (!lstatSync(file).isFile()) throw new Error('Expected a prepared SQLite file');
  const header = Buffer.alloc(2);
  const fd = openSync(file, 'r');
  try {
    if (readSync(fd, header, 0, 2, 18) !== 2 || header[0] !== 1 || header[1] !== 1) {
      throw new Error('Expected rollback journal mode');
    }
  } finally { closeSync(fd); }
  const { DatabaseSync } = load('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly });
  try {
    db.exec('PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON');
    db.exec(readOnly ? 'PRAGMA query_only=ON; BEGIN' : 'PRAGMA synchronous=FULL');
    return db;
  } catch (error) { db.close(); throw error; }
}

// The dedicated database and its schema must remain under administrator control.
function validateVectorMode(db: DatabaseSync, dataDir: string) {
  const hasSync = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='remote_vector_sync'").get();
  if (process.env.MEMORIX_REMOTE_VECTOR_SYNC !== '1') {
    if (hasSync || existsSync(join(dataDir, 'semantic-index'))) {
      throw new Error('Writer requires an unindexed store unless vector sync is explicitly enabled');
    }
    return;
  }
  if (!hasSync) throw new Error('Missing remote vector sync schema');
  const sync = db.prepare('SELECT model, dimensions, generation FROM remote_vector_sync WHERE singleton=1').get();
  if (!sync || typeof sync.model !== 'string' || !sync.model.trim() ||
      typeof sync.dimensions !== 'number' || !Number.isSafeInteger(sync.dimensions) || sync.dimensions <= 0 ||
      typeof sync.generation !== 'number' || !Number.isSafeInteger(sync.generation) || sync.generation < 0) {
    throw new Error('Invalid remote vector sync metadata');
  }
  db.prepare('SELECT project_id, observation_id, token, phase, vector FROM remote_vector_dirty LIMIT 0');
  const triggers = db.prepare(`SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='observations'
    AND name IN ('remote_vector_insert', 'remote_vector_update', 'remote_vector_delete')`).all();
  if (triggers.length !== 3) throw new Error('Missing remote vector sync triggers');
}

function withWriteGrant<T>(
  accessDir: string, token: string, origin: string, run: (grant: z.infer<typeof writeBinding>, deviceId: string) => T,
): T | undefined {
  const devices = open(join(accessDir, 'remote-devices.sqlite'), true);
  try {
    const rows = devices.prepare(`SELECT d.account_id, d.device_id, g.project_id FROM devices d
      JOIN grants g ON d.account_id=g.account_id AND d.device_id=g.device_id
      WHERE d.digest=? AND g.origin=? AND g.access='write' LIMIT 2`)
      .all(createHash('sha256').update(token).digest('hex'), origin);
    if (rows.length !== 1) return;
    const { account_id: accountId, project_id: projectId } = rows[0];
    const grant = writeBinding.parse({ accountId, projectId, origin, mode: 'write' });
    const registry = open(join(accessDir, 'remote-projects.sqlite'), true);
    try {
      const matches = registry.prepare('SELECT * FROM projects WHERE origin=? OR project_id=? LIMIT 2')
        .all(origin, grant.projectId);
      if (matches.length !== 1 || matches[0].account_id !== accountId ||
          matches[0].project_id !== projectId || matches[0].origin !== origin) return;
      return run(grant, z.string().min(1).parse(rows[0].device_id));
    } finally { registry.close(); }
  } finally { devices.close(); }
}

function respond(res: ServerResponse, status: number, result: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(result));
}

async function handle(req: IncomingMessage, res: ServerResponse, accessDir: string, dataDir: string) {
  const headers = req.headersDistinct;
  const deny = () => respond(res, 403, { error: 'Access denied' });
  if (headers.host?.length !== 1 || !/^127\.0\.0\.1(?::\d{1,5})?$/.test(req.headers.host ?? '') ||
      headers.origin || headers['mcp-project-root'] || headers['mcp-project-handle']) return deny();
  if (req.method === 'GET' && req.url === '/health') return respond(res, 200, { mode: 'remote-write', recovery: 'server-v1' });
  if (req.method !== 'POST' || !['/v1/bind', '/v1/operations', '/v1/prepare', '/v1/commit', '/v1/ack'].includes(req.url ?? '')) {
    return respond(res, 404, { error: 'Unknown endpoint' });
  }
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.headers.authorization ?? '')?.[1];
  const origins = headers['mcp-project-origin'];
  if (headers.authorization?.length !== 1 || !token || origins?.length !== 1 ||
      resolveGitRemoteIdentity(origins[0])?.origin !== origins[0]) return deny();
  const raw = await parseJsonBody(req, 256 * 1024);
  const input = req.url === '/v1/bind' ? undefined : req.url === '/v1/ack'
    ? z.strictObject({ binding: writeBinding, operationId: z.uuid() }).parse(raw) : envelope.parse(raw);
  if (!input) z.strictObject({}).parse(raw);

  // No await between the authority check and COMMIT, including when returning a replay.
  const result = withWriteGrant(accessDir, token, origins[0], (binding, deviceId) => {
    if (!input) return { binding };
    if (input.binding.origin !== binding.origin || input.binding.accountId !== binding.accountId ||
        input.binding.projectId !== binding.projectId) return;
    const db = open(join(dataDir, 'memorix.db'), false);
    try {
      validateVectorMode(db, dataDir);
      if ('operationId' in input) return { binding, ...acknowledgeProjectWrite(db, binding, deviceId, input.operationId) };
      if (req.url === '/v1/prepare') return { binding, ...prepareProjectWrite(db, binding, deviceId, input.operation) };
      return { binding, ...applyProjectWrite(db, binding, input.operation, req.url === '/v1/commit' ? deviceId : undefined) };
    } finally { db.close(); }
  });
  if (!result) return deny();
  respond(res, 200, result);
}

export default defineCommand({
  meta: { name: 'serve-remote-write', description: 'Loopback-only writer for an isolated project database' },
  args: {
    port: { type: 'string', description: 'Dedicated loopback port' },
    'retire-before': { type: 'string', description: 'Preview one batch older than this UTC timestamp and exit' },
    'apply-retirement': { type: 'boolean', description: 'Apply the specified retirement batch and exit' },
  },
  run: async ({ args }) => {
    const cutoff = args['retire-before'];
    if (args['apply-retirement'] && !cutoff) throw new Error('Retirement requires --retire-before');
    if (cutoff != null && (!z.iso.datetime().safeParse(cutoff).success || args.port != null)) {
      throw new Error('Specify a UTC retirement cutoff without a listener port');
    }
    const port = parseTcpPort(args.port, 3212);
    const dataDir = process.env.MEMORIX_REMOTE_WRITE_DIR;
    const accessDir = process.env.MEMORIX_REMOTE_ACCESS_DIR;
    const { actorId, projectRoot } = getCliInvocation();
    if (actorId || projectRoot || !dataDir || !accessDir || !isAbsolute(dataDir) || !isAbsolute(accessDir) ||
        realpathSync(dataDir) === realpathSync(accessDir)) {
      throw new Error('Set separate absolute remote write and access directories.');
    }
    for (const file of ['remote-devices.sqlite', 'remote-projects.sqlite']) open(join(accessDir, file), true).close();
    const db: DatabaseSync = open(join(dataDir, 'memorix.db'), false);
    try {
      validateVectorMode(db, dataDir);
      db.prepare('SELECT id, projectId, writeGeneration FROM observations LIMIT 0');
      if (cutoff != null) {
        const result = retireProjectWrites(db, { before: Date.parse(cutoff), apply: args['apply-retirement'] === true });
        console.log(JSON.stringify(result));
        return;
      }
    } finally { db.close(); }
    const server = createServer((req, res) => {
      void handle(req, res, accessDir, dataDir).catch(error => {
        if (error instanceof WriteRetired) return respond(res, 410, { error: 'Write retired' });
        if (error instanceof WriteConflict) return respond(res, 409, { error: 'Write conflict' });
        if (error instanceof z.ZodError || error instanceof SyntaxError || error?.statusCode === 413) {
          return respond(res, error?.statusCode === 413 ? 413 : 400, { error: 'Invalid write' });
        }
        respond(res, 503, { error: 'Write service unavailable' });
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    process.once('SIGTERM', () => server.close());
    process.once('SIGINT', () => server.close());
    console.error('[memorix] Project writer listening on loopback port ' + port);
  },
});
