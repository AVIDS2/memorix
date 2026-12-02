import { describe, expect, it, vi } from 'vitest';
import { bearerHeaders, discoverLiteLLMModels, isLiteLLMProvider } from '../../src/llm/litellm.ts';

function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

describe('LiteLLM proxy discovery', () => {
  it('recognizes the provider and sends a bearer only when a key is set', () => {
    expect(isLiteLLMProvider(' LiteLLM ')).toBe(true);
    expect(isLiteLLMProvider('openai')).toBe(false);
    expect(bearerHeaders('sk-proxy')).toEqual({ Authorization: 'Bearer sk-proxy' });
    expect(bearerHeaders('')).toEqual({});
  });

  it('splits /model/info into chat and embedding aliases at the proxy root', async () => {
    const fetchImpl = vi.fn(async () => respond(200, {
      data: [
        { model_name: 'gpt-4.1-mini', model_info: { mode: 'chat' } },
        { model_name: 'gpt-4.1-mini', model_info: { mode: 'chat' } },
        { model_name: 'claude' },
        { model_name: 'emb-small', model_info: { mode: 'embedding' } },
        { model_name: 'dall-e', model_info: { mode: 'image_generation' } },
      ],
    }));
    const models = await discoverLiteLLMModels('http://localhost:4000/v1/', 'sk-proxy', fetchImpl);
    expect(models).toEqual({ chat: ['claude', 'gpt-4.1-mini'], embedding: ['emb-small'] });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://localhost:4000/model/info');
    expect(init.headers).toEqual({ Authorization: 'Bearer sk-proxy' });
  });

  it.each([401, 403, 404])('falls back to /v1/models after HTTP %i', async (status) => {
    const fetchImpl = vi.fn(async (url: string) => (url.endsWith('/model/info')
      ? respond(status, {})
      : respond(200, { data: [{ id: 'b' }, { id: 'a' }] })));
    expect(await discoverLiteLLMModels('http://localhost:4000', undefined, fetchImpl))
      .toEqual({ chat: ['a', 'b'], embedding: ['a', 'b'] });
    expect((fetchImpl.mock.calls[1] as unknown as [string])[0]).toBe('http://localhost:4000/v1/models');
  });

  it('reports a proxy error', async () => {
    const fetchImpl = vi.fn(async () => respond(500, {}));
    await expect(discoverLiteLLMModels('http://localhost:4000/v1', undefined, fetchImpl))
      .rejects.toThrow('LiteLLM proxy at http://localhost:4000 answered HTTP 500');
  });
});
