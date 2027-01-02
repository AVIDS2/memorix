import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';

import { createDatabase, loadSqlite } from '../../src/store/bun-sqlite-compat.js';

const relay = new URL('../../deploy/cloudflare-sync/', import.meta.url);
export const WRITE_TOKEN = 'synthetic-writer-'.repeat(3);
export const READ_TOKEN = 'synthetic-reader-'.repeat(3);

/** The D1 calls the Worker uses, on an in-memory SQLite database. */
function d1(db: any) {
  const statement = (sql: string, values: unknown[] = []) => {
    const execute = () => {
      const prepared = db.prepare(sql);
      const args = values.length > 0 ? [Object.fromEntries(values.map((value, index) => [index + 1, value]))] : [];
      if (/^\s*(SELECT|WITH(?![\s\S]*(INSERT INTO|DELETE FROM)))|RETURNING/.test(sql)) {
        return { results: prepared.all(...args), meta: { changes: 0 } };
      }
      return { results: [], meta: { changes: Number(prepared.run(...args).changes) } };
    };
    return {
      execute,
      bind: (...next: unknown[]) => statement(sql, next),
      run: async () => execute(),
      all: async () => execute(),
      first: async (column?: string) => {
        const row = execute().results[0];
        return row === undefined ? null : column ? row[column] : row;
      },
    };
  };
  return {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: Array<{ execute(): unknown }>) => db.transaction(() => statements.map((item) => item.execute()))(),
  };
}

/** Serves the repository's Worker on loopback. */
export async function startWorker(namespace: string, schema?: string) {
  loadSqlite();
  const db = createDatabase(':memory:');
  db.exec(schema ?? await readFile(new URL('schema.sql', relay), 'utf8'));
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: unknown };
  subtle.timingSafeEqual ??= (a: ArrayBuffer, b: ArrayBuffer) => timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const { default: worker } = await import(new URL('worker.mjs', relay).href);
  const env = { DB: d1(db), SYNC_NAMESPACE: namespace, SYNC_TOKEN: WRITE_TOKEN, SYNC_READ_TOKEN: READ_TOKEN };
  const requests: string[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    requests.push(request.url ?? '');
    const result: Response = await worker.fetch(new Request(`http://127.0.0.1${request.url}`, {
      method: request.method, headers: request.headers as Record<string, string>, body: Buffer.concat(chunks),
    }), env);
    response.writeHead(result.status, Object.fromEntries(result.headers));
    response.end(Buffer.from(await result.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    db, requests,
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      db.close();
    },
  };
}
