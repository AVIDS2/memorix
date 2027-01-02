import { afterEach, expect, it, vi } from 'vitest';
import { callLLM, callLLMWithTools, callLLMWithToolsStream, setLLMConfig } from '../../src/llm/provider.js';

afterEach(() => { setLLMConfig(null); vi.unstubAllGlobals(); });

function mockRequests() {
  const requests: any[] = [];
  vi.stubGlobal('fetch', async (_url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    requests.push(body);
    if (body.stream) return new Response('data: [DONE]\n\n');
    return Response.json({
      choices: [{ message: { content: 'answer', reasoning_content: 'internal',
        tool_calls: [{ id: '1', function: { name: 'read', arguments: '{}' } }] } }],
      content: [{ type: 'thinking', thinking: 'internal' }, { type: 'text', text: 'answer' }],
    });
  });
  return requests;
}

it('disables thinking on supported providers across plain, tool and streaming requests', async () => {
  const calls = mockRequests();
  setLLMConfig({ provider: 'openai', model: 'qwen3.5-flash', apiKey: 'test', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' });
  await callLLM('s', 'u');
  await callLLMWithTools([], []);
  for await (const _event of callLLMWithToolsStream([], [])) { /* drain */ }
  expect(calls.map(req => req.enable_thinking)).toEqual([false, false, false]);
});

it('selects the least supported OpenAI effort and preserves unknown gateways', async () => {
  const calls = mockRequests();
  const config = { provider: 'openai', model: 'gpt-5.4', apiKey: 'test', baseUrl: 'https://api.openai.com/v1' } as const;
  for (const next of [config, { ...config, model: 'gpt-5-mini' }, { ...config, model: 'o3-mini' },
    { ...config, thinking: 'high' as const }, { ...config, baseUrl: 'https://example.invalid' }]) {
    setLLMConfig(next);
    await callLLM('s', 'u');
  }
  expect(calls.map(req => req.reasoning_effort)).toEqual(['none', 'minimal', 'low', 'high', undefined]);
  expect(calls[0]).toHaveProperty('max_completion_tokens');
  expect(calls[3]).not.toHaveProperty('temperature');
  expect(calls[4]).toMatchObject({ temperature: 0.1, max_tokens: 1024 });
});

it('turns thinking off for the known AI API models and leaves its other requests alone', async () => {
  const calls = mockRequests();
  const config = { provider: 'aiapi-network', model: 'deepseek-v4.1-flash', apiKey: 'test', baseUrl: 'https://api.aiapi.network/v1' } as const;
  for (const next of [config, { ...config, model: 'glm-5.3-flash' }, { ...config, model: 'gpt-6.1-terra' },
    { ...config, model: 'another-model' }, { ...config, thinking: 'high' as const }, { ...config, baseUrl: 'https://example.invalid/v1' }]) {
    setLLMConfig(next);
    await callLLM('s', 'u');
  }
  setLLMConfig(config);
  await callLLMWithTools([], []);
  expect(calls.map(req => req.reasoning_effort)).toEqual(['none', 'none', 'none', undefined, undefined, undefined, 'none']);
  expect(calls[0]).toMatchObject({ temperature: 0.1, max_tokens: 1024 });
});

it('maps the highest explicit Luna setting to max without changing other compatible routes', async () => {
  const calls = mockRequests();
  const config = { provider: 'openai', model: 'gpt-6-luna', apiKey: 'test', baseUrl: 'https://example.invalid/v1' } as const;
  for (const next of [config, { ...config, thinking: 'xhigh' as const },
    { ...config, thinking: 'xhigh' as const, model: 'unknown' }]) {
    setLLMConfig(next);
    await callLLM('s', 'u');
  }
  expect(calls.map(req => req.reasoning_effort)).toEqual([undefined, 'max', undefined]);
});

it('keeps tool reasoning out of visible content while continuing a DeepSeek tool turn', async () => {
  const calls = mockRequests();
  const config = { provider: 'openai', model: 'deepseek-v4-flash', apiKey: 'test', baseUrl: 'https://api.deepseek.com/v1' } as const;
  setLLMConfig(config);
  await callLLM('s', 'u');
  expect(calls[0].thinking).toEqual({ type: 'disabled' });
  setLLMConfig({ ...config, thinking: 'high' });
  const reply = await callLLMWithTools([], []);
  expect(calls[1].thinking).toEqual({ type: 'enabled' });
  expect(JSON.stringify(reply)).not.toContain('internal');
  await callLLMWithTools([{ role: 'assistant', content: reply.content, toolCalls: reply.toolCalls }], []);
  expect(calls[2].messages[0].reasoning_content).toBe('internal');
});

it('extracts only visible text from Claude adaptive thinking', async () => {
  const calls = mockRequests();
  setLLMConfig({ provider: 'anthropic', model: 'claude-sonnet-4-6', thinking: 'medium', apiKey: 'test', baseUrl: 'https://api.anthropic.com/v1' });
  expect((await callLLM('s', 'u')).content).toBe('answer');
  expect(calls[0]).toMatchObject({ thinking: { type: 'adaptive' }, output_config: { effort: 'medium' } });
});

it('preserves only recognized OpenRouter off routes and honors explicit effort', async () => {
  const calls = mockRequests();
  const config = { provider: 'openrouter', model: 'openai/gpt-5.4', apiKey: 'test', baseUrl: 'https://openrouter.ai/api/v1' } as const;
  for (const next of [config, { ...config, model: 'unknown' }, { ...config, thinking: 'high' as const }]) {
    setLLMConfig(next);
    await callLLM('s', 'u');
  }
  expect(calls.map(req => req.reasoning?.effort)).toEqual(['none', undefined, 'high']);
});

it('disables reasoning on verified Qwen Flash routes without guessing for related models', async () => {
  const calls = mockRequests();
  const config = { provider: 'openrouter', apiKey: 'test', baseUrl: 'https://openrouter.ai/api/v1' } as const;
  for (const model of ['qwen/qwen3.7-flash', 'qwen/qwen3.8-flash', 'qwen/qwen3.8-flash-custom']) {
    setLLMConfig({ ...config, model });
    await callLLM('s', 'u');
  }
  setLLMConfig({ ...config, model: 'qwen/qwen3.7-flash', thinking: 'medium' });
  await callLLM('s', 'u');
  expect(calls.map(c => c.reasoning?.effort)).toEqual(['none', 'none', undefined, 'medium']);
});

it('keeps signed Claude blocks scoped to the tool round and out of serialized results', async () => {
  const config = { provider: 'anthropic', model: 'claude-sonnet-4-6', thinking: 'high', apiKey: 'test', baseUrl: 'https://api.anthropic.com/v1' } as const;
  setLLMConfig(config);
  const blocks = [
    { type: 'thinking', thinking: 'fixture', signature: 'opaque' },
    { type: 'tool_use', name: 'read', id: '1', input: {} },
  ];
  vi.stubGlobal('fetch', async () => Response.json({ content: blocks, stop_reason: 'tool_use' }));
  const reply = await callLLMWithTools([], []);
  expect(JSON.stringify(reply)).not.toContain('opaque');
  const calls = mockRequests();
  const turn = { role: 'assistant' as const, content: reply.content, toolCalls: reply.toolCalls };
  await callLLMWithTools([turn], []);
  expect(calls[0].messages[0].content).toEqual(blocks);
  setLLMConfig({ ...config, thinking: 'off' });
  await callLLMWithTools([turn], []);
  expect(calls[1].messages[0].content).toEqual([blocks[1]]);
});
