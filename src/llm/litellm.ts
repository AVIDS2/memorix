/**
 * LiteLLM proxy support.
 *
 * A LiteLLM proxy is self-hosted: its model aliases are whatever its config
 * lists, it may run without a key, and it serves chat and embedding aliases
 * from one endpoint. `/model/info` reports each alias's mode.
 */

/** `litellm --config` listens on port 4000. */
export const LITELLM_DEFAULT_BASE_URL = 'http://localhost:4000/v1';

export function isLiteLLMProvider(provider: string | undefined): boolean {
  return provider?.trim().toLowerCase() === 'litellm';
}

/** A proxy without a master key takes requests without an Authorization header. */
export function bearerHeaders(apiKey: string | undefined): Record<string, string> {
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
}

export interface LiteLLMModels {
  chat: string[];
  embedding: string[];
}

/**
 * List the proxy's chat and embedding aliases. A virtual key that may not
 * read `/model/info` (401/403) or an older proxy (404) falls back to
 * `/v1/models`, which has no modes. These ids are offered as chat aliases;
 * embeddings require `/model/info` to explicitly report embedding mode.
 */
export async function discoverLiteLLMModels(
  baseUrl: string,
  apiKey: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<LiteLLMModels> {
  const root = baseUrl.trim().replace(/\/+$/, '').replace(/\/v1$/, '');
  const get = (path: string) => fetchImpl(`${root}${path}`, {
    headers: bearerHeaders(apiKey),
    signal: AbortSignal.timeout(10_000),
  });

  const info = await get('/model/info');
  if (info.ok) {
    const chat = new Set<string>();
    const embedding = new Set<string>();
    const body = await info.json() as { data?: Array<{ model_name?: unknown; model_info?: { mode?: string } }> };
    for (const entry of body.data ?? []) {
      const name = entry?.model_name;
      const mode = entry?.model_info?.mode ?? 'chat';
      if (typeof name !== 'string' || !name) continue;
      if (mode === 'chat') chat.add(name);
      if (mode === 'embedding') embedding.add(name);
    }
    return { chat: [...chat].sort(), embedding: [...embedding].sort() };
  }

  const list = [401, 403, 404].includes(info.status) ? await get('/v1/models') : info;
  if (!list.ok) throw new Error(`LiteLLM proxy at ${root} answered HTTP ${list.status}`);
  const body = await list.json() as { data?: Array<{ id?: string }> };
  const ids = [...new Set((body.data ?? []).map((m) => m?.id).filter((id): id is string => Boolean(id)))].sort();
  return { chat: ids, embedding: [] };
}
