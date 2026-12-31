import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const modulePath = process.argv[2];
if (!modulePath) throw new Error('Pass the path to a local Miniflare package');
const { Miniflare } = createRequire(import.meta.url)(resolve(modulePath));
const schema = await readFile(new URL('schema.sql', import.meta.url), 'utf8');
const writer = 'synthetic-writer-'.repeat(3);
const reader = 'synthetic-reader-'.repeat(3);
const namespace = 'user-example';
const batch = (sequence, deviceId = 'example-device') => ({
  formatVersion: 3, namespace, projectId: '__user__', deviceId, sequence,
  producedAt: '2026-01-01T00:00:00.000Z',
  entries: [{ syncKey: 'example-row', kind: 'tombstone', contentHash: '', version: { revision: sequence, writer: deviceId } }],
});

const mf = new Miniflare({ workers: [{
  name: 'relay',
  modules: true,
  scriptPath: fileURLToPath(new URL('worker.mjs', import.meta.url)),
  compatibilityDate: '2026-07-01',
  d1Databases: ['DB'],
  bindings: {
    SYNC_NAMESPACE: namespace, SYNC_TOKEN: writer, SYNC_READ_TOKEN: reader,
    SYNC_DAILY_REQUESTS: '100', SYNC_MONTHLY_REQUESTS: '1000',
  },
}] });

try {
  const db = await mf.getD1Database('DB');
  const setup = schema.split(/;\s*(?:\r?\n|$)/).reduce((items, current) => {
    if (items.at(-1)?.includes('BEGIN') && !items.at(-1).endsWith('END')) items[items.length - 1] += `;\n${current}`;
    else if (current.trim()) items.push(current.trim());
    return items;
  }, []);
  await db.batch(setup.map((sql) => db.prepare(sql)));
  async function call(route, body, token = writer, expected = 200) {
    const result = await mf.dispatchFetch(`http://localhost/v1/${route}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ namespace, ...body }),
    });
    const data = await result.json();
    assert.equal(result.status, expected, `${route}: ${JSON.stringify(data)}`);
    return data;
  }
  await call('pull', { since: {}, limit: 8 }, 'not-authorized', 401);
  await call('pull', { namespace: 'user-other', since: {}, limit: 8 }, writer, 400);
  await call('push', { batch: batch(1) }, reader, 401);
  for (let seq = 1; seq <= 10; seq++) await call('push', { batch: batch(seq) });
  await call('push', { batch: batch(1) });
  await call('push', { batch: { ...batch(1), projectId: 'different' } }, writer, 409);
  const first = await call('pull', { since: {}, limit: 100 }, reader);
  assert.deepEqual(first.batches.map((row) => row.sequence), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(first.hasMore, true);
  await call('push', { batch: batch(11) });
  const after = JSON.parse(Buffer.from(first.nextPageToken, 'base64url').toString());
  const tail = await call('pull', { since: {}, limit: 100, after }, reader);
  assert.deepEqual(tail.batches.map((row) => row.sequence), [9, 10, 11]);
  assert.equal(tail.hasMore, false);
  const next = await call('pull', { since: { 'example-device': 10 }, limit: 100 }, reader);
  assert.deepEqual(next.batches.map((row) => row.sequence), [11]);
  await call('compact', { through: { 'example-device': 8 }, dryRun: false }, reader, 401);
  assert.deepEqual(await call('compact', { through: { 'example-device': 8 }, dryRun: true }), { candidates: 8, deleted: 0 });
  assert.deepEqual(await call('compact', { through: { 'example-device': 8 }, dryRun: false }), { candidates: 8, deleted: 8 });
  assert.equal(await db.prepare('SELECT batches FROM sync_storage WHERE id=1').first('batches'), 3);

  // A database from before acknowledged cleanup keeps syncing; only cleanup is refused.
  await db.batch(['sync_devices', 'sync_compacted'].map((table) => db.prepare(`DROP TABLE ${table}`)));
  await call('push', { batch: batch(11) });
  await call('push', { batch: { ...batch(11), projectId: 'different' } }, writer, 409);
  assert.deepEqual((await call('pull', { since: {}, limit: 2 }, reader)).batches.map((row) => row.sequence), [9, 10]);
  for (const [route, body] of [
    ['pull', { since: {}, limit: 8, device: { deviceId: 'example-device', applied: {}, sequence: 11, record: true } }],
    ['cleanup', { through: { 'example-device': 9 }, dryRun: false }], ['devices', {}], ['retire', { deviceId: 'example-device' }],
  ]) assert.equal((await call(route, body, writer, 501)).code, 'cleanup-schema');
  await db.batch(setup.map((sql) => db.prepare(sql)));
  assert.equal(await db.prepare('SELECT batches FROM sync_storage WHERE id=1').first('batches'), 3);

  // Acknowledged cleanup: nothing goes until every device has applied it.
  const join = (deviceId, seq, applied, token = writer, expected = 200) => call('pull', {
    since: applied, limit: 8, device: { deviceId, applied, sequence: seq, record: true },
  }, token, expected);
  const acknowledged = (through, dryRun = false) => call('cleanup', { through, dryRun });
  assert.equal((await join('example-device', 11, { 'example-device': 11 })).acknowledged, true);
  assert.deepEqual(await acknowledged({ 'example-device': 10 }), { candidates: 0, deleted: 0 });
  assert.equal((await join('example-reader', 0, { 'example-device': 9 }, reader)).acknowledged, true);
  assert.deepEqual(await acknowledged({ 'example-device': 10 }), { candidates: 0, deleted: 0 });
  assert.deepEqual(await acknowledged({ 'example-device': 9 }, true), { candidates: 1, deleted: 0 });
  assert.deepEqual((await Promise.all([1, 2, 3].map(() => acknowledged({ 'example-device': 9 })))).map((row) => row.deleted).sort(), [0, 0, 1]);
  const state = await call('devices', {});
  assert.deepEqual(state.origins, [{ deviceId: 'example-device', first: 10, last: 11, compactedThrough: 9 }]);
  assert.deepEqual(state.devices.map((row) => row.deviceId), ['example-device', 'example-reader']);
  await call('devices', {}, reader, 401);
  // A device that still needs removed events is stopped, with or without joining.
  assert.equal((await call('pull', { since: {}, limit: 8 })).batches[0].formatVersion, 0);
  assert.equal((await join('example-late', 0, {})).batches[0].formatVersion, 0);
  assert.equal((await call('devices', {})).devices.length, 2);
  await join('example-device', 5, { 'example-device': 11 }, writer, 409);
  await call('push', { batch: batch(9) }, writer, 409);
  await call('retire', { deviceId: 'example-reader' });
  await call('retire', { deviceId: 'example-unknown' }, writer, 404);
  assert.equal((await call('devices', {})).devices[1].retired, true);
  await db.prepare('DELETE FROM sync_compacted').run();

  await db.prepare('UPDATE sync_storage SET bytes=134217728 WHERE id=1').run();
  await call('push', { batch: batch(12) }, writer, 507);
  await call('push', { batch: batch(11) });
  await db.prepare('UPDATE sync_storage SET bytes=(SELECT SUM(bytes) FROM sync_batches) WHERE id=1').run();
  await db.prepare('UPDATE sync_usage SET daily=99 WHERE id=1').run();
  const results = await Promise.all(Array.from({ length: 5 }, () => mf.dispatchFetch('http://localhost/v1/pull', {
    method: 'POST', headers: { authorization: `Bearer ${reader}` }, body: JSON.stringify({ namespace, since: {}, limit: 1 }),
  })));
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 429, 429, 429, 429]);
  for (const result of results.filter((response) => response.status === 429)) {
    assert.ok(Number(result.headers.get('retry-after')) > 0);
  }
  await db.prepare('UPDATE sync_usage SET daily=0, monthly=1000 WHERE id=1').run();
  await call('pull', { since: {}, limit: 1 }, reader, 429);
  await db.prepare("UPDATE sync_usage SET day='2000-01-01', month='2000-01' WHERE id=1").run();
  await call('pull', { since: {}, limit: 1 }, reader);

  if (process.argv[3]) {
    const { CloudflareSyncRemote } = await import(pathToFileURL(resolve(process.argv[3])).href);
    const origin = (await mf.ready).origin;
    const sender = new CloudflareSyncRemote(namespace, origin, writer);
    const receiver = new CloudflareSyncRemote(namespace, origin, reader);
    await assert.rejects(receiver.push(batch(1, 'load-device')), /HTTP 401/);
    const rows = 34_000;
    const batchSize = 2_000;
    const projectId = 'example/repository';
    for (let i = 0; i < rows; i += batchSize) {
      const frame = batch(i / batchSize + 1, 'load-device');
      frame.entries = Array.from({ length: Math.min(batchSize, rows - i) }, (_, j) => ({
        syncKey: String(i + j), kind: 'upsert', contentHash: 'synthetic',
        version: { revision: 1, writer: 'load-device' },
        row: { id: i + j, projectId, title: 'Fixture', source: 'cli', sourceDetail: 'synthetic', valueCategory: 'durable' },
      }));
      assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= 750_000);
      await sender.push(frame);
    }
    const seen = new Set();
    const since = { 'example-device': 11 };
    let token;
    do {
      const page = await receiver.pull(since, 100, token);
      for (const frame of page.batches) for (const entry of frame.entries) {
        assert.equal(entry.row.sourceDetail, 'synthetic');
        assert.equal(entry.row.valueCategory, 'durable');
        assert.equal(entry.row.source, 'cli');
        assert.equal(seen.has(entry.syncKey), false);
        seen.add(entry.syncKey);
      }
      token = page.nextPageToken;
    } while (token);
    assert.equal(seen.size, rows);
    console.log(`Client adapter: ${seen.size} synthetic rows shipped and received exactly once`);
  }
  console.log('Cloudflare Workers + D1: auth, namespace, idempotency, pagination, compaction, acknowledged cleanup, and quota checks passed');
} finally {
  await mf.dispose();
}
