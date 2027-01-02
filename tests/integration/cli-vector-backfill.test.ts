import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';

const exec = promisify(execFile);
const cli = path.resolve('dist/cli/index.js');
const runner = path.resolve('dist/vector-backfill-runner.js');

// CI builds both entries before testing. LanceDB has no macOS x64 binary.
it.skipIf((process.platform === 'darwin' && process.arch === 'x64') || (!process.env.CI && !existsSync(cli)))(
  'persists deferred CLI writes and retrieves them by vector in a fresh process',
  async () => {
    expect(existsSync(cli) && existsSync(runner), 'Build the CLI and vector worker first').toBe(true);
    const root = await mkdtemp(path.join(tmpdir(), 'memorix-cli-vector-'));
    const data = path.join(root, 'data');
    const queries = ['船只在哪里停靠？', '冬天能看见哪个星座？'];
    const requests: string[] = [];
    let release!: () => void;
    const parentExited = new Promise<void>(resolve => { release = resolve; });
    const server = createServer(async (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url !== '/v1/embeddings') {
        res.end('{}');
        return;
      }
      let body = '';
      for await (const chunk of req) body += chunk;
      const { input } = JSON.parse(body);
      const texts: string[] = Array.isArray(input) ? input : [input];
      requests.push(...texts);
      // The first store must return without waiting for its embedding.
      if (texts.some(text => text.includes('Harbor guide'))) await parentExited;
      const vectors = texts.map((text, index) => {
        const embedding = Array(384).fill(0);
        embedding[text.includes('Harbor') || text.includes(queries[0]) ? 0 : 1] = 1;
        return { index, embedding };
      });
      res.end(JSON.stringify({ data: vectors }));
    });

    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test endpoint');
      const env = {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
        TMPDIR: root, TMP: root, TEMP: root, __MEMORIX_HEAP: '1',
        MEMORIX_DATA_DIR: data, MEMORIX_SQLITE_DRIVER: 'node',
        MEMORIX_EMBEDDING: 'api', MEMORIX_EMBEDDING_API_KEY: 'fixture',
        MEMORIX_EMBEDDING_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
        MEMORIX_EMBEDDING_MODEL: 'fixture', MEMORIX_EMBEDDING_DIMENSIONS: '384',
        MEMORIX_SEMANTIC_INDEX: 'lancedb', MEMORIX_RETRIEVAL_CJK: 'vector',
      };
      const cwd = path.join(root, 'fixture');
      await mkdir(cwd);
      // Full-suite contention can slow cold CLI imports. The first request still
      // blocks on parentExited, so a synchronous embedding always times out.
      const options = { cwd, env, windowsHide: true, timeout: 30_000 };
      await exec('git', ['init', '-q'], options);
      const memory = async (...args: string[]) => {
        const { stdout } = await exec(process.execPath, [cli, 'memory', ...args, '--json'], options);
        return JSON.parse(stdout);
      };

      const otherRoot = path.join(root, 'other');
      await mkdir(otherRoot);
      await exec('git', ['init', '-q'], { ...options, cwd: otherRoot });
      let otherId = '';
      const lock = path.join(data, '.memorix-vector-backfill.lock');
      const otherJobs = () => {
        const db = new DatabaseSync(path.join(data, 'memorix.db'), { readOnly: true });
        try {
          db.exec('PRAGMA busy_timeout = 5000');
          return db.prepare(`SELECT status, attempts, run_after FROM maintenance_jobs
            WHERE kind = 'vector-backfill' AND project_id = ?`).all(otherId);
        } finally {
          db.close();
        }
      };
      const { connect } = await import('@lancedb/lancedb');
      const expected: Array<{ project_id: string; observation_id: number }> = [];
      for (const [title, text] of [['Harbor guide', 'Moor at pier seven.'], ['Orion atlas', 'Look for the winter stars.']]) {
        const { project, observation } = await memory('store', '--title', title, '--text', text);
        if (!otherId) {
          // Hold A's provider call after its parent exits. B must yield the shared lock.
          await vi.waitFor(() => expect(requests.some(t => t.includes(title))).toBe(true), { timeout: 15_000 });
          expect(existsSync(lock)).toBe(true);
          const { stdout } = await exec(process.execPath, [
            cli, 'memory', 'store', '--title', 'Orchard ledger', '--text', 'Apple harvest.', '--json',
          ], { ...options, cwd: otherRoot });
          otherId = JSON.parse(stdout).project.id;
          expect(otherId).not.toBe(project.id);
          expect(otherJobs()).toEqual([{ status: 'pending', attempts: 0, run_after: expect.any(Number) }]);
        }
        release();
        expected.push({ project_id: project.id, observation_id: observation.id });
        await vi.waitFor(() => {
          expect(requests.some(value => value.includes(title))).toBe(true);
          expect(existsSync(path.join(data, '.memorix-vector-backfill.lock'))).toBe(false);
        }, { timeout: 15_000, interval: 100 });

        expect(requests.filter(t => t.includes('Orchard ledger'))).toHaveLength(0);
        expect(otherJobs()).toEqual([{ status: 'pending', attempts: 0, run_after: expect.any(Number) }]);
        expect(Number(otherJobs()[0].run_after)).toBeLessThanOrEqual(Date.now());
        const db = new DatabaseSync(path.join(data, 'memorix.db'), { readOnly: true });
        try {
          // The worker can still be closing its WAL connection after releasing
          // the job lock. Use the same bounded busy wait as the production store.
          db.exec('PRAGMA busy_timeout = 5000');
          const jobs = db.prepare(`
            SELECT status, attempts, last_error FROM maintenance_jobs
            WHERE kind = 'vector-backfill' AND project_id = ?
          `).all(project.id);
          expect(jobs.length).toBeGreaterThan(0);
          for (const job of jobs) {
            expect(job.status, String(job.last_error)).toBe('completed');
            expect(job.attempts).toBeGreaterThan(0);
          }
        } finally {
          db.close();
        }
        const connection = await connect(path.join(data, 'semantic-index'));
        try {
          const names = await connection.tableNames();
          expect(names).toHaveLength(1);
          const table = await connection.openTable(names[0]);
          try {
            const rows = await table.query().select(['project_id', 'observation_id']).toArray();
            expect(rows.map(row => row.toJSON())).toEqual(expect.arrayContaining(expected));
            expect(rows).toHaveLength(expected.length);
          } finally {
            table.close();
          }
        } finally {
          connection.close();
        }
      }

      // A later maintenance wake for B needs no additional write.
      await exec(process.execPath, [runner], {
        ...options, cwd: otherRoot,
        env: { ...env, MEMORIX_VECTOR_BACKFILL_REQUEST: JSON.stringify({
          projectId: otherId, projectRoot: otherRoot, dataDir: data,
        }) },
      });
      expect(requests.filter(t => t.includes('Orchard ledger'))).toHaveLength(1);
      expect(otherJobs()).toMatchObject([{ status: 'completed' }]);

      // Neither question shares terms with the documents. A fixed ordering
      // or lexical fallback cannot satisfy both queries.
      for (const [i, query] of queries.entries()) {
        const { entries, retrieval } = await memory('search', '--query', query);
        expect(requests.some(value => value.includes(query))).toBe(true);
        expect(retrieval).toMatchObject({ mode: 'vector', fallbackUsed: false });
        expect(entries[0]).toMatchObject({
          id: expected[i].observation_id,
          projectId: expected[i].project_id,
          matchedFields: expect.arrayContaining(['vector']),
        });
      }
    } finally {
      release();
      server.close();
      server.closeAllConnections();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  },
  150_000,
);
