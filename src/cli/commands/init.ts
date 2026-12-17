/**
 * CLI Command: memorix init
 *
 * Interactive generator for TOML configuration.
 * Supports both machine-level defaults and project-level overrides.
 */

import { defineCommand } from 'citty';
import * as p from '@clack/prompts';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  getEnvTemplateTarget,
  getInitConfigFilename,
  getInitProjectConfigFilename,
  getInitScopeDescription,
  getInitTargetDir,
  resolveInitScope,
  shouldOfferDotenv,
  type InitScope,
} from './init-shared.js';
import { discoverLiteLLMModels, LITELLM_DEFAULT_BASE_URL, type LiteLLMModels } from '../../llm/litellm.js';

type InitLlmProvider = 'none' | 'openai' | 'anthropic' | 'openrouter' | 'requesty' | 'apiroute' | 'cheaperinference' | 'runcrate' | 'morse' | 'atlascloud' | 'atlara' | 'hopscotch' | 'litellm' | 'custom';
type InitEmbeddingProvider = 'off' | 'api' | 'fastembed' | 'litellm';
type InitInjectMode = 'minimal' | 'full' | 'silent';

/** The LiteLLM proxy and the aliases picked from it. Never holds the key. */
export interface InitLiteLLMSetup {
  baseUrl: string;
  chatModel?: string;
  embeddingModel?: string;
}

/** Ask for the proxy and list its aliases; null when cancelled. */
async function promptLiteLLMProxy(): Promise<{ baseUrl: string; models: LiteLLMModels } | null> {
  const baseUrl = await p.text({ message: 'LiteLLM proxy URL:', defaultValue: LITELLM_DEFAULT_BASE_URL, placeholder: LITELLM_DEFAULT_BASE_URL });
  if (p.isCancel(baseUrl)) return null;
  try {
    return { baseUrl, models: await discoverLiteLLMModels(baseUrl, process.env.LITELLM_API_KEY) };
  } catch (error) {
    p.log.warn(`Could not list the proxy's models (${error instanceof Error ? error.message : error}); set the aliases in the config later.`);
    return { baseUrl, models: { chat: [], embedding: [] } };
  }
}

/** Pick one of the proxy's aliases; undefined leaves it for the user to set. */
async function pickLiteLLMAlias(aliases: string[], message: string): Promise<string | undefined | symbol> {
  if (aliases.length === 0) return undefined;
  return p.select({ message, options: aliases.map((alias) => ({ value: alias, label: alias })) });
}

export default defineCommand({
  meta: {
    name: 'init',
    description: 'Initialize Memorix TOML configuration',
  },
  args: {
    global: {
      type: 'boolean',
      description: 'Create global defaults under ~/.memorix',
      required: false,
    },
    project: {
      type: 'boolean',
      description: 'Create project-level overrides in the current repository',
      required: false,
    },
  },
  run: async ({ args }) => {
    p.intro('Initialize Memorix Configuration');

    let selectedScope: InitScope | undefined;
    if (!args.global && !args.project) {
      const scope = await p.select({
        message: 'Where should Memorix start from?',
        options: [
          {
            value: 'global',
            label: 'Global defaults',
            hint: 'recommended for solo or multi-project workflows',
          },
          {
            value: 'project',
            label: 'Project config',
            hint: 'recommended when this repository needs shared overrides',
          },
        ],
      });
      if (p.isCancel(scope)) {
        p.outro('Cancelled.');
        return;
      }
      selectedScope = scope;
    }

    let scope: InitScope;
    try {
      scope = resolveInitScope(args, selectedScope);
    } catch (error) {
      p.log.error(error instanceof Error ? error.message : String(error));
      p.outro('Cancelled.');
      return;
    }

    const isGlobal = scope === 'global';
    const targetDir = getInitTargetDir(scope, process.cwd(), homedir());
    const targetPath = path.join(targetDir, isGlobal ? getInitConfigFilename() : getInitProjectConfigFilename());
    const envPath = path.join(targetDir, '.env');

    p.log.info(getInitScopeDescription(scope));

    if (existsSync(targetPath)) {
      const overwrite = await p.confirm({
        message: `${targetPath} already exists. Overwrite it?`,
        initialValue: false,
      });
      if (p.isCancel(overwrite) || !overwrite) {
        p.outro('Cancelled.');
        return;
      }
    }

    const llmProvider = await p.select({
      message: 'LLM provider (for smart dedup and fact extraction):',
      options: [
        { value: 'none', label: 'None', hint: 'free heuristic mode' },
        { value: 'openai', label: 'OpenAI', hint: 'gpt-4o-mini' },
        { value: 'anthropic', label: 'Anthropic', hint: 'claude-3-haiku' },
        { value: 'openrouter', label: 'OpenRouter', hint: 'multi-provider' },
        { value: 'requesty', label: 'Requesty', hint: 'multi-provider' },
        { value: 'apiroute', label: 'API Route', hint: 'multi-provider' },
        { value: 'cheaperinference', label: 'Cheaper Inference', hint: 'multi-provider' },
        { value: 'runcrate', label: 'Runcrate', hint: 'open-weight models' },
        { value: 'morse', label: 'Morse', hint: 'open-weight inference' },
        { value: 'atlascloud', label: 'Atlas Cloud', hint: 'DeepSeek V3.2' },
        { value: 'atlara', label: 'Atlara', hint: 'local-first API' },
        { value: 'hopscotch', label: 'Hopscotch', hint: 'LLM router' },
        { value: 'litellm', label: 'LiteLLM', hint: 'your self-hosted proxy' },
        { value: 'custom', label: 'Custom', hint: 'OpenAI-compatible endpoint' },
      ],
    });
    if (p.isCancel(llmProvider)) {
      p.outro('Cancelled.');
      return;
    }

    let proxy: Awaited<ReturnType<typeof promptLiteLLMProxy>> = null;
    let liteLLM: InitLiteLLMSetup | undefined;
    if (llmProvider === 'litellm') {
      proxy = await promptLiteLLMProxy();
      const chatModel = proxy && await pickLiteLLMAlias(proxy.models.chat, 'Memory LLM model alias:');
      if (!proxy || p.isCancel(chatModel)) {
        p.outro('Cancelled.');
        return;
      }
      liteLLM = { baseUrl: proxy.baseUrl, chatModel: chatModel ?? undefined };
    }

    const embeddingProvider = await p.select({
      message: 'Embedding provider (for semantic search):',
      options: [
        { value: 'off', label: 'Off', hint: 'BM25 fulltext only' },
        { value: 'api', label: 'API', hint: 'OpenAI-compatible, best quality' },
        { value: 'fastembed', label: 'FastEmbed', hint: 'local ONNX' },
        { value: 'litellm', label: 'LiteLLM', hint: 'embedding alias on a LiteLLM proxy' },
      ],
    });
    if (p.isCancel(embeddingProvider)) {
      p.outro('Cancelled.');
      return;
    }

    if (embeddingProvider === 'litellm') {
      proxy ??= await promptLiteLLMProxy();
      const embeddingModel = proxy && await pickLiteLLMAlias(proxy.models.embedding, 'Embedding model alias:');
      if (!proxy || p.isCancel(embeddingModel)) {
        p.outro('Cancelled.');
        return;
      }
      liteLLM = { ...liteLLM, baseUrl: proxy.baseUrl, embeddingModel: embeddingModel ?? undefined };
    }

    const gitAutoHook = await p.confirm({
      message: 'Enable Git post-commit memory capture by default?',
      initialValue: false,
    });
    if (p.isCancel(gitAutoHook)) {
      p.outro('Cancelled.');
      return;
    }

    const sessionInject = await p.select({
      message: 'Session start injection mode:',
      options: [
        { value: 'minimal', label: 'Minimal', hint: 'one-line hint (default)' },
        { value: 'full', label: 'Full', hint: 'inject top memories' },
        { value: 'silent', label: 'Silent', hint: 'no automatic injection' },
      ],
    });
    if (p.isCancel(sessionInject)) {
      p.outro('Cancelled.');
      return;
    }

    const tomlContent = buildInitTomlConfig({
      scope,
      llmProvider: llmProvider as InitLlmProvider,
      embeddingProvider: embeddingProvider as InitEmbeddingProvider,
      gitAutoHook: Boolean(gitAutoHook),
      sessionInject: sessionInject as InitInjectMode,
      liteLLM,
    });

    const envLines: string[] = [
      '# Memorix compatibility environment variables',
      '# Prefer ~/.memorix/config.toml or <git-root>/memorix.toml for normal setup.',
      '',
    ];

    if (llmProvider !== 'none') {
      envLines.push('# LLM API key');
      if (llmProvider === 'openai' || llmProvider === 'custom' || llmProvider === 'atlascloud' || llmProvider === 'apiroute' || llmProvider === 'cheaperinference' || llmProvider === 'runcrate' || llmProvider === 'morse' || llmProvider === 'atlara' || llmProvider === 'hopscotch') {
        envLines.push('MEMORIX_LLM_API_KEY=sk-your-key-here');
      } else if (llmProvider === 'anthropic') {
        envLines.push('MEMORIX_LLM_API_KEY=sk-ant-your-key-here');
      } else if (llmProvider === 'openrouter') {
        envLines.push('MEMORIX_LLM_API_KEY=sk-or-your-key-here');
      } else if (llmProvider === 'requesty') {
        envLines.push('MEMORIX_LLM_API_KEY=rqsty-your-key-here');
      } else if (llmProvider === 'litellm') {
        envLines.push('# Only when the proxy has a master or virtual key:');
        envLines.push('# LITELLM_API_KEY=sk-your-proxy-key');
      }
      if (llmProvider === 'custom') {
        envLines.push('# MEMORIX_LLM_BASE_URL=http://localhost:11434/v1');
      }
      envLines.push('');
    }

    if (embeddingProvider === 'api') {
      envLines.push('# Embedding API key');
      envLines.push('# Independent from MEMORIX_LLM_API_KEY; use your embedding provider key here.');
      envLines.push('# MEMORIX_EMBEDDING_API_KEY=sk-your-key-here');
      envLines.push('# MEMORIX_EMBEDDING_BASE_URL=https://api.openai.com/v1');
      envLines.push('');
    }

    envLines.push('# Optional HTTP rerank (Cohere-compatible POST {base_url}/rerank)');
    envLines.push('# MEMORIX_RERANK_PROVIDER=http');
    envLines.push('# MEMORIX_RERANK_MODEL=rerank-model');
    envLines.push('# MEMORIX_RERANK_BASE_URL=https://api.example.com/v1');
    envLines.push('# MEMORIX_RERANK_API_KEY=  # required when BASE_URL is not the memory LLM endpoint');
    envLines.push('');
    envLines.push('# Optional memory LLM simple key (does not apply to embedding or agent lanes)');
    envLines.push('# MEMORIX_API_KEY=sk-your-key-here');
    envLines.push('');
    envLines.push('# Compatibility variables (lowest priority)');
    envLines.push('# OPENAI_API_KEY=sk-...');
    envLines.push('# ANTHROPIC_API_KEY=sk-ant-...');
    envLines.push('# OPENROUTER_API_KEY=sk-or-...');
    envLines.push('# REQUESTY_API_KEY=rqsty-...');
    envLines.push('# API_ROUTE_API_KEY=sk-...');
    envLines.push('# CHEAPER_INFERENCE_API_KEY=ci_live_...');
    envLines.push('# RUNCRATE_API_KEY=...');
    envLines.push('# MORSE_API_KEY=...');
    envLines.push('# ATLARA_API_KEY=sk-...');
    envLines.push('# HOPSCOTCH_API_KEY=...');
    envLines.push('# LITELLM_API_KEY=sk-...');
    envLines.push('');

    mkdirSync(targetDir, { recursive: true });
    writeFileSync(targetPath, tomlContent, 'utf-8');
    p.log.success(`Created ${targetPath}`);

    if (shouldOfferDotenv(scope)) {
      const envExamplePath = getEnvTemplateTarget(targetDir, {
        hasDotenvExample: existsSync(path.join(targetDir, '.env.example')),
      });
      const envContent = envLines.join('\n');
      if (existsSync(envExamplePath)) {
        const overwriteEnvTemplate = await p.confirm({
          message: `${envExamplePath} already exists. Overwrite it?`,
          initialValue: false,
        });
        if (p.isCancel(overwriteEnvTemplate) || !overwriteEnvTemplate) {
          p.outro('Cancelled.');
          return;
        }
      }
      writeFileSync(envExamplePath, envContent, 'utf-8');
      p.log.success(`Created ${envExamplePath}`);

      const createEnv = !existsSync(envPath)
        ? await p.confirm({
          message: `Create .env from ${path.basename(envExamplePath)} now? (you can fill in keys later)`,
          initialValue: true,
        })
        : false;
      if (!p.isCancel(createEnv) && createEnv) {
        writeFileSync(envPath, envContent, 'utf-8');
        p.log.success(`Created ${envPath}`);
      }
    }

    console.log('');
    p.log.info('Primary config:');
    p.log.info(`  ${targetPath}`);
    if (isGlobal) {
      p.log.info('Project-level memorix.toml can override these defaults later.');
    } else {
      p.log.info('This project config will override any global defaults on this machine.');
    }
    if (gitAutoHook) {
      p.log.info('Git post-commit hook will auto-install on the next MCP server start.');
    }

    p.outro(isGlobal
      ? 'Done! Global defaults are ready. Restart your MCP server to apply.'
      : 'Done! Project overrides are ready. Restart your MCP server to apply.');
  },
});

export function buildInitTomlConfig(options: {
  scope: InitScope;
  llmProvider: InitLlmProvider;
  embeddingProvider: InitEmbeddingProvider;
  gitAutoHook: boolean;
  sessionInject: InitInjectMode;
  liteLLM?: InitLiteLLMSetup;
  date?: string;
}): string {
  const isGlobal = options.scope === 'global';
  const lines: string[] = [
    '# Memorix configuration',
    '#',
    '# Primary user-facing config lives in TOML. Legacy YAML/.env files are still read for compatibility.',
    `# Generated by: memorix init${isGlobal ? ' --global' : ' --project'}`,
    `# Date: ${options.date ?? new Date().toISOString().split('T')[0]}`,
    '#',
    isGlobal
      ? '# Global config may store local credentials because it stays outside project git.'
      : '# Project config should not store credentials. Keep credentials in global config or launcher secrets.',
    '',
  ];

  lines.push('[agent]');
  lines.push('# Optional memcode coding-agent lane.');
  lines.push('# Leave unset to use memcode login/model settings or the memory.llm fallback.');
  lines.push('# provider = "deepseek"');
  lines.push('# model = "deepseek-chat"');
  lines.push('# base_url = "https://api.deepseek.com/v1"');
  if (isGlobal) {
    lines.push('# api_key = "..."');
  }
  lines.push('');

  if (options.llmProvider !== 'none') {
    lines.push('[memory.llm]');
    lines.push(`provider = "${options.llmProvider === 'custom' ? 'openai' : options.llmProvider}"`);
    if (options.llmProvider === 'openai') {
      lines.push('model = "gpt-4o-mini"');
    } else if (options.llmProvider === 'anthropic') {
      lines.push('model = "claude-3-haiku-20240307"');
    } else if (options.llmProvider === 'openrouter') {
      lines.push('# model = "openai/gpt-4o-mini"');
    } else if (options.llmProvider === 'requesty') {
      lines.push('# model = "openai/gpt-4o-mini"');
    } else if (options.llmProvider === 'apiroute') {
      lines.push('model = "deepseek-v4.1-flash"');
    } else if (options.llmProvider === 'cheaperinference') {
      lines.push('model = "gpt-5.4-mini"');
    } else if (options.llmProvider === 'runcrate') {
      lines.push('model = "deepseek-ai/DeepSeek-V4.1-Flash"');
    } else if (options.llmProvider === 'morse') {
      lines.push('model = "z-ai/glm-5.3-flash"');
    } else if (options.llmProvider === 'atlascloud') {
      lines.push('model = "deepseek-ai/deepseek-v3.2"');
    } else if (options.llmProvider === 'atlara') {
      lines.push('model = "DeepSeek-V4.1-Flash"');
    } else if (options.llmProvider === 'hopscotch') {
      lines.push('model = "z-ai/glm-5.3"');
    } else if (options.llmProvider === 'litellm') {
      lines.push('# A model alias from your proxy\'s config. The key comes from LITELLM_API_KEY and is optional.');
      lines.push(options.liteLLM?.chatModel
        ? `model = "${options.liteLLM.chatModel}"`
        : '# model = "your-proxy-alias"');
      lines.push(`base_url = "${options.liteLLM?.baseUrl || LITELLM_DEFAULT_BASE_URL}"`);
    }
    if (options.llmProvider === 'custom') {
      lines.push('# OpenAI-compatible endpoint, for example DashScope, DeepSeek, Ollama, or an internal gateway.');
      lines.push('# model = "your-model-name"');
      lines.push('# base_url = "https://your-provider.example/v1"');
    }
    if (isGlobal) {
      lines.push('# api_key = "..."');
    }
    lines.push('');
  }

  lines.push('[embedding]');
  lines.push(`provider = "${options.embeddingProvider}"`);
  if (options.embeddingProvider === 'litellm') {
    lines.push('# An embedding alias on your LiteLLM proxy. The key comes from LITELLM_API_KEY and is optional.');
    lines.push(options.liteLLM?.embeddingModel
      ? `model = "${options.liteLLM.embeddingModel}"`
      : '# model = "your-embedding-alias"');
    lines.push(`base_url = "${options.liteLLM?.baseUrl || LITELLM_DEFAULT_BASE_URL}"`);
  }
  if (options.embeddingProvider === 'api') {
    lines.push('# OpenAI-compatible embedding endpoint. This key is independent from memory.llm and agent.');
    lines.push('# model = "text-embedding-3-small"');
    lines.push('# base_url = "https://api.openai.com/v1"');
    if (isGlobal) {
      lines.push('# api_key = "..."');
    }
  }
  lines.push('');

  lines.push('[rerank]');
  lines.push('# Optional HTTP rerank against any Cohere-compatible /rerank API.');
  lines.push('# provider = "http"');
  lines.push('# model = "rerank-model"');
  lines.push('# base_url inherits [memory.llm] when unset.');
  if (isGlobal) {
    lines.push('# Bearer inherits the memory LLM key only when that endpoint matches.');
    lines.push('# A different rerank URL needs MEMORIX_RERANK_API_KEY.');
  }
  lines.push('');

  lines.push('[git]');
  lines.push(`auto_hook = ${options.gitAutoHook}`);
  lines.push('ingest_on_commit = true');
  lines.push('max_diff_size = 500');
  lines.push('skip_merge_commits = true');
  lines.push('# exclude_patterns = ["*.lock", "dist/**"]');
  lines.push('');

  lines.push('[memory]');
  lines.push(`inject = "${options.sessionInject}"`);
  lines.push('sync_advisory = true');
  lines.push('auto_cleanup = true');
  lines.push('formation = "active"');
  lines.push('');

  lines.push('[server]');
  lines.push('transport = "stdio"');
  lines.push('dashboard = true');
  lines.push('dashboard_port = 3210');
  lines.push('');

  return lines.join('\n');
}
