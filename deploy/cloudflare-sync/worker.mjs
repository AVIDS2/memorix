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
  const { meta } = await db.prepare('INSERT OR IGNORE INTO sync_batches VALUES (?1, ?2, ?3, ?4)')
    .bind(batch.deviceId, batch.sequence, payload, bytes).run();
  if (meta.changes === 0) {
    const old = await db.prepare('SELECT payload FROM sync_batches WHERE device_id = ?1 AND sequence = ?2')
      .bind(batch.deviceId, batch.sequence).first('payload');
    if (old !== payload) return json({ error: 'batch identity already has a different payload' }, 409);
  }
  return json({ ok: true });
}

async function pull(db, body) {
  const { since, after, limit } = body;
  if (!cursorValues(since) || !sequence(limit) || (after !== undefined && (!after || !safeId(after.deviceId) || !sequence(after.sequence)))) {
    return json({ error: 'invalid pull cursor' }, 400);
  }
  const count = Math.min(limit, PAGE_SIZE);
  const { results } = await db.prepare(`SELECT b.device_id, b.sequence, b.payload FROM sync_batches b
    LEFT JOIN json_each(?1) s ON s.key = b.device_id
    WHERE (b.device_id, b.sequence) > (?2, ?3) AND b.sequence > COALESCE(s.value, 0)
    ORDER BY b.device_id, b.sequence LIMIT ?4`)
    .bind(JSON.stringify(since), after?.deviceId ?? '', after?.sequence ?? 0, count + 1).all();
  const batches = results.slice(0, count);
  const last = batches.at(-1);
  const hasMore = results.length > count;
  const rest = JSON.stringify({ hasMore,
    nextPageToken: hasMore ? btoa(JSON.stringify({ deviceId: last.device_id, sequence: last.sequence }))
      .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '') : undefined });
  // Payloads are stored as JSON text. Parsing and serializing them again would
  // only spend CPU time on producing the same bytes.
  return new Response(`{"batches":[${batches.map((row) => row.payload).join(',')}],${rest.slice(1)}`, {
    headers: { 'cache-control': 'no-store', 'content-type': 'application/json' },
  });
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
    if (request.method !== 'POST' || !['/v1/push', '/v1/pull', '/v1/compact'].includes(route)) {
      return json({ error: 'unknown route' }, 404);
    }
    const daily = usageLimit(env.SYNC_DAILY_REQUESTS ?? 1000, 1000);
    const monthly = usageLimit(env.SYNC_MONTHLY_REQUESTS ?? 20000, 20000);
    if (!daily || !monthly || !safeNamespace(env.SYNC_NAMESPACE)) return json({ error: 'relay is not configured' }, 503);
    const auth = request.headers.get('authorization');
    if (!await matchesToken(auth, env.SYNC_TOKEN)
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
      if (route === '/v1/pull') return await pull(env.DB, body);
      return await compact(env.DB, body);
    } catch (error) {
      if (String(error).includes('sync storage limit')) return json({ error: 'relay storage limit reached' }, 507);
      return json({ error: 'relay storage unavailable' }, 503);
    }
  },
};
