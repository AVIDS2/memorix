import { timingSafeEqual } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';

const NAMESPACE = 'user-example';
const TOKEN = 'synthetic-writer-'.repeat(3);

interface Row { device_id: string; sequence: number; payload: string }
let worker: { fetch(request: Request, env: object): Promise<Response> };

beforeAll(async () => {
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: unknown };
  subtle.timingSafeEqual ??= (a: ArrayBuffer, b: ArrayBuffer) => timingSafeEqual(Buffer.from(a), Buffer.from(b));
  worker = (await import(new URL('../../deploy/cloudflare-sync/worker.mjs', import.meta.url).href)).default;
});

async function pull(rows: Row[], limit = 100): Promise<Response> {
  const statement = {
    bind: () => statement,
    run: async () => ({ meta: { changes: 1 } }),
    all: async () => ({ results: rows }),
  };
  return worker.fetch(new Request('http://127.0.0.1/v1/pull', {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ namespace: NAMESPACE, since: {}, limit }),
  }), { SYNC_NAMESPACE: NAMESPACE, SYNC_TOKEN: TOKEN, DB: {
    prepare: () => statement,
    batch: async () => [{ results: [] }, await statement.all()],
  } });
}

const row = (sequence: number): Row => ({
  device_id: 'example-device', sequence,
  payload: JSON.stringify({ sequence, title: 'Quotes " and \\ and\nlines', text: 'é 漢字 😀 \u2028 \ud800', 2: 'b', 1: 'a' }),
});

describe('Cloudflare Worker pull', () => {
  it('sends stored payloads without parsing them', async () => {
    const response = await pull([{ ...row(1), payload: '{ "stored": 1.0 }' }]);
    expect(await response.text()).toBe('{"batches":[{ "stored": 1.0 }],"hasMore":false}');
  });

  it.each([0, 1, 8, 9])('answers %i stored batches with the same bytes as a serialized page', async (count) => {
    const rows = Array.from({ length: count }, (_, index) => row(index + 1));
    const response = await pull(rows);
    const hasMore = count > 8;
    const expected = Response.json({
      batches: rows.slice(0, 8).map((item) => JSON.parse(item.payload)), hasMore,
      nextPageToken: hasMore
        ? Buffer.from(JSON.stringify({ deviceId: 'example-device', sequence: 8 })).toString('base64url') : undefined,
    });
    expect(response.headers.get('content-type')).toBe(expected.headers.get('content-type'));
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from(await expected.arrayBuffer()));
  });
});
