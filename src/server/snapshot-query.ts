import { createHash } from 'node:crypto';

const TTL_MS = 120_000;
const MAX_ENTRIES = 128;

type CacheEntry = { expiresAt: number; value: Promise<number[]> };

export function createSnapshotQuery(env: NodeJS.ProcessEnv = process.env) {
  const url = env.MEMORIX_REMOTE_EMBED_URL;
  const model = env.MEMORIX_REMOTE_EMBED_MODEL;
  const rawDimensions = env.MEMORIX_REMOTE_EMBED_DIMENSIONS;
  if (url === undefined && model === undefined && rawDimensions === undefined) return undefined;
  if (!url || !model?.trim() || !rawDimensions || !/^\d+$/.test(rawDimensions)) {
    throw new Error('Invalid snapshot embedding configuration');
  }
  const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/v1\/embeddings$/.exec(url);
  const port = match ? Number(match[1]) : 0;
  const dimensions = Number(rawDimensions);
  if (!match || port < 1 || port > 65535 || !Number.isSafeInteger(dimensions) || dimensions < 1) {
    throw new Error('Invalid snapshot embedding configuration');
  }

  const provider = `api-${model.replace(/\//g, '-')}`;
  const cache = new Map<string, CacheEntry>();
  return (accountId: string, projectId: string) => ({
    provider,
    model,
    dimensions,
    embedQuery(text: string): Promise<number[]> {
      const key = createHash('sha256').update(JSON.stringify([accountId, projectId, text])).digest('hex');
      const now = Date.now();
      const cached = cache.get(key);
      if (cached && cached.expiresAt > now) return cached.value;
      cache.delete(key);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5_000);
      const value = (async () => {
        try {
          const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model, input: text, dimensions }),
            redirect: 'error',
            signal: controller.signal,
          });
          if (!response.ok) throw new Error('Embedding request failed');
          const body: unknown = await response.json();
          if (!body || typeof body !== 'object') throw new Error('Invalid embedding response');
          const result = body as { model?: unknown; data?: unknown };
          if (result.model !== model || !Array.isArray(result.data) || result.data.length !== 1) {
            throw new Error('Invalid embedding response');
          }
          const vector = result.data[0]?.embedding;
          if (!Array.isArray(vector) || vector.length !== dimensions || !vector.every((v: unknown) => typeof v === 'number' && Number.isFinite(v))) {
            throw new Error('Invalid embedding response');
          }
          return vector as number[];
        } catch {
          throw new Error('Snapshot embedding request failed');
        } finally {
          clearTimeout(timeout);
        }
      })();
      const entry = { expiresAt: now + TTL_MS, value };
      cache.set(key, entry);
      while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value!);
      void value.catch(() => { if (cache.get(key) === entry) cache.delete(key); });
      return value;
    },
  });
}
