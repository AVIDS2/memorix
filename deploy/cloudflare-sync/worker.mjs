const MAX_BODY = 800_000;
const MAX_BATCH = 760_000;
const PAGE_SIZE = 8;
const encoder = new TextEncoder();
const safeId = (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
const safeNamespace = (value) => typeof value === 'string' && /^(?:project-[0-9a-f]{32}|user-[A-Za-z0-9][A-Za-z0-9._-]{0,127})$/.test(value);
const sequence = (value, minimum = 1) => Number.isSafeInteger(value) && value >= minimum;
const json = (value, status = 200, headers = {}) => Response.json(value, {
  status, headers: { 'cache-control': 'no-store', ...headers },
});

function usageLimit(raw, max) {
  const value = Number(raw);
  return sequence(value) && value <= max ? value : null;
}

function cursorValues(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length <= 256 && entries.every(([device, seq]) => safeId(device) && sequence(seq, 0));
}

async function matchesToken(auth, token) {
  if (!token || token.length < 32 || token.length > 256 || !auth || auth.length > 263) return false;
  const [a, b] = await Promise.all([auth, `Bearer ${token}`].map((text) => crypto.subtle.digest('SHA-256', encoder.encode(text))));
  return crypto.subtle.timingSafeEqual(a, b);
}

async function readBody(request) {
  const stream = request.body?.getReader();
  if (!stream) return null;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      const { value, done } = await stream.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY) {
        await stream.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch {
    return null;
  }
}

async function takeQuota(db, daily, monthly, now) {
  const day = now.toISOString().slice(0, 10);
  const month = day.slice(0, 7);
  const result = await db.prepare(`UPDATE sync_usage SET
    monthly = CASE WHEN month = ?1 THEN monthly + 1 ELSE 1 END,
    daily = CASE WHEN day = ?2 THEN daily + 1 ELSE 1 END,
    month = ?1, day = ?2
    WHERE id = 1 AND (month <> ?1 OR monthly < ?3) AND (day <> ?2 OR daily < ?4)`)
    .bind(month, day, monthly, daily).run();
  return result.meta.changes === 1;
}

// Jumps from device to device instead of reading every stored batch.
const ORIGINS = `WITH RECURSIVE ids(id) AS (
    SELECT MIN(device_id) FROM sync_batches
    UNION ALL SELECT (SELECT MIN(device_id) FROM sync_batches WHERE device_id > ids.id) FROM ids WHERE ids.id IS NOT NULL
  )`;

// A cutoff counts only if at least two devices take part, no device sent
// events without ever acknowledging, and every active device applied it.
const ACKNOWLEDGED = `${ORIGINS}, cutoffs(device_id, sequence) AS (
    SELECT c.key, c.value FROM json_each(?1) c
    WHERE (SELECT COUNT(*) FROM sync_devices WHERE retired = 0) >= 2
      AND NOT EXISTS (SELECT 1 FROM ids WHERE id IS NOT NULL AND id NOT IN (SELECT device_id FROM sync_devices))
      AND NOT EXISTS (SELECT 1 FROM sync_devices d WHERE d.retired = 0 AND c.value >
        COALESCE((SELECT a.value FROM json_each(d.applied) a WHERE a.key = c.key), 0))
  )`;

// A database from before acknowledged cleanup keeps syncing without its tables.
const lacksCleanupTables = (error) => /no such table: (?:main\.)?sync_(?:devices|compacted)\b/.test(String(error));

async function push(db, body) {
  const { batch } = body;
  if (!batch || batch.formatVersion !== 3 || batch.namespace !== body.namespace || !safeId(batch.deviceId)
      || !sequence(batch.sequence) || typeof batch.projectId !== 'string'
      || typeof batch.producedAt !== 'string' || !Array.isArray(batch.entries) || batch.entries.length === 0) {
    return json({ error: 'invalid batch' }, 400);
  }
  const payload = JSON.stringify(batch);
  const bytes = encoder.encode(payload).length;
  if (bytes > MAX_BATCH) return json({ error: 'batch too large' }, 413);
  // Other devices never read a sequence they are already past, so refuse it.
  const insert = db.prepare(`INSERT OR IGNORE INTO sync_batches SELECT ?1, ?2, ?3, ?4
    WHERE NOT EXISTS (SELECT 1 FROM sync_compacted WHERE device_id = ?1 AND sequence >= ?2)
      AND NOT (?5 AND EXISTS (SELECT 1 FROM sync_batches WHERE device_id = ?1 AND sequence > ?2))`)
    .bind(batch.deviceId, batch.sequence, payload, bytes, body.latest === true ? 1 : 0);
  const { meta } = await insert.run().catch((error) => {
    if (!lacksCleanupTables(error)) throw error;
    return db.prepare('INSERT OR IGNORE INTO sync_batches VALUES (?1, ?2, ?3, ?4)')
      .bind(batch.deviceId, batch.sequence, payload, bytes).run();
  });
  if (meta.changes === 0) {
    const old = await db.prepare('SELECT payload FROM sync_batches WHERE device_id = ?1 AND sequence = ?2')
      .bind(batch.deviceId, batch.sequence).first('payload');
    if (old === null) return json({ error: 'relay is already past this sequence', code: 'stale-replica' }, 409);
    if (old !== payload) {
      return json({ error: 'batch identity already has a different payload', code: body.latest === true ? 'stale-replica' : undefined }, 409);
    }
  }
  return json({ ok: true });
}

async function pull(db, body, reader) {
  const { since, after, limit, device } = body;
  if (!cursorValues(since) || !sequence(limit) || (after !== undefined && (!after || !safeId(after.deviceId) || !sequence(after.sequence)))) {
    return json({ error: 'invalid pull cursor' }, 400);
  }
  if (device !== undefined && (!device || !safeId(device.deviceId) || !cursorValues(device.applied)
      || !sequence(device.sequence, 0) || typeof device.record !== 'boolean')) {
    return json({ error: 'invalid device' }, 400);
  }
  const count = Math.min(limit, PAGE_SIZE);
  const own = device ? await joinDevice(db, device, reader) : undefined;
  if (own?.stale) return json({ error: 'relay is already past this database', code: 'stale-replica' }, 409);
  // One transaction, so a cleanup cannot slip between the check and the read.
  const page = db.prepare(`SELECT b.device_id, b.sequence, b.payload FROM sync_batches b
    LEFT JOIN json_each(?1) s ON s.key = b.device_id
    WHERE (b.device_id, b.sequence) > (?2, ?3) AND b.sequence > COALESCE(s.value, 0)
    ORDER BY b.device_id, b.sequence LIMIT ?4`)
    .bind(JSON.stringify(since), after?.deviceId ?? '', after?.sequence ?? 0, count + 1);
  const [gaps, { results }] = await db.batch([db.prepare(`SELECT c.device_id, c.sequence FROM sync_compacted c
    LEFT JOIN json_each(?1) s ON s.key = c.device_id WHERE c.sequence > COALESCE(s.value, 0) LIMIT 1`)
    .bind(JSON.stringify(since)), page]).catch(async (error) => {
    if (!lacksCleanupTables(error)) throw error;
    return [{ results: [] }, await page.all()];
  });
  const gap = gaps.results[0];
  // Clients without cleanup support reject the unknown format instead of
  // continuing with incomplete history.
  if (gap) {
    return json({ batches: [{ formatVersion: 0, compacted: true, namespace: body.namespace,
      deviceId: gap.device_id, sequence: gap.sequence, entries: [] }], hasMore: false, acknowledged: own?.recorded });
  }
  const batches = results.slice(0, count);
  const last = batches.at(-1);
  const hasMore = results.length > count;
  const rest = JSON.stringify({ hasMore, acknowledged: own?.recorded,
    nextPageToken: hasMore ? btoa(JSON.stringify({ deviceId: last.device_id, sequence: last.sequence }))
      .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '') : undefined });
  // Payloads are stored as JSON text. Parsing and serializing them again would
  // only spend CPU time on producing the same bytes.
  return new Response(`{"batches":[${batches.map((row) => row.payload).join(',')}],${rest.slice(1)}`, {
    headers: { 'cache-control': 'no-store', 'content-type': 'application/json' },
  });
}

/**
 * Store what a device has applied. A device that is refused must not start to
 * hold back cleanup, but one that is already waited for reports its lower
 * cursor. The read-only token cannot acknowledge for an active device that
 * uses the write token.
 */
async function joinDevice(db, device, reader) {
  const applied = JSON.stringify(device.applied);
  const last = `MAX(COALESCE((SELECT MAX(sequence) FROM sync_batches WHERE device_id = ?1), 0),
    COALESCE((SELECT sequence FROM sync_compacted WHERE device_id = ?1), 0))`;
  const statements = [db.prepare(`SELECT ${last} AS last`).bind(device.deviceId)];
  if (device.record) {
    statements.push(db.prepare(`INSERT INTO sync_devices SELECT ?1, ?2, 0, ?3, ?4
      WHERE EXISTS (SELECT 1 FROM sync_devices WHERE device_id = ?1 AND retired = 0)
        OR (${last} <= ?5 AND (SELECT COUNT(*) FROM sync_devices) < 256
          AND NOT EXISTS (SELECT 1 FROM sync_compacted c LEFT JOIN json_each(?2) s ON s.key = c.device_id
            WHERE c.sequence > COALESCE(s.value, 0)))
      ON CONFLICT(device_id) DO UPDATE SET applied = excluded.applied, retired = 0,
        reader = excluded.reader, seen_at = excluded.seen_at
      WHERE excluded.reader = 0 OR sync_devices.reader = 1 OR sync_devices.retired = 1`)
      .bind(device.deviceId, applied, reader ? 1 : 0, new Date().toISOString(), device.sequence));
  }
  const [own, stored] = await db.batch(statements);
  return { stale: own.results[0].last > device.sequence, recorded: (stored?.meta.changes ?? 0) > 0 };
}

async function devices(db) {
  const [known, origins] = await db.batch([
    db.prepare('SELECT device_id, applied, retired, seen_at FROM sync_devices ORDER BY device_id'),
    db.prepare(`${ORIGINS}, origins(id) AS (
        SELECT id FROM ids WHERE id IS NOT NULL UNION SELECT device_id FROM sync_compacted
      ) SELECT id, COALESCE(c.sequence, 0) AS compacted,
        (SELECT MIN(sequence) FROM sync_batches WHERE device_id = id) AS first,
        (SELECT MAX(sequence) FROM sync_batches WHERE device_id = id) AS last
      FROM origins LEFT JOIN sync_compacted c ON c.device_id = id ORDER BY id`),
  ]);
  return json({
    devices: known.results.map((row) => ({
      deviceId: row.device_id, applied: JSON.parse(row.applied), retired: row.retired === 1, seenAt: row.seen_at,
    })),
    origins: origins.results.map((row) => ({
      deviceId: row.id, first: row.first ?? row.compacted, last: row.last ?? row.compacted, compactedThrough: row.compacted,
    })),
  });
}

async function retire(db, body) {
  if (!safeId(body.deviceId)) return json({ error: 'invalid device' }, 400);
  const { meta } = await db.prepare(`INSERT INTO sync_devices SELECT ?1, '{}', 1, 0, ''
    WHERE EXISTS (SELECT 1 FROM sync_devices WHERE device_id = ?1)
      OR EXISTS (SELECT 1 FROM sync_batches WHERE device_id = ?1)
    ON CONFLICT(device_id) DO UPDATE SET retired = 1`).bind(body.deviceId).run();
  return meta.changes > 0 ? json({ ok: true }) : json({ error: 'unknown device' }, 404);
}

async function cleanup(db, body) {
  const { through, dryRun } = body;
  if (!cursorValues(through) || typeof dryRun !== 'boolean') return json({ error: 'invalid compaction cursor' }, 400);
  const cutoff = JSON.stringify(through);
  const events = `FROM sync_batches WHERE (device_id, sequence) IN (SELECT b.device_id, b.sequence
    FROM cutoffs c JOIN sync_batches b ON b.device_id = c.device_id AND b.sequence <= c.sequence)`;
  if (dryRun) {
    const candidates = await db.prepare(`${ACKNOWLEDGED} SELECT COUNT(*) AS count ${events}`).bind(cutoff).first('count');
    return json({ candidates, deleted: 0 });
  }
  // One transaction: the marker and the removal become visible together.
  const [, { results }] = await db.batch([
    db.prepare(`${ACKNOWLEDGED} INSERT INTO sync_compacted SELECT device_id, sequence FROM cutoffs WHERE sequence > 0
      ON CONFLICT(device_id) DO UPDATE SET sequence = MAX(sequence, excluded.sequence)`).bind(cutoff),
    db.prepare(`${ACKNOWLEDGED} DELETE ${events} RETURNING 1`).bind(cutoff),
  ]);
  return json({ candidates: results.length, deleted: results.length });
}

async function compact(db, body) {
  if (!cursorValues(body.through) || typeof body.dryRun !== 'boolean') return json({ error: 'invalid compaction cursor' }, 400);
  const cutoff = JSON.stringify(body.through);
  const condition = 'WHERE (device_id, sequence) IN (SELECT b.device_id, b.sequence FROM sync_batches b JOIN json_each(?1) c ON c.key = b.device_id WHERE b.sequence <= c.value)';
  if (body.dryRun) {
    const candidates = await db.prepare(`SELECT COUNT(*) AS count FROM sync_batches ${condition}`).bind(cutoff).first('count');
    return json({ candidates, deleted: 0 });
  }
  const { results } = await db.prepare(`DELETE FROM sync_batches ${condition} RETURNING 1`).bind(cutoff).all();
  // D1's change counter can include trigger writes to the storage counter;
  // the number of returned rows is the number of relay events removed.
  return json({ candidates: results.length, deleted: results.length });
}

export default {
  async fetch(request, env) {
    const route = new URL(request.url).pathname;
    if (request.method !== 'POST' || !['/v1/push', '/v1/pull', '/v1/compact', '/v1/cleanup', '/v1/devices', '/v1/retire'].includes(route)) {
      return json({ error: 'unknown route' }, 404);
    }
    const daily = usageLimit(env.SYNC_DAILY_REQUESTS ?? 1000, 1000);
    const monthly = usageLimit(env.SYNC_MONTHLY_REQUESTS ?? 20000, 20000);
    if (!daily || !monthly || !safeNamespace(env.SYNC_NAMESPACE)) return json({ error: 'relay is not configured' }, 503);
    const auth = request.headers.get('authorization');
    const writer = await matchesToken(auth, env.SYNC_TOKEN);
    if (!writer
      && !(route === '/v1/pull' && await matchesToken(auth, env.SYNC_READ_TOKEN))) return json({ error: 'unauthorized' }, 401);
    const body = await readBody(request);
    if (!body || body.namespace !== env.SYNC_NAMESPACE) return json({ error: 'invalid request or namespace' }, 400);
    try {
      const now = new Date();
      if (!await takeQuota(env.DB, daily, monthly, now)) {
        const usage = await env.DB.prepare('SELECT month, monthly FROM sync_usage WHERE id = 1').first();
        const year = now.getUTCFullYear();
        const month = now.getUTCMonth();
        const monthExhausted = usage?.month === now.toISOString().slice(0, 7) && usage.monthly >= monthly;
        const reset = monthExhausted ? Date.UTC(year, month + 1, 1) : Date.UTC(year, month, now.getUTCDate() + 1);
        return json({ error: 'request quota reached' }, 429, { 'retry-after': String(Math.max(1, Math.ceil((reset - +now) / 1000))) });
      }
      if (route === '/v1/push') return await push(env.DB, body);
      if (route === '/v1/pull') return await pull(env.DB, body, !writer);
      if (route === '/v1/cleanup') return await cleanup(env.DB, body);
      if (route === '/v1/devices') return await devices(env.DB);
      if (route === '/v1/retire') return await retire(env.DB, body);
      return await compact(env.DB, body);
    } catch (error) {
      if (String(error).includes('sync storage limit')) return json({ error: 'relay storage limit reached' }, 507);
      if (lacksCleanupTables(error)) {
        return json({ error: 'acknowledged cleanup needs the tables from the current schema.sql', code: 'cleanup-schema' }, 501);
      }
      return json({ error: 'relay storage unavailable' }, 503);
    }
  },
};
