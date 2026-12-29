/**
 * CLI Command: memorix setup
 *
 * One command for installing the best available Memorix integration for an
 * agent host. Plugin-capable hosts receive plugin packages; other hosts get
 * host-native MCP config, rules, and hooks where supported.
 */

import { defineCommand } from 'citty';
import * as p from '@clack/prompts';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import type { AgentName } from '../../hooks/types.js';
import type { MCPConfigAdapter, MCPServerEntry } from '../../types.js';
import { ClaudeCodeMCPAdapter } from '../../workspace/mcp-adapters/claude-code.js';
import { CodexMCPAdapter } from '../../workspace/mcp-adapters/codex.js';
import { CursorMCPAdapter } from '../../workspace/mcp-adapters/cursor.js';
import { WindsurfMCPAdapter } from '../../workspace/mcp-adapters/windsurf.js';
import { CopilotNativeMCPAdapter } from '../../workspace/mcp-adapters/copilot.js';
import { AntigravityMCPAdapter } from '../../workspace/mcp-adapters/antigravity.js';
import { GeminiCLIMCPAdapter } from '../../workspace/mcp-adapters/gemini-cli.js';
import { OpenClawMCPAdapter } from '../../workspace/mcp-adapters/openclaw.js';
import { HermesMCPAdapter, resolveHermesHome } from '../../workspace/mcp-adapters/hermes.js';
import { OmpMCPAdapter } from '../../workspace/mcp-adapters/omp.js';
import { PiMCPAdapter } from '../../workspace/mcp-adapters/pi.js';
import { KiroMCPAdapter } from '../../workspace/mcp-adapters/kiro.js';
import { OpenCodeMCPAdapter } from '../../workspace/mcp-adapters/opencode.js';
import { TraeMCPAdapter } from '../../workspace/mcp-adapters/trae.js';
import { DshMCPAdapter } from '../../workspace/mcp-adapters/dsh.js';
import { QwenMCPAdapter } from '../../workspace/mcp-adapters/qwen.js';
import { ClineMCPAdapter } from '../../workspace/mcp-adapters/cline.js';
import { DevinMCPAdapter } from '../../workspace/mcp-adapters/devin.js';
import { WorkbuddyMCPAdapter } from '../../workspace/mcp-adapters/workbuddy.js';
import { CodeBuddyMCPAdapter } from '../../workspace/mcp-adapters/codebuddy.js';
import { GrokMCPAdapter } from '../../workspace/mcp-adapters/grok.js';
import {
  getSetupAgentTargets as readSetupAgentTargets,
  getSetupIntegrationRows as readSetupIntegrationRows,
  PROMPT_RECALL_EVENTS,
  userOnlyTargets,
} from '../../integrations/registry.js';
import { OFFICIAL_MEMORIX_SKILLS } from '../../hooks/official-skills.js';
import { automaticSetupError, enableAutomaticMemory, firstRunRecall } from './automatic-memory.js';
import { applyHostHookSettings, hostTimeoutSeconds } from '../../hooks/installers/host-settings.js';
import { getCliVersion } from '../version.js';
import { directMcpContent, directTargets } from './direct-mcp.js';
import { loadTomlConfig } from '../../config/toml-loader.js';

export type SetupAgent = AgentName | 'all';
export type SetupMcpTransport = 'stdio' | 'http' | 'none';
export type SetupAction =
  | 'plugin-package'
  | 'extension-package'
  | 'pi-package'
  | 'openclaw-bundle'
  | 'antigravity-plugin'
  | 'hermes-plugin'
  | 'omp-package'
  | 'codebuddy-plugin'
  | 'project-guidance'
  | 'skills'
  | 'hooks'
  | 'mcp-stdio'
  | 'http-control-plane'
  | 'opencode-local-plugin';

export interface SetupPlan {
  direct?: 'add' | 'remove';
  agent: SetupAgent;
  mcp: SetupMcpTransport;
  actions: SetupAction[];
  includeHooks: boolean;
  includeRules: boolean;
  includePlugin: boolean;
}

export interface PluginInstallOptions {
  agent: Extract<AgentName, 'claude' | 'codex' | 'copilot'>;
  homeDir?: string;
  includeHooks?: boolean;
}

export interface PluginInstallResult {
  agent: 'claude' | 'codex' | 'copilot';
  pluginPath: string;
  marketplacePath?: string;
  marketplaceRoot?: string;
  installHint: string;
}

export interface GeminiExtensionInstallOptions {
  homeDir?: string;
}

export interface GeminiExtensionInstallResult {
  agent: 'gemini-cli';
  extensionPath: string;
  installHint: string;
}

export interface AntigravityPluginInstallOptions {
  homeDir?: string;
  projectRoot?: string;
  global?: boolean;
  includeHooks?: boolean;
}

export interface AntigravityPluginInstallResult {
  agent: 'antigravity';
  pluginPath: string;
  installHint: string;
}

export interface McpConfigInstallResult {
  agent: AgentName;
  configPath: string;
  transport: Exclude<SetupMcpTransport, 'none'>;
}

export interface PiPackageInstallOptions {
  packageDir?: string;
  homeDir?: string;
  global?: boolean;
}

export interface PiPackageInstallResult {
  agent: 'pi';
  packagePath: string;
  installHint: string;
}

export interface OpenClawBundleInstallOptions {
  homeDir?: string;
  includeHooks?: boolean;
}

export interface OpenClawBundleInstallResult {
  agent: 'openclaw';
  bundlePath: string;
  installHint: string;
}

export interface HermesPluginInstallOptions {
  homeDir?: string;
}

export interface HermesPluginInstallResult {
  agent: 'hermes';
  hermesHome: string;
  pluginPath: string;
  configPath: string;
  installHint: string;
}

export interface OmpPackageInstallOptions {
  packageDir?: string;
  homeDir?: string;
  global?: boolean;
}

export interface OmpPackageInstallResult {
  agent: 'omp';
  packagePath: string;
  installHint: string;
}

export interface CodeBuddyPluginInstallOptions {
  homeDir?: string;
  includeHooks?: boolean;
}

export interface CodeBuddyPluginInstallResult {
  agent: 'codebuddy';
  pluginPath: string;
  marketplacePath: string;
  marketplaceRoot: string;
  installHint: string;
}

const PLUGIN_PACKAGE_AGENTS = new Set<AgentName>(['claude', 'codex', 'copilot']);
// Only Gemini itself can register an extension. A copied manifest alone is
// ignored by recent clients. This checks ownership, not runtime activation.
export function hasGeminiRegistration(home = homedir()): boolean {
  const dir = path.join(home, '.gemini', 'extensions', 'memorix');
  try {
    const receipt = JSON.parse(readFileSync(path.join(dir, '.gemini-extension-install.json'), 'utf8'));
    return typeof receipt?.source === 'string' && !!receipt.source && typeof receipt.type === 'string'
      && existsSync(path.join(dir, 'gemini-extension.json'));
  } catch { return false; }
}
const PI_PACKAGE_AGENTS = new Set<AgentName>(['pi']);
const OPENCLAW_BUNDLE_AGENTS = new Set<AgentName>(['openclaw']);
const ANTIGRAVITY_PLUGIN_AGENTS = new Set<AgentName>(['antigravity']);
const HERMES_PLUGIN_AGENTS = new Set<AgentName>(['hermes']);
const OMP_PACKAGE_AGENTS = new Set<AgentName>(['omp']);
const CODEBUDDY_PLUGIN_AGENTS = new Set<AgentName>(['codebuddy']);
// These hosts have a native package/plugin surface. Their default setup must not
// create project-local fallback files beside the user's own agent configuration.
const PACKAGE_OWNED_INTEGRATION_AGENTS = new Set<AgentName>(['codex', 'codebuddy', 'antigravity', 'openclaw', 'hermes', 'omp']);
const SUPPORTED_SETUP_AGENTS: AgentName[] = readSetupAgentTargets();

export function getSetupAgentTargets(): AgentName[] {
  return [...SUPPORTED_SETUP_AGENTS];
}

export const getSetupIntegrationRows = readSetupIntegrationRows;

export function promptRecallHint(plan: SetupPlan): string {
  if (plan.agent === 'cursor') {
    return 'Cursor reads memory through MCP. No automatic prompt injection. For device settings use local stdio memorix_project_context with format "prompt".';
  }
  if (plan.agent === 'all' || !PROMPT_RECALL_EVENTS[plan.agent]) {
    return 'No automatic prompt recall in this integration.';
  }
  if (!plan.includeHooks) {
    return 'No prompt hook installed by this setup. MCP tools alone require agent calls.';
  }
  return 'Optional prompt recall: review the host hook and set inject = "auto" under [memory] in memorix.toml.';
}

export function buildSetupPlan(options: {
  agent: SetupAgent;
  mcp?: SetupMcpTransport;
  hooks?: boolean;
  rules?: boolean;
  plugin?: boolean;
  global?: boolean;
  mcpOnly?: boolean;
  remove?: boolean;
}): SetupPlan {
  if (options.mcpOnly) {
    const { agent, mcp = 'stdio' } = options;
    if (agent === 'all' || !directTargets.has(agent) || mcp === 'none') {
      throw new Error('Choose a single supported --mcp-only target with stdio or http. See memorix setup --list.');
    }
    if (!options.global && userOnlyTargets.has(agent)) throw new Error(agent + ' requires --global for MCP.');
    return { agent, mcp, actions: [mcp === 'stdio' ? 'mcp-stdio' : 'http-control-plane'],
      direct: options.remove ? 'remove' : 'add', includePlugin: false, includeHooks: false, includeRules: false };
  }
  // Grok MCP stays host-owned by default (`grok mcp`). An explicit
  // `--mcp http` is the exception: write the shared control-plane URL.
  const mcp = options.agent === 'grok'
    ? (options.mcp === 'http' ? 'http' : 'none')
    : options.mcp ?? 'stdio';
  const actions: SetupAction[] = [];
  // Only an explicit request may create a project Codex config. A plugin
  // installation is user-scoped and owns its own skills and hooks.
  if (options.agent === 'codex') {
    const includePlugin = Boolean(options.global && (options.plugin ?? true));
    if (options.global) {
      if (mcp === 'stdio') actions.push('mcp-stdio');
      if (mcp === 'http') actions.push('http-control-plane');
      if (includePlugin) actions.push('plugin-package');
    }
    return { agent: options.agent, mcp, actions, includePlugin,
      includeHooks: includePlugin && (options.hooks ?? true), includeRules: false };
  }
  const isPackageOwnedAgent = options.agent !== 'all' && PACKAGE_OWNED_INTEGRATION_AGENTS.has(options.agent);
  const standaloneSkills = options.agent === 'cline' || options.agent === 'devin';
  const includeHooks = !standaloneSkills && options.agent !== 'workbuddy' && (options.hooks ?? true);
  // Plugin guidance already travels with these hosts. Do not also append a
  // second set of instructions to the user's global CLAUDE.md or GEMINI.md.
  const registeredGemini = options.agent === 'gemini-cli' && options.global && hasGeminiRegistration();
  const bundledGuidance = options.global && options.plugin !== false &&
    (options.agent === 'claude' || registeredGemini);
  const includeRules = !standaloneSkills && !bundledGuidance && !(options.agent === 'workbuddy' && options.global) && (options.rules ?? true);

  if (mcp === 'stdio') actions.push('mcp-stdio');
  if (mcp === 'http') actions.push('http-control-plane');
  if (standaloneSkills && options.rules !== false && (options.agent !== 'cline' || options.global)) actions.push('skills');

  const wantsPlugin = options.plugin ?? true;
  if (wantsPlugin && options.agent !== 'all') {
    if (options.agent === 'opencode') {
      actions.push('opencode-local-plugin');
    } else if (PLUGIN_PACKAGE_AGENTS.has(options.agent) && options.global) {
      actions.push('plugin-package');
    } else if (registeredGemini) {
      actions.push('extension-package');
    } else if (PI_PACKAGE_AGENTS.has(options.agent)) {
      actions.push('pi-package');
    } else if (OPENCLAW_BUNDLE_AGENTS.has(options.agent)) {
      actions.push('openclaw-bundle');
    } else if (ANTIGRAVITY_PLUGIN_AGENTS.has(options.agent)) {
      actions.push('antigravity-plugin');
    } else if (HERMES_PLUGIN_AGENTS.has(options.agent)) {
      actions.push('hermes-plugin');
    } else if (OMP_PACKAGE_AGENTS.has(options.agent)) {
      actions.push('omp-package');
    } else if (CODEBUDDY_PLUGIN_AGENTS.has(options.agent) && options.global) {
      actions.push('codebuddy-plugin');
    }
  }

  if (!isPackageOwnedAgent && includeRules) actions.push('project-guidance');
  if (!isPackageOwnedAgent && includeHooks) actions.push('hooks');

  return { agent: options.agent, mcp, actions, includeHooks, includeRules, includePlugin: wantsPlugin };
}

function findPackageRoot(start = path.dirname(fileURLToPath(import.meta.url))): string {
  let dir = start;
  for (let i = 0; i < 8; i++) {
    if (
      existsSync(path.join(dir, 'package.json')) &&
      existsSync(path.join(dir, 'plugins'))
    ) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}

async function copyDir(source: string, destination: string): Promise<void> {
  await rm(destination, { recursive: true, force: true });
  await mkdir(destination, { recursive: true });
  const entries = await readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    const src = path.join(source, entry.name);
    const dest = path.join(destination, entry.name);
    if (entry.isDirectory()) {
      await copyDir(src, dest);
    } else {
      await mkdir(path.dirname(dest), { recursive: true });
      await copyFile(src, dest);
    }
  }
}

async function writeOfficialSkills(skillsRoot: string): Promise<string[]> {
  const written: string[] = [];
  for (const skill of OFFICIAL_MEMORIX_SKILLS) {
    const skillPath = path.join(skillsRoot, skill.name, 'SKILL.md');
    await mkdir(path.dirname(skillPath), { recursive: true });
    await writeFile(skillPath, skill.content, 'utf-8');
    written.push(skillPath);
  }
  return written;
}

async function stripHookCaptureFromPlugin(pluginPath: string, agent: PluginInstallOptions['agent']): Promise<void> {
  await rm(path.join(pluginPath, 'hooks'), { recursive: true, force: true });

  const manifestPath = agent === 'claude'
    ? path.join(pluginPath, '.claude-plugin', 'plugin.json')
    : agent === 'codex'
      ? path.join(pluginPath, '.codex-plugin', 'plugin.json')
      : path.join(pluginPath, 'plugin.json');

  try {
    const manifest = JSON.parse(await readFile(manifestPath, 'utf-8')) as Record<string, unknown>;
    delete manifest.hooks;

    const iface = manifest.interface;
    if (iface && typeof iface === 'object' && !Array.isArray(iface)) {
      const record = iface as Record<string, unknown>;
      if (Array.isArray(record.capabilities)) {
        record.capabilities = record.capabilities.filter((capability) => capability !== 'Hooks');
      }
    }

    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
  } catch {
    // Older or third-party plugin templates may not have a manifest at this path.
  }
}

async function stampCodexPluginVersion(pluginPath: string): Promise<void> {
  const manifestPath = path.join(pluginPath, '.codex-plugin', 'plugin.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf-8')) as Record<string, unknown>;
  if (manifest.name !== 'memorix') {
    throw new Error(`Unexpected Codex plugin manifest at ${manifestPath}`);
  }

  manifest.version = getCliVersion();
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf-8');
}

async function stripHookCaptureFromOpenClawBundle(bundlePath: string): Promise<void> {
  await rm(path.join(bundlePath, 'hooks'), { recursive: true, force: true });

  const manifestPath = path.join(bundlePath, '.codex-plugin', 'plugin.json');
  try {
    const manifest = JSON.parse(await readFile(manifestPath, 'utf-8')) as Record<string, unknown>;
    delete manifest.hooks;

    const iface = manifest.interface;
    if (iface && typeof iface === 'object' && !Array.isArray(iface)) {
      const record = iface as Record<string, unknown>;
      if (Array.isArray(record.capabilities)) {
        record.capabilities = record.capabilities.filter((capability) => capability !== 'Hooks');
      }
    }

    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
  } catch {
    // Compatible bundle templates may omit a manifest in local development builds.
  }
}

function mergeHermesPluginEnabled(existingContent: string | null, pluginName: string): string {
  const config = hermesSettings(existingContent);
  const pluginsValue = config.plugins;
  const plugins = pluginsValue && typeof pluginsValue === 'object' && !Array.isArray(pluginsValue)
    ? pluginsValue as Record<string, unknown>
    : {};
  const enabled = Array.isArray(plugins.enabled)
    ? plugins.enabled.filter((value): value is string => typeof value === 'string')
    : [];

  if (!enabled.includes(pluginName)) enabled.push(pluginName);

  return stringifyYaml({
    ...config,
    plugins: {
      ...plugins,
      enabled,
    },
  }, { lineWidth: -1 });
}

function relativePosix(from: string, to: string): string {
  let rel = path.relative(from, to).replace(/\\/g, '/');
  if (!rel.startsWith('./') && !rel.startsWith('../')) rel = `./${rel}`;
  return rel;
}

export type McpConfigAgent = Exclude<AgentName, 'memcode'>;

export function getMcpAdapter(agent: McpConfigAgent): MCPConfigAdapter {
  const adapters: Record<McpConfigAgent, MCPConfigAdapter> = {
    claude: new ClaudeCodeMCPAdapter(),
    codex: new CodexMCPAdapter(),
    codebuddy: new CodeBuddyMCPAdapter(),
    cursor: new CursorMCPAdapter(),
    windsurf: new WindsurfMCPAdapter(),
    copilot: new CopilotNativeMCPAdapter(),
    antigravity: new AntigravityMCPAdapter(),
    'gemini-cli': new GeminiCLIMCPAdapter(),
    openclaw: new OpenClawMCPAdapter(),
    hermes: new HermesMCPAdapter(),
    omp: new OmpMCPAdapter(),
    pi: new PiMCPAdapter(),
    kiro: new KiroMCPAdapter(),
    opencode: new OpenCodeMCPAdapter(),
    trae: new TraeMCPAdapter(),
    dsh: new DshMCPAdapter(),
    qwen: new QwenMCPAdapter(),
    cline: new ClineMCPAdapter(),
    devin: new DevinMCPAdapter(),
    workbuddy: new WorkbuddyMCPAdapter(),
    grok: new GrokMCPAdapter(),
  };
  return adapters[agent];
}

export const MEMORIX_HTTP_MCP_URL = 'http://localhost:3211/mcp';

// Both read the user-level config only: a repository must not be able to
// redirect the MCP routes that setup writes into agent configs.
function configuredMcpUrl(): string {
  const server = loadTomlConfig().server;
  if (server?.mcp_url !== undefined) {
    const value = server.mcp_url;
    if (typeof value !== 'string' || !URL.canParse(value) || /[\s"\\]/.test(value)) {
      throw new Error('Invalid [server] mcp_url');
    }
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('[server] mcp_url must use HTTP(S) without embedded credentials');
    }
    return value;
  }
  if (server?.port === undefined) return MEMORIX_HTTP_MCP_URL;
  if (!Number.isInteger(server.port) || server.port < 1 || server.port > 65535) {
    throw new Error('Invalid [server] port');
  }
  return `http://localhost:${server.port}/mcp`;
}

export function configuredMcpTransport(): 'stdio' | 'http' {
  return loadTomlConfig().server?.transport === 'http' ? 'http' : 'stdio';
}

/** OpenClaw spawns without a shell. Windows cannot exec npm's .cmd shim. */
export function openClawNodeEntry(): string | undefined {
  if (process.platform !== 'win32') return;
  const entry = fileURLToPath(import.meta.url).replace(/index-runtime\.js$/i, 'index.js');
  return /[\\/]dist[\\/]cli[\\/]index\.js$/i.test(entry) ? entry : undefined;
}

function useOpenClawLauncher(server: MCPServerEntry): void {
  const entry = openClawNodeEntry();
  if (!entry || server.url) return;
  server.command = process.execPath;
  server.args = [entry, ...server.args];
}

export function buildMemorixServer(mcp: Exclude<SetupMcpTransport, 'none'>): MCPServerEntry {
  if (mcp === 'http') {
    return {
      name: 'memorix',
      command: '',
      args: [],
      url: configuredMcpUrl(),
    };
  }

  return {
    name: 'memorix',
    command: 'memorix',
    // The installed surface must expose every tool the generated guidance
    // teaches. lite covers the full taught set; micro would hide half of it.
    args: ['serve', '--mode', 'lite'],
  };
}

const HTTP_MCP_TYPE_REQUIRED_AGENTS = new Set<AgentName>(['claude', 'codebuddy']);

export interface RewriteBundledMcpOptions {
  preserveUrl?: string;
  agent?: AgentName;
}

function shouldWriteHttpMcpType(
  root: string,
  fileName: string,
  options?: RewriteBundledMcpOptions,
): boolean {
  if (fileName !== '.mcp.json') return false;
  if (options?.agent !== undefined) {
    return HTTP_MCP_TYPE_REQUIRED_AGENTS.has(options.agent);
  }
  return (
    existsSync(path.join(root, '.claude-plugin', 'plugin.json')) ||
    existsSync(path.join(root, '.codebuddy-plugin', 'plugin.json'))
  );
}

function toHttpMemorixServer(
  existing: Record<string, unknown>,
  requireHttpType = false,
): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  if (requireHttpType || typeof existing.type === 'string') {
    next.type = 'http';
  }
  next.url = configuredMcpUrl();
  if (existing.alwaysLoad === true) next.alwaysLoad = true;
  return next;
}

/**
 * Rewrite a copied plugin/extension MCP manifest from stdio `memorix serve`
 * to the shared HTTP control plane. Leaves unrelated keys intact.
 */
export async function rewriteBundledMemorixMcpToHttp(
  root: string,
  options?: RewriteBundledMcpOptions,
): Promise<string[]> {
  const candidates = ['.mcp.json', 'mcp_config.json', 'gemini-extension.json'];
  const rewritten: string[] = [];

  for (const fileName of candidates) {
    const filePath = path.join(root, fileName);
    if (!existsSync(filePath)) continue;
    let doc: unknown;
    try {
      doc = JSON.parse(await readFile(filePath, 'utf-8'));
    } catch {
      continue;
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) continue;
    const record = doc as Record<string, unknown>;
    const servers = record.mcpServers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) continue;
    const serverMap = servers as Record<string, unknown>;
    const existing = serverMap.memorix;
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) continue;
    const requireHttpType = shouldWriteHttpMcpType(root, fileName, options);
    serverMap.memorix = toHttpMemorixServer(existing as Record<string, unknown>, requireHttpType);
    if (options?.preserveUrl) (serverMap.memorix as Record<string, unknown>).url = options.preserveUrl;
    await writeFile(filePath, JSON.stringify(record, null, 2) + '\n', 'utf-8');
    rewritten.push(filePath);
  }

  return rewritten;
}

function mergeJsonMcpConfig(existingContent: string | null, generatedContent: string, configPath?: string): string {
  let generated: Record<string, unknown>;
  try {
    generated = JSON.parse(generatedContent);
  } catch {
    return generatedContent.endsWith('\n') ? generatedContent : `${generatedContent}\n`;
  }

  let existing: Record<string, unknown> = {};
  if (existingContent && existingContent.trim()) {
    // Never replace a config we cannot parse (e.g. JSONC with comments or
    // trailing commas): overwriting would silently destroy the user's other
    // settings. Stop and let the user fix or merge the file by hand.
    let parsed: unknown;
    try {
      parsed = JSON.parse(existingContent);
    } catch {
      throw new Error('Refusing to overwrite MCP config ' + (configPath ?? '') + ': existing content is not valid JSON. Fix it, then re-run setup.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(
        `Refusing to overwrite MCP config${configPath ? ` ${configPath}` : ''}: existing JSON is not an object.`,
      );
    }
    existing = parsed as Record<string, unknown>;
  }

  const merged: Record<string, unknown> = { ...existing };
  for (const key of ['mcpServers', 'mcp_servers', 'servers', 'mcp'] as const) {
    const generatedValue = generated[key];
    if (generatedValue && typeof generatedValue === 'object' && !Array.isArray(generatedValue)) {
      const existingValue = existing[key];
      if (existingValue !== undefined && (!existingValue || typeof existingValue !== 'object' || Array.isArray(existingValue))) {
        throw new Error('Refusing to replace invalid ' + key + ' in ' + configPath);
      }
      const existingRecord = existingValue && typeof existingValue === 'object' && !Array.isArray(existingValue)
        ? existingValue as Record<string, unknown>
        : {};
      const generatedRecord = generatedValue as Record<string, unknown>;
      const mergedRecord = { ...existingRecord, ...generatedRecord };

      // Preserve host-specific options and user tool restrictions on repeated setup.
      if (key === 'mcpServers' && generatedRecord.memorix && existingRecord.memorix) {
        const old = existingRecord.memorix;
        if (typeof old !== 'object' || Array.isArray(old)) throw new Error('Invalid memorix server entry in ' + configPath);
        const kept = { ...old } as Record<string, unknown>;
        for (const field of ['type', 'command', 'args', 'url', 'httpUrl', 'serverUrl']) delete kept[field];
        const replacement = generatedRecord.memorix as Record<string, unknown>;
        if (replacement.command) delete kept.headers;
        else {
          delete kept.env;
          delete kept.cwd;
          if (!['url', 'httpUrl', 'serverUrl'].some(field => replacement[field] && replacement[field] === (old as Record<string, unknown>)[field])) delete kept.headers;
        }
        for (const field of Object.keys(replacement)) delete kept[field];
        mergedRecord.memorix = { ...kept, ...replacement };
      }

      if (key === 'mcp' && generatedRecord.memorix) {
        const nested = 'servers' in existingRecord;
        const servers = nested ? existingRecord.servers : existingRecord;
        if (!servers || typeof servers !== 'object' || Array.isArray(servers) || (nested && 'memorix' in existingRecord)) {
          throw new Error('Existing OpenCode MCP settings preserved. Check mcp.servers in ' + configPath);
        }
        const current = (servers as Record<string, unknown>).memorix;
        const next = generatedRecord.memorix as Record<string, unknown>;
        if (current !== undefined && (!current || typeof current !== 'object' || Array.isArray(current))) {
          throw new Error('Existing OpenCode MCP entry preserved in ' + configPath);
        }
        const options = { ...current } as Record<string, unknown>;
        if (next.command) {
          delete options.url;
          delete options.headers;
        } else {
          delete options.command;
          delete options.environment;
          if (options.url !== next.url) delete options.headers;
        }
        const updated = { ...options, ...next };
        if (nested) {
          delete mergedRecord.memorix;
          mergedRecord.servers = { ...servers, memorix: updated };
        } else mergedRecord.memorix = updated;
      } else if (key === 'mcp' && generatedRecord.servers && existingRecord.servers !== undefined) {
        const servers = existingRecord.servers;
        if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
          throw new Error('Refusing to replace invalid mcp.servers in ' + configPath);
        }
        const old = (servers as Record<string, unknown>).memorix;
        const next = (generatedRecord.servers as Record<string, unknown>).memorix;
        if (old && typeof old === 'object' && !Array.isArray(old)) {
          const options = { ...old } as Record<string, unknown>;
          for (const key of ['command', 'args', 'url', 'serverUrl', 'transport']) delete options[key];
          const url = (next as Record<string, unknown>).url;
          if (!url || url !== (old as Record<string, unknown>).url) delete options.headers;
          if (url) delete options.env;
          mergedRecord.servers = { ...servers, memorix: { ...options, ...next as object } };
        } else if (old !== undefined) {
          throw new Error('Existing OpenClaw MCP entry preserved in ' + configPath);
        } else mergedRecord.servers = { ...servers, memorix: next };
      }

      merged[key] = mergedRecord;
    }
  }

  if (generated.$schema && !merged.$schema) merged.$schema = generated.$schema;
  return JSON.stringify(merged, null, 2) + '\n';
}

function removeTomlSection(content: string, section: string): string {
  const lines = content.split(/\r?\n/);
  const output: string[] = [];
  let skipping = false;
  const sectionHeader = `[${section}]`;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === sectionHeader) {
      skipping = true;
      continue;
    }
    if (skipping && trimmed.startsWith('[') && trimmed.endsWith(']')) {
      skipping = false;
    }
    if (!skipping) output.push(line);
  }

  return output.join('\n').trimEnd();
}

function mergeTomlMcpConfig(existingContent: string | null, generatedContent: string): string {
  let content = existingContent ?? '';
  content = removeTomlSection(content, 'mcp_servers.memorix.env');
  content = removeTomlSection(content, 'mcp_servers.memorix');
  const parts = [content.trimEnd(), generatedContent.trim()].filter(Boolean);
  return `${parts.join('\n\n')}\n`;
}

type LegacyArtifactStatus = 'removed' | 'preserved' | 'missing';

export interface CodexLegacyMigrationResult {
  mcp: LegacyArtifactStatus;
  projectHooks: LegacyArtifactStatus;
  pluginFolder: LegacyArtifactStatus;
}

function getTomlSection(content: string, section: string): string | null {
  const lines = content.split(/\r?\n/);
  const header = `[${section}]`;
  const start = lines.findIndex((line) => line.trim() === header);
  if (start < 0) return null;

  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      end = index;
      break;
    }
  }

  return lines.slice(start + 1, end).join('\n');
}

function isLegacyCodexMemorixNodeServer(server: MCPServerEntry): boolean {
  if (server.name !== 'memorix' || server.command.trim().toLowerCase() !== 'node') return false;
  const startsMemorixStdio = server.args.some((arg) => arg.trim().toLowerCase() === 'serve');
  const sourceEntry = server.args.some((arg) => {
    const normalized = arg.replace(/\\/g, '/').toLowerCase();
    return /\/memorix\/dist\/cli\/index\.(?:[cm]?js)$/.test(normalized);
  });
  return startsMemorixStdio && sourceEntry;
}

function isOwnedLegacyCodexMcp(content: string): boolean {
  const section = getTomlSection(content, 'mcp_servers.memorix');
  if (section === null || getTomlSection(content, 'mcp_servers.memorix.env') !== null) return false;

  const allowedKeys = new Set(['command', 'args', 'type', 'startup_timeout_sec', 'tool_timeout_sec', 'enabled']);
  for (const rawLine of section.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const key = line.match(/^([A-Za-z0-9_]+)\s*=/)?.[1];
    if (!key || !allowedKeys.has(key)) return false;
  }

  const server = new CodexMCPAdapter().parse(content).find((entry) => entry.name === 'memorix');
  return Boolean(server && isLegacyCodexMemorixNodeServer(server));
}

/**
 * Codex plugins now own Memorix stdio MCP registration. Remove only the old
 * source-path form emitted by pre-plugin setup, never a user's custom server.
 */
export async function removeLegacyCodexMemorixMcpConfig(
  configPath = path.join(homedir(), '.codex', 'config.toml'),
): Promise<{ configPath: string; removed: boolean }> {
  let existingContent: string;
  try {
    existingContent = await readFile(configPath, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { configPath, removed: false };
  }

  if (!isOwnedLegacyCodexMcp(existingContent)) return { configPath, removed: false };

  let nextContent = removeTomlSection(existingContent, 'mcp_servers.memorix.env');
  nextContent = removeTomlSection(nextContent, 'mcp_servers.memorix');
  await writeFile(configPath, nextContent ? `${nextContent}\n` : '', 'utf-8');
  return { configPath, removed: true };
}

function isOwnedLegacyCodexHooks(content: string): boolean {
  try {
    const parsed = JSON.parse(content) as { hooks?: unknown };
    if (!parsed.hooks || typeof parsed.hooks !== 'object' || Array.isArray(parsed.hooks)) return false;
    // There was no ownership marker in the old project-local file. Treat any
    // timeout, matcher, extra field, or extra top-level metadata as user-owned
    // rather than guessing from a command prefix and deleting their config.
    if (Object.keys(parsed).some((key) => key !== 'hooks')) return false;
    const hooks = parsed.hooks as Record<string, unknown>;
    const allowedEntryKeys = new Set(['type', 'command', 'commandWindows']);
    let entryCount = 0;
    for (const entries of Object.values(hooks)) {
      if (!Array.isArray(entries) || entries.length === 0) return false;
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
        const record = entry as Record<string, unknown>;
        if (Object.keys(record).some((key) => !allowedEntryKeys.has(key))) return false;
        if (record.type !== 'command') return false;
        const commands = [record.command, record.commandWindows]
          .filter((command): command is string => typeof command === 'string');
        if (commands.length === 0 || !commands.every((command) => /^memorix(?:\.cmd)?\s+hook(?:\s|$)/i.test(command.trim()))) {
          return false;
        }
        entryCount += 1;
      }
    }
    return entryCount > 0;
  } catch {
    return false;
  }
}

async function removeOwnedLegacyCodexPluginFolder(homeDir: string): Promise<LegacyArtifactStatus> {
  const canonicalPath = path.join(homeDir, 'plugins', 'memorix');
  const legacyPath = path.join(homeDir, '.codex', 'plugins', 'memorix');
  if (!existsSync(legacyPath)) return 'missing';
  if (!existsSync(canonicalPath)) return 'preserved';

  try {
    const manifest = JSON.parse(await readFile(path.join(legacyPath, '.codex-plugin', 'plugin.json'), 'utf-8')) as Record<string, unknown>;
    const repository = String(manifest.repository ?? '');
    if (manifest.name !== 'memorix' || !repository.includes('github.com/AVIDS2/memorix')) return 'preserved';
    await rm(legacyPath, { recursive: true, force: true });
    return 'removed';
  } catch {
    return 'preserved';
  }
}

export async function migrateLegacyCodexIntegration(options: {
  homeDir?: string;
  projectRoot?: string;
} = {}): Promise<CodexLegacyMigrationResult> {
  const homeDir = options.homeDir ?? homedir();
  const projectRoot = options.projectRoot ?? process.cwd();
  const configPath = path.join(homeDir, '.codex', 'config.toml');
  let mcp: LegacyArtifactStatus = 'missing';

  try {
    const content = await readFile(configPath, 'utf-8');
    if (getTomlSection(content, 'mcp_servers.memorix') !== null) {
      mcp = (await removeLegacyCodexMemorixMcpConfig(configPath)).removed ? 'removed' : 'preserved';
    }
  } catch {
    mcp = 'missing';
  }

  const hooksPath = path.join(projectRoot, '.codex', 'hooks.json');
  let projectHooks: LegacyArtifactStatus = 'missing';
  try {
    const content = await readFile(hooksPath, 'utf-8');
    if (isOwnedLegacyCodexHooks(content)) {
      await rm(hooksPath, { force: true });
      projectHooks = 'removed';
    } else {
      projectHooks = 'preserved';
    }
  } catch {
    projectHooks = 'missing';
  }

  const pluginFolder = await removeOwnedLegacyCodexPluginFolder(homeDir);
  return { mcp, projectHooks, pluginFolder };
}

function hermesSettings(content: string | null): Record<string, unknown> {
  if (!content?.trim()) return {};
  try {
    const config = parseYaml(content);
    if (config && typeof config === 'object' && !Array.isArray(config)) {
      for (const key of ['plugins', 'mcp_servers']) {
        const value = config[key];
        if (value !== undefined && !(value && typeof value === 'object' && !Array.isArray(value))) throw new Error();
      }
      if (config.plugins?.enabled !== undefined && (!Array.isArray(config.plugins.enabled)
        || !config.plugins.enabled.every((value: unknown) => typeof value === 'string'))) throw new Error();
      return config;
    }
  } catch { /* Do not expose a parser excerpt containing user credentials. */ }
  throw new Error('Existing Hermes config.yaml preserved. Check YAML, plugins.enabled and mcp_servers before setup.');
}

function mergeYamlMcpConfig(existingContent: string | null, generatedContent: string): string {
  const existing = hermesSettings(existingContent);
  let generated: Record<string, unknown> = {};
  try {
    const loaded = parseYaml(generatedContent);
    generated = loaded && typeof loaded === 'object' && !Array.isArray(loaded)
      ? loaded as Record<string, unknown>
      : {};
  } catch {
    return generatedContent.endsWith('\n') ? generatedContent : `${generatedContent}\n`;
  }

  const existingServers = existing.mcp_servers && typeof existing.mcp_servers === 'object' && !Array.isArray(existing.mcp_servers)
    ? existing.mcp_servers as Record<string, unknown>
    : {};
  const generatedServers = generated.mcp_servers && typeof generated.mcp_servers === 'object' && !Array.isArray(generated.mcp_servers)
    ? generated.mcp_servers as Record<string, unknown>
    : {};

  const merged = {
    ...existing,
    ...generated,
    mcp_servers: {
      ...existingServers,
      ...generatedServers,
    },
  };

  return stringifyYaml(merged, { lineWidth: 0 });
}

/**
 * Merge the generated DeepSeek Harness patch rows into an existing
 * `cordis.patch.yml` without clobbering unrelated user patches.
 *
 * DSH patch files are lists of Cordis patch operations. Memorix owns exactly
 * the `@deepseek-ai/dsh-mcp-client` row whose config.serverName is `memorix`;
 * every other operation is user-owned and must survive the merge. When the
 * existing file is not a parseable list, the generated rows are appended to
 * the raw content instead of overwriting it.
 */
function mergeDshPatchConfig(existingContent: string | null, generatedContent: string): string {
  const generatedTrimmed = generatedContent.trimEnd();
  if (!existingContent?.trim()) {
    return generatedTrimmed.endsWith('\n') ? generatedTrimmed : `${generatedTrimmed}\n`;
  }

  const isMemorixInsertRow = (row: unknown): boolean => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
    const record = row as Record<string, unknown>;
    if (record.name !== '@deepseek-ai/dsh-mcp-client') return false;
    const config = record.config;
    return Boolean(
      config && typeof config === 'object' && !Array.isArray(config)
      && (config as Record<string, unknown>).serverName === 'memorix',
    );
  };

  const opContainsMemorixRow = (op: unknown): boolean => {
    if (!op || typeof op !== 'object' || Array.isArray(op)) return false;
    const insert = (op as Record<string, unknown>).insert;
    return Array.isArray(insert) && insert.some(isMemorixInsertRow);
  };

  let existingDocument: unknown;
  try {
    existingDocument = parseYaml(existingContent);
  } catch {
    return `${existingContent.trimEnd()}\n\n${generatedTrimmed}\n`;
  }
  if (!Array.isArray(existingDocument)) {
    // A scalar or mapping document is not a patch list — never rewrite it.
    return `${existingContent.trimEnd()}\n\n${generatedTrimmed}\n`;
  }

  const kept = existingDocument.filter((op) => !opContainsMemorixRow(op));
  const merged = [...kept, ...(parseYaml(generatedContent) as unknown[])];
  return stringifyYaml(merged, { lineWidth: 0 }) + '\n';
}

export async function installMcpConfig(options: {
  agent: McpConfigAgent;
  projectRoot?: string;
  global?: boolean;
  mcp: Exclude<SetupMcpTransport, 'none'>;
  direct?: 'add' | 'remove';
}): Promise<McpConfigInstallResult> {
  const adapter = getMcpAdapter(options.agent);
  const projectRoot = options.global ? undefined : (options.projectRoot ?? process.cwd());
  const configPath = adapter.getConfigPath(projectRoot);
  const server = buildMemorixServer(options.mcp);
  if (options.direct && options.mcp === 'stdio') server.args = ['serve', '--mode', 'micro'];
  if (options.agent === 'openclaw') useOpenClawLauncher(server);
  if (options.agent === 'claude' && options.mcp === 'stdio') {
    server.alwaysLoad = true;
  }

  let existingContent: string | null = null;
  try {
    existingContent = await readFile(configPath, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    existingContent = null;
  }

  const generated = adapter.generate([server]);
  if (options.direct) {
    const content = directMcpContent(options.agent, existingContent ?? '', generated, options.direct === 'remove');
    if (content !== (existingContent ?? '')) {
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, content, { encoding: 'utf8', mode: 0o600 });
    }
    return { agent: options.agent, configPath, transport: options.mcp };
  }
  const content = options.agent === 'codex' || options.agent === 'grok'
    ? mergeTomlMcpConfig(existingContent, generated)
    : options.agent === 'hermes'
      ? mergeYamlMcpConfig(existingContent, generated)
      : options.agent === 'dsh'
        ? mergeDshPatchConfig(existingContent, generated)
        : mergeJsonMcpConfig(existingContent, generated, configPath);

  await mkdir(path.dirname(configPath), { recursive: true });
  if (existingContent !== content) await writeFile(configPath, content, { encoding: 'utf-8', mode: 0o600 });

  return { agent: options.agent, configPath, transport: options.mcp };
}

async function upsertCodexMarketplace(marketplacePath: string, pluginPath: string): Promise<void> {
  await mkdir(path.dirname(marketplacePath), { recursive: true });
  let catalog: {
    name: string;
    interface?: { displayName?: string };
    plugins: Array<Record<string, unknown>>;
  };
  try {
    catalog = JSON.parse(await readFile(marketplacePath, 'utf-8'));
    if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog) ||
        (catalog.plugins !== undefined && !Array.isArray(catalog.plugins))) throw new Error();
    catalog.plugins ??= [];
    if (!catalog.name) catalog.name = 'personal';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('Existing Codex marketplace preserved. Check the JSON and plugins array in ' + marketplacePath);
    }
    catalog = {
      name: 'personal',
      interface: { displayName: 'Personal' },
      plugins: [],
    };
  }

  const marketplaceDir = path.dirname(marketplacePath);
  const agentsDir = path.dirname(marketplaceDir);
  const marketplaceRoot = path.basename(agentsDir) === '.agents'
    ? path.dirname(agentsDir)
    : marketplaceDir;
  const sourcePath = relativePosix(marketplaceRoot, pluginPath);
  const entry = {
    name: 'memorix',
    source: {
      source: 'local',
      path: sourcePath,
    },
    policy: {
      installation: 'AVAILABLE',
      authentication: 'ON_INSTALL',
    },
    category: 'Developer Tools',
  };

  const index = catalog.plugins.findIndex((plugin) => plugin.name === 'memorix');
  if (index >= 0) {
    catalog.plugins[index] = entry;
  } else {
    catalog.plugins.push(entry);
  }

  await writeFile(marketplacePath, JSON.stringify(catalog, null, 2) + '\n', 'utf-8');
}

async function writeClaudeMarketplace(marketplacePath: string): Promise<void> {
  await mkdir(path.dirname(marketplacePath), { recursive: true });
  const catalog = {
    $schema: 'https://anthropic.com/claude-code/marketplace.schema.json',
    name: 'memorix-local',
    description: 'Local marketplace for the Memorix Claude Code plugin.',
    owner: {
      name: 'AVIDS2',
      url: 'https://github.com/AVIDS2',
    },
    plugins: [
      {
        name: 'memorix',
        description: 'Shared workspace memory for Claude Code and other AI coding agents.',
        version: getCliVersion(),
        author: {
          name: 'AVIDS2',
          url: 'https://github.com/AVIDS2',
        },
        category: 'development',
        source: './plugins/memorix',
        homepage: 'https://mem.rglens.com',
      },
    ],
  };
  await writeFile(marketplacePath, JSON.stringify(catalog, null, 2) + '\n', 'utf-8');
}

async function writeCodeBuddyMarketplace(marketplacePath: string): Promise<void> {
  await mkdir(path.dirname(marketplacePath), { recursive: true });
  await writeFile(marketplacePath, JSON.stringify({
    name: 'memorix-local',
    description: 'Local marketplace for the Memorix CodeBuddy Code plugin.',
    plugins: [{
      name: 'memorix',
      source: './plugins/memorix',
      description: 'Local-first project memory for CodeBuddy Code and other coding agents.',
      category: 'development',
    }],
  }, null, 2) + '\n', 'utf-8');
}

async function stripCodeBuddyHookCapture(pluginPath: string): Promise<void> {
  await rm(path.join(pluginPath, 'hooks'), { recursive: true, force: true });
  const manifestPath = path.join(pluginPath, '.codebuddy-plugin', 'plugin.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf-8')) as Record<string, unknown>;
  delete manifest.hooks;
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
}

export async function installCodeBuddyPluginPackage(
  options: CodeBuddyPluginInstallOptions = {},
): Promise<CodeBuddyPluginInstallResult> {
  const home = options.homeDir ?? homedir();
  const packageRoot = findPackageRoot();
  const source = path.join(packageRoot, 'plugins', 'codebuddy', 'memorix');
  if (!existsSync(source)) throw new Error(`CodeBuddy plugin template not found: ${source}`);

  const marketplaceRoot = path.join(home, '.codebuddy', 'memorix-local');
  const marketplacePath = path.join(marketplaceRoot, '.codebuddy-plugin', 'marketplace.json');
  const pluginPath = path.join(marketplaceRoot, 'plugins', 'memorix');
  await copyDir(source, pluginPath);
  if (options.includeHooks === false) await stripCodeBuddyHookCapture(pluginPath);
  await writeOfficialSkills(path.join(pluginPath, 'skills'));
  await writeCodeBuddyMarketplace(marketplacePath);

  return {
    agent: 'codebuddy',
    pluginPath,
    marketplacePath,
    marketplaceRoot,
    installHint: 'Setup registers a local CodeBuddy marketplace and installs `memorix@memorix-local` at user scope. Review plugin hooks in `/hooks` before enabling untrusted hook execution.',
  };
}

export async function installPluginPackage(options: PluginInstallOptions): Promise<PluginInstallResult> {
  const home = options.homeDir ?? homedir();
  const packageRoot = findPackageRoot();
  const source = path.join(packageRoot, 'plugins', options.agent, 'memorix');
  const includeHooks = options.includeHooks ?? true;
  if (!existsSync(source)) {
    throw new Error(`Plugin package template not found: ${source}`);
  }

  if (options.agent === 'codex') {
    // Codex discovers personal plugins from the user marketplace. Keep the
    // package outside ~/.codex so setup does not look like project/config state.
    const pluginPath = path.join(home, 'plugins', 'memorix');
    const marketplacePath = path.join(home, '.agents', 'plugins', 'marketplace.json');
    await copyDir(source, pluginPath);
    await stampCodexPluginVersion(pluginPath);
    if (!includeHooks) await stripHookCaptureFromPlugin(pluginPath, 'codex');
    await writeOfficialSkills(path.join(pluginPath, 'skills'));
    await upsertCodexMarketplace(marketplacePath, pluginPath);
    return {
      agent: 'codex',
      pluginPath,
      marketplacePath,
      installHint: 'Start a new Codex thread so the plugin, MCP server, hooks, and skills load.',
    };
  }

  if (options.agent === 'copilot') {
    const { getCopilotConfigPath } = await import('../../config/client-paths.js');
    const pluginPath = path.join(path.dirname(getCopilotConfigPath(home)), 'plugins', 'local', 'memorix');
    await copyDir(source, pluginPath);
    if (!includeHooks) await stripHookCaptureFromPlugin(pluginPath, 'copilot');
    await writeOfficialSkills(path.join(pluginPath, 'skills'));
    return {
      agent: 'copilot',
      pluginPath,
      installHint: 'Run `copilot plugin install <path>` if automatic install is unavailable, then restart Copilot CLI.',
    };
  }

  const marketplaceRoot = path.join(home, '.claude', 'plugins', 'marketplaces', 'memorix-local');
  const marketplacePath = path.join(marketplaceRoot, '.claude-plugin', 'marketplace.json');
  const pluginPath = path.join(marketplaceRoot, 'plugins', 'memorix');
  await copyDir(source, pluginPath);
  if (!includeHooks) await stripHookCaptureFromPlugin(pluginPath, 'claude');
  await writeOfficialSkills(path.join(pluginPath, 'skills'));
  await writeClaudeMarketplace(marketplacePath);
  return {
    agent: 'claude',
    pluginPath,
    marketplacePath,
    marketplaceRoot,
    installHint: 'Setup registers the local marketplace and installs `memorix@memorix-local`; restart Claude Code after install.',
  };
}

export async function prepareGeminiExtensionPackage(
  options: GeminiExtensionInstallOptions = {},
): Promise<GeminiExtensionInstallResult> {
  const home = options.homeDir ?? homedir();
  const packageRoot = findPackageRoot();
  const source = path.join(packageRoot, 'plugins', 'gemini', 'memorix');
  if (!existsSync(source)) {
    throw new Error(`Gemini extension template not found: ${source}`);
  }

  const extensionPath = path.join(home, '.memorix', 'packages', 'gemini', 'memorix');
  await copyDir(source, extensionPath);
  await writeOfficialSkills(path.join(extensionPath, 'skills'));
  return {
    agent: 'gemini-cli',
    extensionPath,
    installHint: `Review the package and run gemini extensions install "${extensionPath}" to register it.`,
  };
}

export async function installAntigravityPluginPackage(
  options: AntigravityPluginInstallOptions = {},
): Promise<AntigravityPluginInstallResult> {
  const packageRoot = findPackageRoot();
  const source = path.join(packageRoot, 'plugins', 'antigravity', 'memorix');
  if (!existsSync(source)) {
    throw new Error(`Antigravity plugin template not found: ${source}`);
  }

  const pluginPath = options.global === false
    ? path.join(options.projectRoot ?? process.cwd(), '.agents', 'plugins', 'memorix')
    : path.join(options.homeDir ?? homedir(), '.gemini', 'config', 'plugins', 'memorix');
  await copyDir(source, pluginPath);
  if (options.includeHooks === false) {
    await rm(path.join(pluginPath, 'hooks.json'), { force: true });
  } else {
    const { generateAntigravityConfig } = await import('../../hooks/installers/index.js');
    await writeFile(path.join(pluginPath, 'hooks.json'), `${JSON.stringify(generateAntigravityConfig(), null, 2)}\n`, 'utf-8');
  }
  await writeOfficialSkills(path.join(pluginPath, 'skills'));

  return {
    agent: 'antigravity',
    pluginPath,
    installHint: options.global === false
      ? 'Restart Antigravity with this workspace open so .agents/plugins/memorix is discovered.'
      : 'Restart Antigravity or run the Antigravity CLI so ~/.gemini/config/plugins/memorix is discovered.',
  };
}

export async function installPiPackage(options: PiPackageInstallOptions = {}): Promise<PiPackageInstallResult> {
  const packageRoot = findPackageRoot();
  const source = path.join(packageRoot, 'plugins', 'pi', 'memorix');
  if (!existsSync(source)) {
    throw new Error(`Pi package template not found: ${source}`);
  }

  const defaultRoot = options.global
    ? path.join(options.homeDir ?? homedir(), '.pi', 'agent', 'packages')
    : path.join(process.cwd(), '.pi', 'packages');
  const packagePath = options.packageDir ?? path.join(defaultRoot, 'memorix');
  await copyDir(source, packagePath);
  await writeOfficialSkills(path.join(packagePath, 'skills'));
  const installHint = options.global
    ? `Setup runs \`pi install "${packagePath}" --approve\`. If Pi is unavailable, run that command after installing Pi.`
    : `Setup runs \`pi install "${packagePath}" -l --approve\`. If Pi is unavailable, run that command from the project root after installing Pi.`;

  return {
    agent: 'pi',
    packagePath,
    installHint,
  };
}

export async function installOpenClawBundlePackage(
  options: OpenClawBundleInstallOptions = {},
): Promise<OpenClawBundleInstallResult> {
  const home = options.homeDir ?? homedir();
  const packageRoot = findPackageRoot();
  const source = path.join(packageRoot, 'plugins', 'openclaw', 'memorix');
  if (!existsSync(source)) {
    throw new Error(`OpenClaw bundle template not found: ${source}`);
  }

  const bundlePath = path.join(home, '.openclaw', 'extensions', 'memorix');
  await copyDir(source, bundlePath);
  if (options.includeHooks === false) await stripHookCaptureFromOpenClawBundle(bundlePath);
  await writeOfficialSkills(path.join(bundlePath, 'skills'));

  return {
    agent: 'openclaw',
    bundlePath,
    installHint: `Setup runs \`openclaw plugins install "${bundlePath}" --force\` and enables the Memorix hook pack when OpenClaw is available.`,
  };
}

export async function installHermesPluginPackage(
  options: HermesPluginInstallOptions = {},
): Promise<HermesPluginInstallResult> {
  const packageRoot = findPackageRoot();
  const source = path.join(packageRoot, 'plugins', 'hermes', 'memorix');
  if (!existsSync(source)) {
    throw new Error(`Hermes plugin template not found: ${source}`);
  }

  const hermesHome = resolveHermesHome(options.homeDir);
  const pluginPath = path.join(hermesHome, 'plugins', 'memorix');
  const configPath = path.join(hermesHome, 'config.yaml');
  let existingContent: string | null = null;
  try {
    existingContent = await readFile(configPath, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    existingContent = null;
  }
  const config = mergeHermesPluginEnabled(existingContent, 'memorix');
  await copyDir(source, pluginPath);
  await writeOfficialSkills(path.join(pluginPath, 'skills'));
  if (config !== existingContent) await writeFile(configPath, config, { encoding: 'utf-8', mode: 0o600 });

  return {
    agent: 'hermes',
    hermesHome,
    pluginPath,
    configPath,
    installHint: 'Restart Hermes Agent or run `hermes plugins list` to confirm the Memorix plugin is enabled.',
  };
}

export async function installOmpPackage(options: OmpPackageInstallOptions = {}): Promise<OmpPackageInstallResult> {
  const packageRoot = findPackageRoot();
  const source = path.join(packageRoot, 'plugins', 'omp', 'memorix');
  if (!existsSync(source)) {
    throw new Error(`Oh-my-Pi package template not found: ${source}`);
  }

  const defaultRoot = options.global
    ? path.join(options.homeDir ?? homedir(), '.omp', 'agent', 'packages')
    : path.join(process.cwd(), '.omp', 'packages');
  const packagePath = options.packageDir ?? path.join(defaultRoot, 'memorix');
  await copyDir(source, packagePath);
  await writeOfficialSkills(path.join(packagePath, 'skills'));

  return {
    agent: 'omp',
    packagePath,
    installHint: `Setup runs \`omp plugin link "${packagePath}"\`. If Oh-my-Pi is unavailable, run that command after installing Oh-my-Pi.`,
  };
}

function tryInstallClaudePlugin(marketplaceRoot: string): { ok: boolean; message: string } {
  const add = spawnSync('claude', ['plugin', 'marketplace', 'add', marketplaceRoot], {
    encoding: 'utf-8',
    stdio: 'pipe',
    shell: process.platform === 'win32',
    windowsHide: true,
  });

  const alreadyAdded = `${add.stderr || ''}\n${add.stdout || ''}`.toLowerCase().includes('already');
  if (add.status !== 0 && !alreadyAdded) {
    const detail = (add.stderr || add.stdout || add.error?.message || '').trim();
    return {
      ok: false,
      message: detail
        ? `claude: local marketplace written, but automatic marketplace registration did not finish: ${detail}`
        : `claude: local marketplace written. Run \`claude plugin marketplace add "${marketplaceRoot}"\`, then \`claude plugin install memorix@memorix-local\`.`,
    };
  }

  const install = spawnSync('claude', ['plugin', 'install', 'memorix@memorix-local'], {
    encoding: 'utf-8',
    stdio: 'pipe',
    shell: process.platform === 'win32',
    windowsHide: true,
  });

  const installOutput = `${install.stderr || ''}\n${install.stdout || ''}`.toLowerCase();
  if (install.status === 0) {
    return { ok: true, message: 'claude: plugin installed from memorix-local marketplace' };
  }
  if (installOutput.includes('already')) {
    return { ok: true, message: 'claude: plugin already installed from memorix-local marketplace' };
  }

  const installDetail = (install.stderr || install.stdout || install.error?.message || '').trim();
  return {
    ok: false,
    message: installDetail
      ? `claude: marketplace registered, but automatic plugin install did not finish: ${installDetail}`
      : 'claude: marketplace registered. Run `claude plugin install memorix@memorix-local`.',
  };
}

function tryInstallCodeBuddyPlugin(marketplaceRoot: string): { ok: boolean; message: string } {
  const add = spawnSync('codebuddy', ['plugin', 'marketplace', 'add', marketplaceRoot, '--name', 'memorix-local'], {
    encoding: 'utf-8',
    stdio: 'pipe',
    shell: process.platform === 'win32',
    windowsHide: true,
  });
  const addOutput = `${add.stderr || ''}\n${add.stdout || ''}`.toLowerCase();
  if (add.status !== 0 && !addOutput.includes('already')) {
    const detail = (add.stderr || add.stdout || add.error?.message || '').trim();
    return {
      ok: false,
      message: detail
        ? `codebuddy: local marketplace written, but registration did not finish: ${detail}`
        : `codebuddy: local marketplace written. Run \`codebuddy plugin marketplace add "${marketplaceRoot}" --name memorix-local\`, then \`codebuddy plugin install memorix@memorix-local --scope user\`.`,
    };
  }

  const install = spawnSync('codebuddy', ['plugin', 'install', 'memorix@memorix-local', '--scope', 'user'], {
    encoding: 'utf-8',
    stdio: 'pipe',
    shell: process.platform === 'win32',
    windowsHide: true,
  });
  const output = `${install.stderr || ''}\n${install.stdout || ''}`.toLowerCase();
  if (install.status === 0 || output.includes('already')) {
    return { ok: true, message: 'codebuddy: plugin installed from the memorix-local marketplace' };
  }
  const detail = (install.stderr || install.stdout || install.error?.message || '').trim();
  return {
    ok: false,
    message: detail
      ? `codebuddy: marketplace registered, but plugin install did not finish: ${detail}`
      : 'codebuddy: marketplace registered. Run `codebuddy plugin install memorix@memorix-local --scope user`.',
  };
}

export type CodexPluginState = 'ready' | 'disabled' | 'missing' | 'unknown';

export function parseCodexPluginState(content: string): CodexPluginState {
  try {
    // Some Windows builds emit a one-line diagnostic before the requested JSON.
    const start = content.indexOf('{');
    const end = content.lastIndexOf('}');
    if (start < 0 || end < start) return 'unknown';
    const parsed = JSON.parse(content.slice(start, end + 1)) as { installed?: unknown };
    if (!Array.isArray(parsed.installed)) return 'unknown';

    const plugin = parsed.installed.find((entry): entry is Record<string, unknown> => (
      Boolean(entry)
      && typeof entry === 'object'
      && (entry as Record<string, unknown>).pluginId === 'memorix@personal'
    ));
    if (!plugin || plugin.installed !== true) return 'missing';
    return plugin.enabled === true ? 'ready' : 'disabled';
  } catch {
    return 'unknown';
  }
}

function getCodexPluginState(): CodexPluginState {
  // A full listing can block on other marketplaces even after a successful
  // local install. Only Personal owns this plugin.
  const result = spawnSync('codex', ['plugin', 'list', '--marketplace', 'personal', '--available', '--json'], {
    timeout: 15000,
    encoding: 'utf-8',
    stdio: 'pipe',
    shell: process.platform === 'win32',
    windowsHide: true,
  });
  if (result.status !== 0) return 'unknown';
  return parseCodexPluginState(result.stdout || '');
}

export function tryInstallCodexPlugin(): { ok: boolean; message: string } {
  const result = spawnSync('codex', ['plugin', 'add', 'memorix@personal', '--json'], {
    encoding: 'utf-8',
    stdio: 'pipe',
    shell: process.platform === 'win32',
    windowsHide: true,
  });

  const output = `${result.stderr || ''}\n${result.stdout || ''}`.toLowerCase();
  const addFinished = result.status === 0 || output.includes('already');
  if (addFinished) {
    const pluginState = getCodexPluginState();
    if (pluginState === 'ready') {
      return {
        ok: true,
        message: result.status === 0
          ? 'codex: plugin installed and enabled from Personal marketplace'
          : 'codex: plugin already installed and enabled from Personal marketplace',
      };
    }
    if (pluginState === 'disabled') {
      return {
        ok: false,
        message: 'codex: Memorix plugin is installed but disabled. Enable it in Codex Plugins before any legacy MCP or project hooks are removed.',
      };
    }
    return {
      ok: false,
      message: 'codex: plugin registration finished, but Codex did not confirm an enabled Memorix plugin. Legacy MCP and project hooks were kept unchanged.',
    };
  }

  const detail = (result.stderr || result.stdout || result.error?.message || '').trim();
  return {
    ok: false,
    message: detail
      ? `codex: plugin package registered, but automatic install did not finish: ${detail}`
      : 'codex: plugin package registered, but automatic install did not finish. Run `codex plugin add memorix@personal`.',
  };
}

function tryInstallCopilotPlugin(pluginPath: string): { ok: boolean; message: string } {
  const result = spawnSync('copilot', ['plugin', 'install', pluginPath], {
    encoding: 'utf-8',
    stdio: 'pipe',
    shell: process.platform === 'win32',
    windowsHide: true,
  });

  if (result.status === 0) {
    return { ok: true, message: 'copilot: plugin installed from local package path' };
  }

  const output = `${result.stderr || ''}\n${result.stdout || ''}`.toLowerCase();
  if (output.includes('already')) {
    return { ok: true, message: 'copilot: plugin already installed from local package path' };
  }

  const detail = (result.stderr || result.stdout || result.error?.message || '').trim();
  return {
    ok: false,
    message: detail
      ? `copilot: plugin package written, but automatic install did not finish: ${detail}`
      : `copilot: plugin package written. Run \`copilot plugin install "${pluginPath}"\`.`,
  };
}

function tryInstallPiPackage(packagePath: string, global = false): { ok: boolean; message: string } {
  const args = global
    ? ['install', packagePath, '--approve']
    : ['install', packagePath, '-l', '--approve'];
  const result = spawnSync('pi', args, {
    encoding: 'utf-8',
    stdio: 'pipe',
    shell: process.platform === 'win32',
    windowsHide: true,
  });

  if (result.status === 0) {
    return {
      ok: true,
      message: global
        ? 'pi: package installed into user settings'
        : 'pi: package installed into project .pi/settings.json',
    };
  }

  const output = `${result.stderr || ''}\n${result.stdout || ''}`.toLowerCase();
  if (output.includes('already') || output.includes('no changes')) {
    return {
      ok: true,
      message: global
        ? 'pi: package already registered in user settings'
        : 'pi: package already registered in project settings',
    };
  }

  const detail = (result.stderr || result.stdout || result.error?.message || '').trim();
  const installCommand = global
    ? `pi install "${packagePath}" --approve`
    : `pi install "${packagePath}" -l --approve`;
  return {
    ok: false,
    message: detail
      ? `pi: package written, but automatic install did not finish: ${detail}`
      : `pi: package written. Run \`${installCommand}\`.`,
  };
}

function tryInstallOpenClawBundle(bundlePath: string): { ok: boolean; message: string } {
  const install = spawnSync('openclaw', ['plugins', 'install', bundlePath, '--force'], {
    encoding: 'utf-8',
    stdio: 'pipe',
    shell: process.platform === 'win32',
    windowsHide: true,
  });

  const installOutput = `${install.stderr || ''}\n${install.stdout || ''}`.toLowerCase();
  if (install.status !== 0 && !installOutput.includes('already')) {
    const detail = (install.stderr || install.stdout || install.error?.message || '').trim();
    return {
      ok: false,
      message: detail
        ? `openclaw: bundle written, but automatic plugin install did not finish: ${detail}`
        : `openclaw: bundle written. Run \`openclaw plugins install "${bundlePath}" --force\`, then \`openclaw hooks enable memorix\`.`,
    };
  }

  const hook = spawnSync('openclaw', ['hooks', 'enable', 'memorix'], {
    encoding: 'utf-8',
    stdio: 'pipe',
    shell: process.platform === 'win32',
    windowsHide: true,
  });
  const hookOutput = `${hook.stderr || ''}\n${hook.stdout || ''}`.toLowerCase();
  if (hook.status === 0 || hookOutput.includes('already') || hookOutput.includes('enabled')) {
    return { ok: true, message: 'openclaw: bundle installed and Memorix hook pack enabled' };
  }

  const hookDetail = (hook.stderr || hook.stdout || hook.error?.message || '').trim();
  return {
    ok: false,
    message: hookDetail
      ? `openclaw: bundle installed, but hook enable did not finish: ${hookDetail}`
      : 'openclaw: bundle installed. Run `openclaw hooks enable memorix`.',
  };
}

function resolveHermesCommand(hermesHome: string): string {
  if (process.platform === 'win32') {
    const localHermes = path.join(hermesHome, 'hermes-agent', 'venv', 'Scripts', 'hermes.exe');
    if (existsSync(localHermes)) return localHermes;
  }
  return 'hermes';
}

function tryEnableHermesPlugin(pluginName = 'memorix', hermesHome = resolveHermesHome()): { ok: boolean; message: string } {
  const command = resolveHermesCommand(hermesHome);
  const result = spawnSync(command, ['plugins', 'enable', pluginName], {
    encoding: 'utf-8',
    env: { ...process.env, HERMES_HOME: hermesHome },
    stdio: 'pipe',
    shell: process.platform === 'win32' && command === 'hermes',
    windowsHide: true,
  });

  if (result.status === 0) {
    return { ok: true, message: `hermes: plugin enabled with \`hermes plugins enable ${pluginName}\`` };
  }

  const output = `${result.stderr || ''}\n${result.stdout || ''}`.toLowerCase();
  if (output.includes('already') || output.includes('enabled')) {
    return { ok: true, message: 'hermes: plugin already enabled' };
  }

  const detail = (result.stderr || result.stdout || result.error?.message || '').trim();
  return {
    ok: false,
    message: detail
      ? `hermes: plugin package written and config updated, but CLI enable did not finish: ${detail}`
      : `hermes: plugin package written and config updated. Run \`hermes plugins enable ${pluginName}\` if your Hermes install requires it.`,
  };
}

function tryInstallOmpPackage(packagePath: string): { ok: boolean; message: string } {
  const result = spawnSync('omp', ['plugin', 'link', packagePath], {
    encoding: 'utf-8',
    stdio: 'pipe',
    shell: process.platform === 'win32',
    windowsHide: true,
  });

  if (result.status === 0) {
    return { ok: true, message: 'omp: package linked with `omp plugin link`' };
  }

  const output = `${result.stderr || ''}\n${result.stdout || ''}`.toLowerCase();
  if (output.includes('already') || output.includes('no changes') || output.includes('linked')) {
    return { ok: true, message: 'omp: package already linked' };
  }

  const detail = (result.stderr || result.stdout || result.error?.message || '').trim();
  return {
    ok: false,
    message: detail
      ? `omp: package written, but automatic plugin link did not finish: ${detail}`
      : `omp: package written. Run \`omp plugin link "${packagePath}"\`.`,
  };
}

export async function applyHostHookSettingsToBundle(root: string): Promise<void> {
  const seconds = hostTimeoutSeconds();
  // Only patch the fixed timeout markers in our own copied plugin files.
  for (const relative of ['extensions/memorix.js', 'hooks/memorix/handler.ts', '__init__.py']) {
    const filePath = path.join(root, relative);
    if (!existsSync(filePath)) continue;
    const source = await readFile(filePath, 'utf-8');
    const updated = relative.endsWith('.py')
      ? source.replace(/^( +)timeout=30,/m, `$1timeout=${seconds},`)
      : source.replace('const HOOK_TIMEOUT_MS = 30_000;', `const HOOK_TIMEOUT_MS = ${seconds * 1000};`);
    if (source !== updated) await writeFile(filePath, updated, 'utf-8');
  }
  for (const filePath of [path.join(root, 'hooks', 'hooks.json'), path.join(root, 'hooks.json')]) {
    if (!existsSync(filePath)) continue;
    const manifest: unknown = JSON.parse(await readFile(filePath, 'utf-8'));
    const next = applyHostHookSettings(manifest);
    if (next !== manifest) await writeFile(filePath, JSON.stringify(next, null, 2) + '\n', 'utf-8');
  }
}

export async function installAgentSetup(agent: AgentName, plan: SetupPlan, global: boolean, requireHooks = false): Promise<void> {
  if (plan.direct && plan.mcp !== 'none' && agent !== 'memcode') {
    const result = await installMcpConfig({ agent, global, mcp: plan.mcp, direct: plan.direct });
    p.log.success(agent + (plan.direct === 'add' ? ' MCP only -> ' : ' Direct entry absent -> ') + result.configPath);
    return;
  }
  const { installAgentGuidance, installHooks, installOfficialSkillsForAgent } = await import('../../hooks/installers/index.js');
  const targetRoot = global ? homedir() : process.cwd();
  if (agent === 'codex' && !global) {
    if (plan.actions.length === 0 || plan.mcp === 'none') {
      p.log.info('Codex unchanged. Use --mcp-only for this project or --global for the user plugin.');
      return;
    }
    const result = await installMcpConfig({ agent, projectRoot: targetRoot, mcp: plan.mcp, direct: 'add' });
    p.log.success(`Codex project MCP only -> ${result.configPath}`);
    if (plan.mcp === 'http') p.log.info('Start the HTTP service with `memorix background start`.');
    return;
  }
  const hasPluginPackage = plan.actions.includes('plugin-package') && PLUGIN_PACKAGE_AGENTS.has(agent);
  const hasExtensionPackage = plan.actions.includes('extension-package') && agent === 'gemini-cli';
  const hasPiPackage = plan.actions.includes('pi-package') && agent === 'pi';
  const hasOpenClawBundle = plan.actions.includes('openclaw-bundle') && agent === 'openclaw';
  const hasAntigravityPlugin = plan.actions.includes('antigravity-plugin') && agent === 'antigravity';
  const hasHermesPlugin = plan.actions.includes('hermes-plugin') && agent === 'hermes';
  const hasOmpPackage = plan.actions.includes('omp-package') && agent === 'omp';
  const hasCodeBuddyPlugin = plan.actions.includes('codebuddy-plugin') && agent === 'codebuddy';
  // Codex's supported default is the user-level plugin. Never create a
  // project-local .codex/config.toml as an implicit fallback.
  // Grok MCP stays host-owned unless the caller passed --mcp http.
  const wantsMcpConfig = plan.mcp !== 'none'
    && !(agent === 'grok' && plan.mcp !== 'http');
  const rewrittenBundledMcpFiles: string[] = [];
  const registerBundledMcpRoot = async (root: string): Promise<void> => {
    await applyHostHookSettingsToBundle(root);
    if (wantsMcpConfig && plan.mcp === 'http') {
      // Rewrite before host plugin CLIs snapshot or validate the copied bundle.
      const rewritten = await rewriteBundledMemorixMcpToHttp(root, { agent });
      rewrittenBundledMcpFiles.push(...rewritten);
    }
  };

  if (PLUGIN_PACKAGE_AGENTS.has(agent) && plan.includePlugin && !global) {
    p.log.info(`${agent}: project setup leaves user-level plugins untouched. Review the project in the host before relying on its hooks and Skills.`);
  }

  if (hasPluginPackage) {
    const result = await installPluginPackage({
      agent: agent as PluginInstallOptions['agent'],
      includeHooks: plan.includeHooks,
    });
    await registerBundledMcpRoot(result.pluginPath);
    p.log.success(`${agent}: plugin package -> ${result.pluginPath}`);
    if (result.marketplacePath) {
      p.log.info(`${agent}: marketplace -> ${result.marketplacePath}`);
    }
    if (agent === 'codex') {
      const install = tryInstallCodexPlugin();
      if (install.ok) {
        p.log.success(install.message);
        const migration = await migrateLegacyCodexIntegration({ projectRoot: process.cwd() });
        if (migration.mcp === 'removed') p.log.info('codex: removed the legacy source-path MCP block; the enabled plugin now owns MCP.');
        if (migration.mcp === 'preserved') p.log.warn('codex: kept a customized legacy Memorix MCP block; remove it manually only after confirming plugin MCP works.');
        if (migration.projectHooks === 'removed') p.log.info('codex: removed a legacy project-local Memorix hooks.json; plugin hooks now own lifecycle capture.');
        if (migration.projectHooks === 'preserved') p.log.warn('codex: kept a project .codex/hooks.json because it contains non-Memorix commands.');
        if (migration.pluginFolder === 'removed') p.log.info('codex: removed the migrated legacy plugin folder under ~/.codex/plugins.');
      } else {
        if (requireHooks) throw new Error(install.message);
        p.log.warn(install.message);
      }
    } else if (agent === 'claude' && result.marketplaceRoot) {
      const install = tryInstallClaudePlugin(result.marketplaceRoot);
      if (!install.ok && requireHooks) throw new Error(install.message);
      if (install.ok) p.log.success(install.message);
      else p.log.warn(install.message);
    } else if (agent === 'copilot') {
      const install = tryInstallCopilotPlugin(result.pluginPath);
      if (install.ok) p.log.success(install.message);
      else p.log.warn(install.message);
    }
    p.log.info(result.installHint);
  }

  if (hasCodeBuddyPlugin) {
    const result = await installCodeBuddyPluginPackage({ includeHooks: plan.includeHooks });
    await registerBundledMcpRoot(result.pluginPath);
    p.log.success(`${agent}: plugin -> ${result.pluginPath}`);
    p.log.info(`${agent}: marketplace -> ${result.marketplacePath}`);
    const install = tryInstallCodeBuddyPlugin(result.marketplaceRoot);
    if (!install.ok && requireHooks) throw new Error(install.message);
    if (install.ok) p.log.success(install.message);
    else p.log.warn(install.message);
    if (!plan.includeHooks) p.log.info(`${agent}: hook capture skipped because --noHooks was selected`);
    p.log.info(result.installHint);
  }

  if (hasExtensionPackage) {
    if (plan.mcp === 'http') {
      throw new Error('The registered Gemini extension owns MCP. Remove it in Gemini before switching to standalone HTTP.');
    }
    p.log.info('Preserving Gemini-managed extension. Verify activation with gemini extensions list.');
  } else if (agent === 'gemini-cli' && global &&
      existsSync(path.join(targetRoot, '.gemini/extensions/memorix/gemini-extension.json')) && !hasGeminiRegistration()) {
    p.log.warn('Gemini may skip the unregistered extension copy. Leaving it untouched and using native settings. Check gemini mcp list.');
  }

  if (hasPiPackage) {
    const result = await installPiPackage({ global });
    await applyHostHookSettingsToBundle(result.packagePath);
    p.log.success(`${agent}: package -> ${result.packagePath}`);
    const install = tryInstallPiPackage(result.packagePath, global);
    if (install.ok) p.log.success(install.message);
    else p.log.warn(install.message);
    p.log.info(result.installHint);
  }

  if (hasOpenClawBundle) {
    const result = await installOpenClawBundlePackage({ includeHooks: plan.includeHooks });
    if (plan.mcp === 'stdio' && openClawNodeEntry()) {
      const manifest = path.join(result.bundlePath, '.mcp.json');
      const config = JSON.parse(await readFile(manifest, 'utf8'));
      useOpenClawLauncher(config.mcpServers.memorix);
      await writeFile(manifest, JSON.stringify(config, null, 2) + '\n');
    }
    await registerBundledMcpRoot(result.bundlePath);
    p.log.success(`${agent}: compatible bundle -> ${result.bundlePath}`);
    if (plan.includeHooks) {
      const install = tryInstallOpenClawBundle(result.bundlePath);
      if (install.ok) p.log.success(install.message);
      else p.log.warn(install.message);
    } else {
      p.log.info(`${agent}: hook pack skipped because --noHooks was selected`);
    }
    p.log.info(result.installHint);
  }

  if (hasAntigravityPlugin) {
    const result = await installAntigravityPluginPackage({ global, projectRoot: targetRoot, includeHooks: plan.includeHooks });
    await registerBundledMcpRoot(result.pluginPath);
    p.log.success(`${agent}: plugin -> ${result.pluginPath}`);
    if (!plan.includeHooks) {
      p.log.info(`${agent}: hooks.json skipped because --noHooks was selected`);
    }
    p.log.info(result.installHint);
  }

  if (hasHermesPlugin) {
    const result = await installHermesPluginPackage();
    await applyHostHookSettingsToBundle(result.pluginPath);
    p.log.success(`${agent}: plugin -> ${result.pluginPath}`);
    p.log.success(`${agent}: plugin enabled in -> ${result.configPath}`);
    const install = tryEnableHermesPlugin('memorix', result.hermesHome);
    if (install.ok) p.log.success(install.message);
    else p.log.warn(install.message);
    if (!plan.includeHooks) {
      p.log.info(`${agent}: hooks are part of the official Hermes plugin entry and are not split into fallback hook files`);
    }
    p.log.info(result.installHint);
  }

  if (hasOmpPackage) {
    const result = await installOmpPackage({ global });
    await applyHostHookSettingsToBundle(result.packagePath);
    p.log.success(`${agent}: package -> ${result.packagePath}`);
    const install = tryInstallOmpPackage(result.packagePath);
    if (install.ok) p.log.success(install.message);
    else p.log.warn(install.message);
    if (!plan.includeHooks) {
      p.log.info(`${agent}: hook events are part of the official Oh-my-Pi extension package and are not split into fallback hook files`);
    }
    p.log.info(result.installHint);
  }

  if (wantsMcpConfig) {
    const mcpOwnedByPackage = hasPluginPackage || hasCodeBuddyPlugin || hasExtensionPackage || hasOpenClawBundle || hasAntigravityPlugin;
    if (mcpOwnedByPackage && plan.mcp === 'stdio') {
      const packageLabel = hasExtensionPackage
        ? 'extension package'
        : hasCodeBuddyPlugin
          ? 'CodeBuddy plugin'
        : hasOpenClawBundle
          ? 'OpenClaw bundle'
          : hasAntigravityPlugin
            ? 'Antigravity plugin'
          : 'plugin package';
      p.log.info(`${agent}: stdio MCP is bundled in the ${packageLabel}`);
    } else if (mcpOwnedByPackage && plan.mcp === 'http') {
      for (const filePath of rewrittenBundledMcpFiles) {
        p.log.success(`${agent}: plugin MCP -> HTTP ${filePath}`);
      }
    } else {
      const mcp = plan.mcp === 'http' ? 'http' : 'stdio';
      const result = await installMcpConfig({ agent: agent as McpConfigAgent, projectRoot: targetRoot, global, mcp });
      p.log.success(`${agent}: MCP config -> ${result.configPath}`);
    }
  }

  if (plan.actions.includes('skills')) {
    const installed = await installOfficialSkillsForAgent(agent, targetRoot, global);
    p.log.info(agent + ': ' + installed.length + ' Skills configured. No prompt hooks added.');
  }
  if (hasPluginPackage) {
    if (plan.actions.includes('project-guidance') && (agent === 'claude' || agent === 'codex')) {
      const rulesPath = await installAgentGuidance(agent, targetRoot, global);
      p.log.success(`${agent}: guidance -> ${rulesPath}`);
    } else {
      p.log.info(`${agent}: guidance and hooks are bundled in the plugin package`);
    }
  } else if (hasPiPackage) {
    p.log.info(`${agent}: extension and skill are bundled in the Pi package`);
  } else if (hasOpenClawBundle) {
    p.log.info(`${agent}: skills, MCP, and hook pack are bundled in the OpenClaw-compatible package`);
  } else if (hasAntigravityPlugin) {
    p.log.info(`${agent}: MCP, hooks, skills, and rules are bundled in the Antigravity plugin`);
  } else if (hasHermesPlugin) {
    p.log.info(`${agent}: hooks, slash command, CLI command, and skills are bundled in the Hermes plugin`);
  } else if (hasOmpPackage) {
    p.log.info(`${agent}: extension command, hook events, and skills are bundled in the Oh-my-Pi package`);
  } else if (hasExtensionPackage) {
    if (plan.actions.includes('hooks')) {
      const result = await installHooks(agent, targetRoot, global, false, false);
      p.log.success(`${agent}: integration files -> ${result.configPath}`);
    }
  } else if (plan.actions.includes('hooks')) {
    const result = await installHooks(agent, targetRoot, global, plan.includeRules);
    const note = (result.generated as Record<string, unknown>)?.note;
    if (result.configPath) {
      p.log.success(`${agent}: integration files -> ${result.configPath}`);
    } else if (note) {
      p.log.info(`${agent}: ${note}`);
    } else {
      p.log.info(`${agent}: no hooks or guidance are available at this scope`);
    }
  } else if (plan.actions.includes('project-guidance')) {
    const rulesPath = await installAgentGuidance(agent, targetRoot, global);
    p.log.success(`${agent}: guidance -> ${rulesPath}`);
  }

  if (hasCodeBuddyPlugin) {
    p.log.info(`${agent}: MCP, skills, and hooks are bundled in the official CodeBuddy plugin package`);
  }

  if (agent === 'pi' && plan.mcp !== 'none') {
    p.log.info('pi: run `pi mcp list` to check connections, then `/reload` in Pi.');
  }
  if (agent === 'qwen' && !global && plan.includeHooks) {
    p.log.info('Qwen Code can skip unapproved project hooks even when Skills load. Review the hooks interactively in this project.');
  }
  if (agent === 'workbuddy') {
    if (!global && plan.actions.includes('project-guidance')) {
      p.log.info('WorkBuddy: start a new task in this local folder using your current profile. Check for the memorix-memory skill in .workbuddy/skills. It can use the installed CLI when permitted.');
    }
    p.log.info('Check Memorix in WorkBuddy Connectors. Strict MCP mode can skip configuration files. A saved file alone does not confirm a live connection.');
  }
  if (hasPiPackage && !global) {
    p.log.info('pi: review project trust in Pi. An untrusted checkout can answer prompts while skipping local extensions, skills and MCP config.');
  }

  if (agent === 'grok') {
    if (plan.mcp === 'http') {
      p.log.info('grok: wrote [mcp_servers.memorix] HTTP URL in Grok config.toml. Start the control plane with `memorix background start`.');
    } else {
      p.log.info('grok: lifecycle hooks write ~/.grok/hooks/memorix.json. MCP stays host-owned unless you pass `--mcp http`.');
    }
    if (!global) p.log.info('grok: project hooks require `/hooks-trust` or launching Grok with `--trust`.');
  } else if (plan.mcp === 'stdio') {
    p.log.info(`${agent}: MCP server command is \`memorix serve\``);
  } else if (plan.mcp === 'http') {
    p.log.info(`${agent}: start HTTP MCP with \`memorix background start\` and use the configured HTTP route`);
  }
}

function parseMcp(raw: unknown): SetupMcpTransport {
  const value = String(raw || 'stdio').toLowerCase();
  if (value === 'stdio' || value === 'http' || value === 'none') return value;
  throw new Error('--mcp must be one of: stdio, http, none');
}

function printSetupIntegrationRows(): void {
  const rows = getSetupIntegrationRows();
  const table = [
    'Agent                  Entry                Status  Auto hook  MCP only  Install',
    '-----                  -----                ------  ---------  --------  -------',
    ...rows.map((row) => [
      row.name.padEnd(22),
      row.entry.padEnd(20),
      row.status.padEnd(8),
      (PROMPT_RECALL_EVENTS[row.agent] ? 'supported' : '-').padEnd(11),
      (directTargets.has(row.agent) ? 'yes' : '-').padEnd(10),
      row.install,
    ].join('')),
  ].join('\n');
  p.note(table, 'Memorix integrations');
  p.log.info('New users get quiet recall with a supported global hook. Use --auto to opt in on an existing installation.');
}

export default defineCommand({
  meta: {
    name: 'setup',
    description: 'Install the best Memorix integration package for an agent',
  },
  args: {
    agent: {
      type: 'string',
      description: 'Target agent (' + [...SUPPORTED_SETUP_AGENTS, 'all'].join(', ') + ')',
      required: false,
    },
    mcp: {
      type: 'string',
      description: 'MCP transport to document/configure: stdio, http, or none (default: [server] transport in config.toml, else stdio)',
      required: false,
    },
    global: {
      type: 'boolean',
      description: 'Install user/global MCP, rules, hooks, and plugin entries where the target supports them',
      required: false,
    },
    noHooks: {
      type: 'boolean',
      description: 'Skip hook installation',
      required: false,
    },
    noRules: {
      type: 'boolean',
      description: 'Skip generated project guidance',
      required: false,
    },
    noPlugin: {
      type: 'boolean',
      description: 'Skip plugin package installation',
      required: false,
    },
    'mcp-only': {
      type: 'boolean',
      description: 'Add one MCP entry without plugins, hooks, skills or instructions (stdio uses micro)',
    },
    remove: { type: 'boolean', description: 'With --mcp-only, remove only an unchanged standard entry at this scope' },
    auto: { type: 'boolean', description: 'Set user-wide memory.inject to auto for supported hooks after setup' },
    notebook: { type: 'boolean', description: 'With --auto, enable private notes for this trusted checkout only (Claude Code, Cursor or Codex)' },
    dryRun: {
      type: 'boolean',
      description: 'Preview setup actions without changing files or agent settings',
      required: false,
    },
    'dry-run': {
      type: 'boolean',
      description: 'Alias for --dryRun',
      required: false,
    },
    list: {
      type: 'boolean',
      description: 'List supported agent entrypoints',
      required: false,
    },
  },
  run: async ({ args }) => {
    if (args.list) {
      printSetupIntegrationRows();
      return;
    }

    let mcp: SetupMcpTransport;
    try {
      mcp = parseMcp(args.mcp ?? configuredMcpTransport());
    } catch (error) {
      p.log.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
      return;
    }

    let selectedAgent = args.agent as SetupAgent | undefined;
    if (!selectedAgent) {
      if (args.remove || args['mcp-only']) {
        p.log.error('Specify one --agent for --mcp-only. See memorix setup --list.');
        process.exitCode = 1;
        return;
      }
      const selected = await p.select({
        message: 'Install Memorix for which agent?',
        options: [
          ...getSetupIntegrationRows()
            .filter(row => args.global || !userOnlyTargets.has(row.agent))
            .map(row => ({ value: row.agent, label: row.name, hint: row.surfaces })),
          { value: 'all', label: 'All supported agents for this scope' },
        ],
      });
      if (p.isCancel(selected)) {
        p.outro('Cancelled.');
        return;
      }
      selectedAgent = selected as SetupAgent;
    }

    if (selectedAgent !== 'all' && !SUPPORTED_SETUP_AGENTS.includes(selectedAgent as AgentName)) {
      p.log.error(`Unsupported agent: ${selectedAgent}`);
      process.exitCode = 1;
      return;
    }

    if (selectedAgent !== 'all' && userOnlyTargets.has(selectedAgent) && !args.global) {
      p.log.error(selectedAgent + ' has user-level MCP settings. Use memorix setup --agent ' + selectedAgent + ' --global.');
      process.exitCode = 1;
      return;
    }
    const direct = Boolean(args['mcp-only']);
    if ((args.remove && !direct) || (direct && (selectedAgent === 'all' || !directTargets.has(selectedAgent) || mcp === 'none'))) {
      p.log.error('Use --mcp-only with one supported agent and stdio or http. --remove requires --mcp-only.');
      process.exitCode = 1;
      return;
    }
    const targets = selectedAgent === 'all'
      ? SUPPORTED_SETUP_AGENTS.filter(agent => args.global || !userOnlyTargets.has(agent))
      : [selectedAgent as AgentName];

    const plans = targets.map((agent) => buildSetupPlan({
        agent,
        mcp,
        hooks: !args.noHooks,
        rules: !args.noRules,
        plugin: !args.noPlugin && (agent !== 'gemini-cli' || Boolean(args.global)),
        mcpOnly: direct,
        remove: Boolean(args.remove),
        global: Boolean(args.global),
      }));
    const dryRun = Boolean(args.dryRun || args['dry-run']);
    const hookSetup = !direct && !args.noPlugin && plans[0]?.includeHooks === true;
    const automatic = Boolean(args.auto || args.notebook)
      || firstRunRecall(homedir(), selectedAgent, Boolean(args.global), hookSetup);
    if (args.auto || args.notebook) {
      const reason = automaticSetupError(selectedAgent, Boolean(args.global), hookSetup, Boolean(args.notebook));
      if (reason || !args.auto) {
        p.log.error(reason ?? 'Use --notebook together with --auto in a trusted checkout.');
        process.exitCode = 1;
        return;
      }
    }

    if (dryRun) {
      p.intro('Memorix Setup (dry run)');
      for (const plan of plans) {
        p.note(
          [
            `Scope: ${args.global ? 'global user configuration' : 'current project only'}`,
            `MCP transport: ${plan.mcp}`,
            `Actions: ${plan.direct === 'remove' ? 'remove direct MCP entry' : plan.actions.join(', ') || 'none'}`,
            ...(plan.direct ? ['File: ' + getMcpAdapter(plan.agent as McpConfigAgent).getConfigPath(args.global ? undefined : process.cwd())] : []),
            `Hooks: ${plan.includeHooks ? 'included' : 'skipped'}`,
            automatic ? 'Set user memory.inject to auto for supported hooks.' : promptRecallHint(plan),
            ...(args.notebook ? ['Enable private automatic notes in this checkout only.'] : []),
            `Rules: ${plan.includeRules ? 'included' : 'skipped'}`,
            ...(plan.agent === 'codex' && !args.global
              ? [direct ? 'Target: .codex/config.toml (MCP only)' : 'Use --mcp-only for this project or --global for the user plugin.']
              : []),
          ].join('\n'),
          plan.agent,
        );
      }
      p.outro('Dry run complete. No files, plugins, hooks, or agent settings were changed.');
      return;
    }

    p.intro('Memorix Setup');
    for (const plan of plans) {
      const agent = plan.agent as AgentName;
      await installAgentSetup(agent, plan, Boolean(args.global), automatic);
      if (automatic) {
        const { detectProject } = await import('../../project/detector.js');
        const { getBaseDataDir } = await import('../../store/persistence.js');
        const root = detectProject(process.cwd())?.rootPath ?? process.cwd();
        const mode = await enableAutomaticMemory(root, homedir(), args.notebook ? getBaseDataDir() : undefined);
        if (mode !== 'auto') {
          p.log.warn('User preference saved. This project overrides automatic recall with ' + mode + '. No private grant added.');
        } else {
          p.log.success(agent === 'cursor'
            ? 'Private capture configured. Review the Cursor hook and start a fresh session. Recall uses local stdio MCP.'
            : 'Automatic recall configured. Host approval and a fresh session are required for delivery.');
          if (args.notebook) p.log.info('Private notes enabled for ' + root + '. Manage with memorix memory privacy.');
        }
        if (agent === 'codex') p.log.info('Review new hooks in Codex with /hooks. Setup never grants trust.');
      }
      if (plans.length === 1 && plan.actions.length && plan.direct !== 'remove') {
        if (!automatic) p.log.info(promptRecallHint(plan));
        p.log.info('Check configuration with memorix doctor agents --agent ' + agent + ' --scope ' + (args.global ? 'global' : 'project'));
        p.log.info('Test local storage and retrieval with memorix doctor verify.');
        if (agent === 'claude' || agent === 'gemini-cli') {
          p.log.info('Open the host in this folder. Review its trust prompt, then check the server with '
            + (agent === 'claude' ? 'claude' : 'gemini') + ' mcp list.');
          if (agent === 'gemini-cli' && args.global && !direct) {
            p.log.info('Check gemini skills list. If headless file access is workspace-only, prefer project setup for readable Skills.');
          }
        }
        if (agent === 'openclaw' && plan.direct) p.log.info('Check the tools with openclaw mcp probe memorix.');
      }
    }

    p.outro(plans.every(plan => !plan.actions.length) ? 'No setup actions selected. No changes made.'
      : 'Setup finished. Restart the target agent so it can load new plugins, MCP servers, rules, or hooks.');
  },
});
