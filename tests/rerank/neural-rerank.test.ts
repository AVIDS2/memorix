/**
 * HTTP rerank lane: configured /rerank endpoint. Failures keep original order.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetTomlConfigCache } from '../../src/config/toml-loader.js';
import { resetYamlConfigCache } from '../../src/config/yaml-loader.js';
import { resetResolvedConfigCache } from '../../src/config/resolved-config.js';
import { resetDotenv } from '../../src/config/dotenv-loader.js';

const TMP = mkdtempSync(join(tmpdir(), 'mx-neural-rerank-'));
const HOME = join(TMP, 'home');

const ENV_KEYS = [
  'MEMORIX_RERANK_PROVIDER',
  'MEMORIX_RERANK_MODEL',
  'MEMORIX_RERANK_BASE_URL',
  'MEMORIX_RERANK_API_KEY',
  'MEMORIX_LLM_BASE_URL',
  'MEMORIX_LLM_API_KEY',
  'MEMORIX_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
];
const ORIGINAL_ENV = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

async function loadLane() {
  const { isNeuralRerankEnabled, neuralRerankCandidates } = await import('../../src/rerank/index.js');
  return { isNeuralRerankEnabled, neuralRerankCandidates };
}

describe('neural rerank lane', () => {
  beforeEach(() => {
    resetDotenv();
    for (const key of ENV_KEYS) delete process.env[key];
  });

  afterEach(() => {
    rmSync(TMP, { recursive: true, force: true });
    resetDotenv();
    resetTomlConfigCache();
    resetYamlConfigCache();
    resetResolvedConfigCache();
    for (const key of ENV_KEYS) {
      const value = ORIGINAL_ENV[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.resetModules();
  });

  it('is off by default', async () => {
    mkdirSync(join(HOME, '.memorix'), { recursive: true });
    const { isNeuralRerankEnabled } = await loadLane();
    expect(isNeuralRerankEnabled({ projectRoot: null, homeDir: HOME })).toBe(false);
  });

  it('inherits base URL and bearer from the memory LLM lane', async () => {
    mkdirSync(join(HOME, '.memorix'), { recursive: true });
    writeFileSync(join(HOME, '.memorix', 'config.toml'), [
      '[memory.llm]',
      'base_url = "https://llm.example/v1"',
      'api_key = "llm-from-memory"',
      '',
      '[rerank]',
      'provider = "http"',
      'model = "rerank-model"',
    ].join('\n'), 'utf8');

    const { getResolvedRerankLane } = await import('../../src/config/resolved-config.js');
    const lane = getResolvedRerankLane({ projectRoot: null, homeDir: HOME });
    expect(lane.provider).toBe('http');
    expect(lane.model).toBe('rerank-model');
    expect(lane.baseUrl).toBe('https://llm.example/v1');
    expect(lane.apiKey).toBe('llm-from-memory');
  });

  it('keeps an explicit public host enabled when configured', async () => {
    mkdirSync(join(HOME, '.memorix'), { recursive: true });
    writeFileSync(join(HOME, '.memorix', 'config.toml'), [
      '[rerank]',
      'provider = "http"',
      'base_url = "https://api.example.com/v1"',
      'model = "rerank-model"',
      'api_key = "rerank-key"',
    ].join('\n'), 'utf8');

    const { getResolvedRerankLane } = await import('../../src/config/resolved-config.js');
    const { isNeuralRerankEnabled } = await loadLane();
    const lane = getResolvedRerankLane({ projectRoot: null, homeDir: HOME });
    expect(lane.provider).toBe('http');
    expect(lane.baseUrl).toBe('https://api.example.com/v1');
    expect(lane.model).toBe('rerank-model');
    expect(isNeuralRerankEnabled({ projectRoot: null, homeDir: HOME })).toBe(true);
  });

  it('reorders candidates from a Cohere-shaped response', async () => {
    process.env.MEMORIX_RERANK_PROVIDER = 'http';
    process.env.MEMORIX_RERANK_BASE_URL = 'https://api.example.com/v1';
    process.env.MEMORIX_RERANK_MODEL = 'rerank-model';
    process.env.MEMORIX_RERANK_API_KEY = 'rerank-key';
    mkdirSync(join(HOME, '.memorix'), { recursive: true });

    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      results: [
        { index: 2, relevance_score: 0.99 },
        { index: 0, relevance_score: 0.4 },
        { index: 1, relevance_score: 0.1 },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchImpl);

    const { neuralRerankCandidates } = await loadLane();
    const reranked = await neuralRerankCandidates('JWT', [
      { id: 'r1', title: 'alpha', type: 'gotcha', score: 1 },
      { id: 'r2', title: 'beta', type: 'gotcha', score: 0.9 },
      { id: 'r3', title: 'gamma', type: 'gotcha', score: 0.8 },
    ], { projectRoot: null, homeDir: HOME });

    expect(reranked?.map((row) => row.id)).toEqual(['r3', 'r1', 'r2']);
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe('https://api.example.com/v1/rerank');
    vi.unstubAllGlobals();
  });

  it('does not transmit the memory LLM key to a different rerank endpoint', async () => {
    mkdirSync(join(HOME, '.memorix'), { recursive: true });
    writeFileSync(join(HOME, '.memorix', 'config.toml'), [
      '[memory.llm]',
      'base_url = "https://llm.example/v1"',
      'api_key = "llm-from-memory"',
      '',
      '[rerank]',
      'provider = "http"',
      'model = "rerank-model"',
      'base_url = "https://api.example.com/v1"',
    ].join('\n'), 'utf8');

    const { getResolvedRerankLane } = await import('../../src/config/resolved-config.js');
    const lane = getResolvedRerankLane({ projectRoot: null, homeDir: HOME });
    expect(lane.apiKey).toBeUndefined();
    expect(lane.canSendRequest).toBe(false);

    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      results: [
        { index: 0, relevance_score: 0.9 },
        { index: 1, relevance_score: 0.1 },
        { index: 2, relevance_score: 0.05 },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchImpl);

    const { isNeuralRerankEnabled, neuralRerankCandidates } = await loadLane();
    expect(isNeuralRerankEnabled({ projectRoot: null, homeDir: HOME })).toBe(true);
    const reranked = await neuralRerankCandidates('JWT', [
      { id: 'r1', title: 'alpha', type: 'gotcha', score: 1 },
      { id: 'r2', title: 'beta', type: 'gotcha', score: 0.9 },
      { id: 'r3', title: 'gamma', type: 'gotcha', score: 0.8 },
    ], { projectRoot: null, homeDir: HOME });

    expect(reranked).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('sends the dedicated rerank key, not the memory LLM key, to a different host', async () => {
    mkdirSync(join(HOME, '.memorix'), { recursive: true });
    writeFileSync(join(HOME, '.memorix', 'config.toml'), [
      '[memory.llm]',
      'base_url = "https://llm.example/v1"',
      'api_key = "llm-from-memory"',
      '',
      '[rerank]',
      'provider = "http"',
      'model = "rerank-model"',
      'base_url = "https://api.example.com/v1"',
      'api_key = "rerank-key"',
    ].join('\n'), 'utf8');

    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      results: [
        { index: 0, relevance_score: 0.9 },
        { index: 1, relevance_score: 0.1 },
        { index: 2, relevance_score: 0.05 },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchImpl);

    const { neuralRerankCandidates } = await loadLane();
    await neuralRerankCandidates('JWT', [
      { id: 'r1', title: 'alpha', type: 'gotcha', score: 1 },
      { id: 'r2', title: 'beta', type: 'gotcha', score: 0.9 },
      { id: 'r3', title: 'gamma', type: 'gotcha', score: 0.8 },
    ], { projectRoot: null, homeDir: HOME });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const headers = fetchImpl.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer rerank-key');
    expect(JSON.stringify(fetchImpl.mock.calls[0])).not.toContain('llm-from-memory');
    vi.unstubAllGlobals();
  });
});
