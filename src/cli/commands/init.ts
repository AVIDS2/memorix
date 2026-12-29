/**
 * CLI Command: memorix init
 *
 * Interactive generator for TOML configuration.
 * Supports both machine-level defaults and project-level overrides.
 */

import { getProviderDefaults } from '../../config/provider-registry.js';
import { defineCommand } from 'citty';
import * as p from '@clack/prompts';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  getInitConfigFilename,
  getInitProjectConfigFilename,
  getInitScopeDescription,
  getInitTargetDir,
  resolveInitScope,
  type InitScope,
} from './init-shared.js';
import { discoverLiteLLMModels, LITELLM_DEFAULT_BASE_URL, type LiteLLMModels } from '../../llm/litellm.js';

type InitLlmProvider = 'none' | 'openai' | 'anthropic' | 'openrouter' | 'requesty' | 'apiroute' | 'cheaperinference' | 'runcrate' | 'morse' | 'atlascloud' | 'atlara' | 'hopscotch' | 'anubisrouter' | 'trustedrouter' | 'litellm' | 'custom';
type InitEmbeddingProvider = 'off' | 'api' | 'fastembed' | 'litellm';
type InitInjectMode = 'minimal' | 'full' | 'silent' | 'auto';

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
    defaults: {
      type: 'boolean',
      description: 'Create a starter TOML without questions. Keep an existing file unchanged.',
    },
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

    let selectedScope: InitScope | undefined = args.defaults ? 'global' : undefined;
    if (!args.global && !args.project && !args.defaults) {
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
      process.exitCode = 1;
      p.outro('Cancelled.');
      return;
    }

    const isGlobal = scope === 'global';
    const targetDir = getInitTargetDir(scope, process.cwd(), homedir());
    const targetPath = path.join(targetDir, isGlobal ? getInitConfigFilename() : getInitProjectConfigFilename());

    p.log.info(getInitScopeDescription(scope));

    if (args.defaults) {
      const content = buildInitTomlConfig({ scope, llmProvider: 'none', embeddingProvider: 'off',
        gitAutoHook: false, sessionInject: 'minimal' });
      mkdirSync(targetDir, { recursive: true });
      try {
        writeFileSync(targetPath, content, { flag: 'wx', encoding: 'utf8', mode: 0o600 });
        p.log.success('Created ' + targetPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        p.log.info('Kept existing ' + targetPath);
      }
      p.outro('Check effective settings with memorix config models. Test local memory with memorix doctor verify.');
      return;
    }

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
        { value: 'openai', label: 'OpenAI', hint: getProviderDefaults('openai').model },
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
        { value: 'anubisrouter', label: 'Anubis Router', hint: 'multi-provider' },
        { value: 'trustedrouter', label: 'TrustedRouter', hint: 'multi-provider' },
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
      message: 'Memory injection mode:',
      options: [
        { value: 'minimal', label: 'Minimal', hint: 'one-line hint (default)' },
        { value: 'auto', label: 'Auto', hint: 'Relevant project evidence on supported prompt hooks' },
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

    mkdirSync(targetDir, { recursive: true });
    writeFileSync(targetPath, tomlContent, { encoding: 'utf8', mode: 0o600 });
    p.log.success('Created ' + targetPath);
    p.log.info('Set private api_key values in ~/.memorix/config.toml. Run memorix config models to check overrides.');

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
  lines.push('# thinking = "off" # off, minimal, low, medium, high, xhigh');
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
    lines.push('# thinking = "off" # off, minimal, low, medium, high, xhigh');
    lines.push('# enabled = false # disable memory model calls even when an API key is present');
    lines.push(`provider = "${options.llmProvider === 'custom' ? 'openai' : options.llmProvider}"`);
    if (options.llmProvider === 'openai') {
      lines.push(`model = "${getProviderDefaults('openai').model}"`);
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
    } else if (options.llmProvider === 'anubisrouter') {
      lines.push('model = "deepseek/deepseek-v4.1-flash"');
    } else if (options.llmProvider === 'trustedrouter') {
      lines.push('model = "deepseek/deepseek-v4-flash"');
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
    lines.push('# api_key = "..." # dedicated key for a different endpoint');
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

  if (isGlobal) {
    lines.push('# mcp_media_generation = false', '# mcp_media_transcription = false', '',
      '# [media.minimax]', '# region = "global"', '# api_key = "..."', '# cn_api_key = "..."',
      '# image_model = "image-01"', '# video_model = "MiniMax-H3"', '',
      '# [media.transcription]', '# provider = "openai"', '# model = "gpt-4o-transcribe"',
      '# openai_api_key = "..."', '# groq_api_key = "..."', '');
  }
  return lines.join('\n');
}
