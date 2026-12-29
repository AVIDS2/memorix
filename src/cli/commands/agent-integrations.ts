import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, delimiter, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import type { MCPServerEntry } from '../../types.js';
import type { AgentName } from '../../hooks/types.js';
import { OFFICIAL_MEMORIX_SKILLS } from '../../hooks/official-skills.js';
import {
  getAgentRulesPath,
  getAgentSkillsDir,
  guidanceRange,
  RULES_START,
  getGlobalConfigPath,
  getProjectConfigPath,
  installAgentGuidance,
} from '../../hooks/installers/index.js';
import {
  buildMemorixServer,
  hasGeminiRegistration,
  getMcpAdapter,
  installPluginPackage,
  configuredMcpTransport,
  openClawNodeEntry,
  rewriteBundledMemorixMcpToHttp,
  applyHostHookSettingsToBundle,
  installMcpConfig,
  migrateLegacyCodexIntegration,
  tryInstallCodexPlugin,
  type McpConfigAgent,
} from './setup.js';
import { getCliVersion } from '../version.js';
import { getBehaviorConfig } from '../../config/behavior.js';
import {
  PROMPT_RECALL_EVENTS,
  userOnlyTargets,
  getAgentIntegrationEntries,
  type IntegrationCapabilityManifest,
  type IntegrationLifecycleAction,
  type IntegrationTransport,
} from '../../integrations/registry.js';

export type AgentIntegrationScope = 'local' | 'project' | 'global' | 'all';
export type AgentIntegrationStatus = 'ok' | 'missing' | 'repairable' | 'skipped';

export interface AgentMcpCheck {
  scope: Exclude<AgentIntegrationScope, 'all'>;
  path: string;
  exists: boolean;
  status: AgentIntegrationStatus;
  issues: string[];
  /** This endpoint is supplied by an enabled Codex plugin, not config.toml. */
  managedByPlugin?: boolean;
  server?: {
    transport: 'stdio' | 'http';
    command?: string;
    args?: string[];
    url?: string;
    alwaysLoad?: boolean;
    envKeys?: string[];
  };
}

export interface AgentGuidanceCheck {
  scope: Exclude<AgentIntegrationScope, 'all'>;
  path: string;
  exists: boolean;
  status: AgentIntegrationStatus;
  issues: string[];
}

export interface AgentPluginCheck {
  scope: 'global';
  kind: 'bundle' | 'marketplace' | 'runtime' | 'hook-trust';
  path: string;
  exists: boolean;
  status: AgentIntegrationStatus;
  issues: string[];
  version?: string;
  hooks?: {
    declared: string[];
    expected: string[];
  };
  runtime?: {
    installed: boolean;
    enabled: boolean;
    version?: string;
  };
  hookTrust?: {
    trusted: string[];
    expected: string[];
  };
}

export interface AgentPluginStatus {
  status: AgentIntegrationStatus;
  issues: string[];
  checks: AgentPluginCheck[];
}

export interface AgentCapabilityParity {
  manifestVersion: IntegrationCapabilityManifest['schemaVersion'];
  expectedTransports: IntegrationTransport[];
  defaultTransport: IntegrationCapabilityManifest['transport']['default'];
  observedTransports: IntegrationTransport[];
  expectedArtifacts: string[];
  artifactStatus: Record<string, AgentIntegrationStatus>;
  artifactChecks: AgentArtifactCheck[];
  lifecycle: Record<IntegrationLifecycleAction, boolean>;
  status: AgentIntegrationStatus;
  issues: string[];
  source: IntegrationCapabilityManifest['source'];
}

export interface AgentArtifactCheck {
  kind: 'hooks' | 'rules' | 'guidance';
  scope: 'project' | 'global';
  path: string;
  exists: boolean;
  status: AgentIntegrationStatus;
}

export interface AgentIntegrationEntry {
  agent: AgentName;
  capability: AgentCapabilityParity;
  mcp: {
    status: AgentIntegrationStatus;
    issues: string[];
    checks: AgentMcpCheck[];
  };
  guidance: {
    status: AgentIntegrationStatus;
    issues: string[];
    checks: AgentGuidanceCheck[];
  };
  plugin: AgentPluginStatus;
}

export interface AgentIntegrationReport {
  runtime?: { cli: string; onPath?: string };
  projectRoot: string;
  injectionMode: ReturnType<typeof getBehaviorConfig>['sessionInject'];
  scope: AgentIntegrationScope;
  entries: AgentIntegrationEntry[];
  summary: {
    checked: number;
    ok: number;
    missing: number;
    repairable: number;
  };
  repairCommand: string;
}

export interface AgentRepairResult {
  projectRoot: string;
  scope: AgentIntegrationScope;
  changed: string[];
  skipped: string[];
  before: AgentIntegrationReport;
  after?: AgentIntegrationReport;
}

const GUIDANCE_AGENTS = new Set<AgentName>([
  'claude',
  'codex',
  'cursor',
  'windsurf',
  'copilot',
  'gemini-cli',
  'antigravity',
  'kiro',
  'opencode',
  'trae',
  'dsh',
  'workbuddy',
  'qwen',
  'grok',
]);

const CODEX_PLUGIN_NAME = 'memorix';
const CODEX_PLUGIN_MARKETPLACE = 'personal';
const CODEX_PLUGIN_ID = `${CODEX_PLUGIN_NAME}@${CODEX_PLUGIN_MARKETPLACE}`;
const CODEX_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PreCompact', 'Stop'];
const CODEX_HOOK_STATE_NAMES = ['session_start', 'user_prompt_submit', 'post_tool_use', 'pre_compact', 'stop'];

type ConcreteAgentIntegrationScope = Exclude<AgentIntegrationScope, 'all'>;
type JsonRecord = Record<string, unknown>;

function requestedAgents(agent?: string): AgentName[] {
  const all = getAgentIntegrationEntries().map(entry => entry.agent);
  if (!agent || agent === 'all') return all;
  if (!all.includes(agent as AgentName)) throw new Error('Unknown agent. Run memorix setup --list to see supported names.');
  return [agent as AgentName];
}

function checkedScope(scope?: string): AgentIntegrationScope {
  if (scope === undefined) return 'all';
  if (scope === 'local' || scope === 'project' || scope === 'global' || scope === 'all') return scope;
  throw new Error('Unknown scope. Use local, project, global or all.');
}

function requestedMcpScopes(agent: AgentName, scope?: string): ConcreteAgentIntegrationScope[] {
  if (userOnlyTargets.has(agent)) return scope === 'global' || scope === 'all' || !scope ? ['global'] : [];
  if (scope === 'local') return agent === 'claude' ? ['local'] : [];
  if (scope === 'project' || scope === 'global') return [scope];
  return agent === 'claude' ? ['local', 'project', 'global'] : ['project', 'global'];
}

function requestedGuidanceScopes(scope?: string): ConcreteAgentIntegrationScope[] {
  if (scope === 'project' || scope === 'global') return [scope];
  if (scope === 'local') return [];
  return ['project', 'global'];
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function worstStatus(statuses: AgentIntegrationStatus[]): AgentIntegrationStatus {
  if (statuses.includes('repairable')) return 'repairable';
  if (statuses.includes('missing')) return 'missing';
  if (statuses.includes('ok')) return 'ok';
  return 'skipped';
}

function isDirectSetup(mcp: { checks: AgentMcpCheck[] }): boolean {
  return mcp.checks.length === 1 && mcp.checks[0].status === 'ok' && !mcp.checks[0].managedByPlugin
    && mcp.checks[0].server?.args?.slice(-3).join(' ') === 'serve --mode micro';
}

function capabilityParity(
  agent: AgentName,
  projectRoot: string,
  scope: AgentIntegrationScope,
  mcp: AgentIntegrationEntry['mcp'],
  guidance: AgentIntegrationEntry['guidance'],
  plugin: AgentPluginStatus,
): AgentCapabilityParity {
  const manifest = getAgentIntegrationEntries().find(entry => entry.agent === agent)?.capabilities;
  if (!manifest) {
    return {
      manifestVersion: '1',
      expectedTransports: [],
      defaultTransport: 'none',
      observedTransports: [],
      expectedArtifacts: [],
      artifactStatus: {},
      artifactChecks: [],
      lifecycle: { install: false, repair: false, doctor: false, uninstall: false },
      status: 'missing',
      issues: ['manifest-missing'],
      source: {
        registry: 'src/integrations/registry.ts',
        generatedBy: [],
        documentation: [],
      },
    };
  }

  // The Codex project setup owns only its MCP entry. The user plugin is
  // inspected through its own manifest and hook-trust checks, never a
  // second standalone hooks.json in the checkout.
  const codexProjectOnly = agent === 'codex' && scope === 'project';
  const expectedArtifacts = codexProjectOnly || isDirectSetup(mcp) ? [] : [
    ...(manifest.artifacts.packageFiles.length > 0 ? ['package'] : []),
    ...(manifest.artifacts.hookFiles.length > 0 ? ['hooks'] : []),
    ...(manifest.artifacts.ruleFiles.length > 0 ? ['rules'] : []),
    ...(manifest.artifacts.skillFiles.length > 0 ? ['skills'] : []),
    ...(manifest.artifacts.guidanceFiles.length > 0 ? ['guidance'] : []),
  ];
  const artifactStatus: Record<string, AgentIntegrationStatus> = {};
  if (manifest.transport.supported.length > 0) artifactStatus.mcp = mcp.status;
  if (manifest.artifacts.packageFiles.length > 0) artifactStatus.package = plugin.status;
  if (manifest.artifacts.hookFiles.length > 0) {
    artifactStatus.hooks = plugin.checks.length > 0 ? plugin.status : 'skipped';
  }
  if (manifest.artifacts.ruleFiles.length > 0 || manifest.artifacts.guidanceFiles.length > 0) {
    artifactStatus.guidance = guidance.status;
  }
  if (manifest.artifacts.skillFiles.length > 0) {
    artifactStatus.skills = plugin.checks.length > 0 ? plugin.status : 'skipped';
  }

  const artifactChecks: AgentArtifactCheck[] = [];
  for (const check of guidance.checks) {
    if (check.scope === 'local') continue;
    const kind = manifest.artifacts.ruleFiles.length > 0 ? 'rules' : 'guidance';
    artifactChecks.push({
      kind,
      scope: check.scope,
      path: check.path,
      exists: check.exists,
      status: check.status,
    });
  }
  if (!isDirectSetup(mcp) && manifest.hooks.supported && agent !== 'codex') {
    const artifactScopes = requestedGuidanceScopes(scope)
      .filter((value): value is 'project' | 'global' => value !== 'local');
    for (const artifactScope of artifactScopes) {
      if (mcp.checks.some(c => c.scope === artifactScope && c.managedByPlugin) && agent !== 'gemini-cli') continue;
      const path = artifactScope === 'project'
        ? getProjectConfigPath(agent, projectRoot)
        : getGlobalConfigPath(agent);
      if (!path) continue;
      const exists = existsSync(path);
      artifactChecks.push({
        kind: 'hooks',
        scope: artifactScope,
        path,
        exists,
        status: exists ? 'ok' : 'missing',
      });
    }
  }

  const observedTransports = [...new Set(mcp.checks
    .map(check => check.server?.transport)
    .filter((transport): transport is IntegrationTransport => transport === 'stdio' || transport === 'http'))];
  const parityStatuses = [
    ...Object.values(artifactStatus),
    ...artifactChecks.map(check => check.status),
  ];
  const issues = Object.entries(artifactStatus)
    .filter(([, status]) => status === 'missing' || status === 'repairable')
    .map(([kind, status]) => `${kind}-${status}`);
  issues.push(...artifactChecks
    .filter(check => check.status === 'missing' || check.status === 'repairable')
    .map(check => `${check.kind}-${check.scope}-${check.status}`));
  if (manifest.transport.supported.length > 0 && mcp.status === 'skipped') {
    issues.push('transport-not-checked');
  }

  return {
    manifestVersion: manifest.schemaVersion,
    expectedTransports: [...manifest.transport.supported],
    defaultTransport: manifest.transport.default,
    observedTransports,
    expectedArtifacts,
    artifactStatus,
    artifactChecks,
    lifecycle: { ...manifest.lifecycle },
    status: worstStatus(parityStatuses),
    issues: unique(issues),
    source: manifest.source,
  };
}

function isMcpConfigAgent(agent: AgentName): agent is McpConfigAgent {
  // Grok has a setup-only HTTP adapter. Doctor/repair skip it so a default
  // host-owned Grok MCP is not reported as missing.
  return agent !== 'grok' && agent !== 'memcode';
}

function isActionableMcpRepairIssue(issue: string): boolean {
  return issue !== 'memorix-server-missing';
}

function aggregateMcpStatus(checks: AgentMcpCheck[]): AgentIntegrationStatus {
  const actionableRepair = checks.some((check) =>
    check.status === 'repairable' && check.issues.some(isActionableMcpRepairIssue)
  );
  if (actionableRepair) return 'repairable';
  if (checks.some((check) => check.status === 'ok')) return 'ok';
  if (checks.some((check) => check.status === 'repairable')) return 'repairable';
  if (checks.some((check) => check.status === 'missing')) return 'missing';
  return 'skipped';
}

function aggregateMcpIssues(checks: AgentMcpCheck[]): string[] {
  const status = aggregateMcpStatus(checks);
  if (status === 'repairable') {
    return unique(checks
      .filter((check) => check.status === 'repairable')
      .flatMap((check) => check.issues.filter(isActionableMcpRepairIssue)));
  }
  if (status === 'missing') {
    return unique(checks.filter((check) => check.status === 'missing').flatMap((check) => check.issues));
  }
  return [];
}

function aggregateGuidanceStatus(checks: AgentGuidanceCheck[]): AgentIntegrationStatus {
  const projectCheck = checks.find((check) => check.scope === 'project');
  if (projectCheck?.status === 'repairable') return 'repairable';
  if (checks.some((check) => check.status === 'ok')) return 'ok';
  if (checks.some((check) => check.status === 'repairable')) return 'repairable';
  if (checks.some((check) => check.status === 'missing')) return 'missing';
  return 'skipped';
}

function aggregateGuidanceIssues(checks: AgentGuidanceCheck[]): string[] {
  const status = aggregateGuidanceStatus(checks);
  if (status === 'repairable') {
    const projectCheck = checks.find((check) => check.scope === 'project');
    if (projectCheck?.status === 'repairable') return projectCheck.issues;
    return unique(checks.filter((check) => check.status === 'repairable').flatMap((check) => check.issues));
  }
  if (status === 'missing') {
    return unique(checks.filter((check) => check.status === 'missing').flatMap((check) => check.issues));
  }
  return [];
}

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null;
}

function asRecordArray(value: unknown): JsonRecord[] {
  return Array.isArray(value)
    ? value.map(asRecord).filter((entry): entry is JsonRecord => entry !== null)
    : [];
}

function codexPluginPath(): string {
  return `${homedir()}/plugins/${CODEX_PLUGIN_NAME}`;
}

function codexPluginMcpPath(): string {
  return `${codexPluginPath()}/.mcp.json`;
}

function codexMarketplacePath(): string {
  return `${homedir()}/.agents/plugins/marketplace.json`;
}

function codexConfigPath(): string {
  return `${homedir()}/.codex/config.toml`;
}

function normalizeMarketplacePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//, '');
}

function isMemorixCodexPlugin(value: JsonRecord): boolean {
  return value.pluginId === CODEX_PLUGIN_ID
    || (value.name === CODEX_PLUGIN_NAME && value.marketplaceName === CODEX_PLUGIN_MARKETPLACE);
}

export function parseCodexPluginList(output: string): AgentPluginCheck['runtime'] | null {
  try {
    const start = output.indexOf('{');
    const end = output.lastIndexOf('}');
    if (start < 0 || end < start) return null;
    const parsed = asRecord(JSON.parse(output.slice(start, end + 1)));
    if (!parsed) return null;
    const entries = [...asRecordArray(parsed.installed), ...asRecordArray(parsed.available)];
    const plugin = entries.find(isMemorixCodexPlugin);
    if (!plugin) return { installed: false, enabled: false };
    return {
      installed: plugin.installed === true,
      enabled: plugin.enabled === true,
      ...(typeof plugin.version === 'string' ? { version: plugin.version } : {}),
    };
  } catch {
    return null;
  }
}

async function inspectCodexPluginBundle(): Promise<AgentPluginCheck> {
  const pluginPath = codexPluginPath();
  const manifestPath = `${pluginPath}/.codex-plugin/plugin.json`;
  const hooksPath = `${pluginPath}/hooks/hooks.json`;
  const mcpPath = codexPluginMcpPath();
  if (!existsSync(pluginPath)) {
    return {
      scope: 'global',
      kind: 'bundle',
      path: pluginPath,
      exists: false,
      status: 'missing',
      issues: ['codex-plugin-bundle-missing'],
    };
  }
  if (!existsSync(manifestPath)) {
    return {
      scope: 'global',
      kind: 'bundle',
      path: manifestPath,
      exists: false,
      status: 'repairable',
      issues: ['codex-plugin-manifest-missing'],
    };
  }

  let manifest: JsonRecord | null = null;
  try {
    manifest = asRecord(JSON.parse(await readFile(manifestPath, 'utf-8')));
  } catch {
    return {
      scope: 'global',
      kind: 'bundle',
      path: manifestPath,
      exists: true,
      status: 'repairable',
      issues: ['codex-plugin-manifest-unreadable'],
    };
  }
  if (!manifest || manifest.name !== CODEX_PLUGIN_NAME) {
    return {
      scope: 'global',
      kind: 'bundle',
      path: manifestPath,
      exists: true,
      status: 'repairable',
      issues: ['codex-plugin-manifest-invalid'],
    };
  }

  const version = typeof manifest.version === 'string' ? manifest.version : undefined;
  const issues: string[] = [];
  if (version !== getCliVersion()) issues.push('codex-plugin-version-mismatch');
  if (manifest.hooks !== './hooks/hooks.json') issues.push('codex-hook-manifest-missing');

  if (!existsSync(mcpPath)) {
    issues.push('codex-plugin-mcp-manifest-missing');
  } else {
    try {
      const mcpConfig = asRecord(JSON.parse(await readFile(mcpPath, 'utf-8')));
      const server = coerceMcpServer('memorix', asRecord(mcpConfig?.mcpServers)?.memorix);
      if (!server || (!server.url && !isRecommendedStdioServer(server))) {
        issues.push('codex-plugin-mcp-manifest-invalid');
      }
    } catch {
      issues.push('codex-plugin-mcp-manifest-unreadable');
    }
  }

  let declared: string[] = [];
  if (!existsSync(hooksPath)) {
    issues.push('codex-hook-manifest-missing');
  } else {
    try {
      const hooksConfig = asRecord(JSON.parse(await readFile(hooksPath, 'utf-8')));
      const hooks = asRecord(hooksConfig?.hooks);
      declared = hooks ? Object.keys(hooks) : [];
      if (CODEX_HOOK_EVENTS.some((event) => !declared.includes(event))) {
        issues.push('codex-hook-events-missing');
      }
    } catch {
      issues.push('codex-hook-manifest-unreadable');
    }
  }

  return {
    scope: 'global',
    kind: 'bundle',
    path: pluginPath,
    exists: true,
    status: issues.length > 0 ? 'repairable' : 'ok',
    issues: unique(issues),
    ...(version ? { version } : {}),
    hooks: { declared, expected: [...CODEX_HOOK_EVENTS] },
  };
}

async function inspectCodexMarketplace(): Promise<AgentPluginCheck> {
  const marketplacePath = codexMarketplacePath();
  if (!existsSync(marketplacePath)) {
    return {
      scope: 'global',
      kind: 'marketplace',
      path: marketplacePath,
      exists: false,
      status: 'missing',
      issues: ['codex-marketplace-missing'],
    };
  }

  let catalog: JsonRecord | null = null;
  try {
    catalog = asRecord(JSON.parse(await readFile(marketplacePath, 'utf-8')));
  } catch {
    return {
      scope: 'global',
      kind: 'marketplace',
      path: marketplacePath,
      exists: true,
      status: 'repairable',
      issues: ['codex-marketplace-unreadable'],
    };
  }

  const entry = asRecordArray(catalog?.plugins).find((plugin) => plugin.name === CODEX_PLUGIN_NAME);
  if (!entry) {
    return {
      scope: 'global',
      kind: 'marketplace',
      path: marketplacePath,
      exists: true,
      status: 'repairable',
      issues: ['codex-marketplace-entry-missing'],
    };
  }

  const source = asRecord(entry.source);
  const sourcePath = typeof source?.path === 'string' ? source.path : '';
  const issues = source?.source === 'local' && normalizeMarketplacePath(sourcePath) === 'plugins/memorix'
    ? []
    : ['codex-marketplace-entry-stale'];
  return {
    scope: 'global',
    kind: 'marketplace',
    path: marketplacePath,
    exists: true,
    status: issues.length > 0 ? 'repairable' : 'ok',
    issues,
  };
}

function inspectCodexPluginRuntime(): AgentPluginCheck {
  const command = 'codex plugin list --marketplace personal --available --json';
  const result = spawnSync('codex', ['plugin', 'list', '--marketplace', CODEX_PLUGIN_MARKETPLACE, '--available', '--json'], {
    timeout: 15000,
    encoding: 'utf-8',
    stdio: 'pipe',
    shell: process.platform === 'win32',
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    return {
      scope: 'global',
      kind: 'runtime',
      path: command,
      exists: false,
      status: 'skipped',
      issues: ['codex-plugin-runtime-unavailable'],
    };
  }

  const runtime = parseCodexPluginList(String(result.stdout ?? ''));
  if (!runtime) {
    return {
      scope: 'global',
      kind: 'runtime',
      path: command,
      exists: true,
      status: 'skipped',
      issues: ['codex-plugin-runtime-unreadable'],
    };
  }

  const issues: string[] = [];
  if (!runtime.installed) issues.push('codex-plugin-not-installed');
  else if (!runtime.enabled) issues.push('codex-plugin-disabled');
  return {
    scope: 'global',
    kind: 'runtime',
    path: command,
    exists: true,
    status: issues.length > 0 ? 'repairable' : 'ok',
    issues,
    runtime,
  };
}

async function inspectCodexHookTrust(): Promise<AgentPluginCheck> {
  const configPath = codexConfigPath();
  if (!existsSync(configPath)) {
    return {
      scope: 'global',
      kind: 'hook-trust',
      path: configPath,
      exists: false,
      status: 'skipped',
      issues: ['codex-hook-trust-unavailable'],
    };
  }

  let config = '';
  try {
    config = await readFile(configPath, 'utf-8');
  } catch {
    return {
      scope: 'global',
      kind: 'hook-trust',
      path: configPath,
      exists: true,
      status: 'skipped',
      issues: ['codex-hook-trust-unreadable'],
    };
  }

  const blocks = config.split(/(?=^[ \t]*\[)/m);
  const trusted = CODEX_HOOK_STATE_NAMES.filter(event => blocks.some(block =>
    block.trimStart().startsWith(`[hooks.state."${CODEX_PLUGIN_ID}:hooks/hooks.json:${event}:`) &&
    /^\s*trusted_hash\s*=\s*["']sha256:[^"'\s]+["']/m.test(block) &&
    !/^\s*enabled\s*=\s*false\b/m.test(block)));
  const issues = trusted.length === CODEX_HOOK_STATE_NAMES.length ? [] : ['codex-hook-trust-pending'];
  return {
    scope: 'global',
    kind: 'hook-trust',
    path: configPath,
    exists: true,
    // Codex records hook approval only after the user has reviewed it. Memorix
    // must not treat an intentional, host-owned consent step as a broken setup.
    status: issues.length > 0 ? 'skipped' : 'ok',
    issues,
    hookTrust: { trusted, expected: [...CODEX_HOOK_STATE_NAMES] },
  };
}

function aggregatePluginStatus(checks: AgentPluginCheck[]): AgentIntegrationStatus {
  if (checks.length === 0) return 'skipped';
  return worstStatus(checks.map((check) => check.status));
}

function aggregatePluginIssues(checks: AgentPluginCheck[]): string[] {
  const status = aggregatePluginStatus(checks);
  if (status === 'ok') {
    return unique(checks.filter((check) => check.status === 'skipped').flatMap((check) => check.issues));
  }
  if (status === 'repairable') {
    return unique(checks
      .filter((check) => check.status === 'repairable' || check.status === 'missing')
      .flatMap((check) => check.issues));
  }
  return unique(checks
    .filter((check) => check.status === status)
    .flatMap((check) => check.issues));
}

async function inspectPlugin(agent: AgentName, scope: AgentIntegrationScope): Promise<AgentPluginStatus> {
  if (agent !== 'codex' || scope === 'local' || scope === 'project') {
    return { status: 'skipped', issues: [], checks: [] };
  }

  const checks = [
    await inspectCodexPluginBundle(),
    await inspectCodexMarketplace(),
    inspectCodexPluginRuntime(),
    await inspectCodexHookTrust(),
  ];
  return {
    status: aggregatePluginStatus(checks),
    issues: aggregatePluginIssues(checks),
    checks,
  };
}

function usesInstalledNodeEntry(server: MCPServerEntry): boolean {
  const entry = openClawNodeEntry();
  return !!entry && server.command.toLowerCase() === process.execPath.toLowerCase()
    && server.args?.[0]?.toLowerCase() === entry.toLowerCase() && server.args[1] === 'serve';
}

function looksLikeStaleMemorixCommand(server: MCPServerEntry): boolean {
  if (usesInstalledNodeEntry(server)) return false;
  const text = [server.command, ...(server.args ?? [])].join(' ');
  return /[\\/]\.worktrees[\\/]/i.test(text) || /[\\/]dist[\\/]cli[\\/]index\.js/i.test(text);
}

function isProjectBuild(server: MCPServerEntry, projectRoot: string): boolean {
  if (!/^node(?:\.exe)?$/i.test(basename(server.command)) || server.args?.[1] !== 'serve') return false;
  const entry = resolve(projectRoot, 'dist/cli/index.js');
  return resolve(projectRoot, server.args[0]) === entry && existsSync(entry);
}

function isRecommendedStdioServer(server: MCPServerEntry): boolean {
  if (usesInstalledNodeEntry(server)) return true;
  const commandBase = basename(server.command).toLowerCase().replace(/\.(cmd|ps1|exe)$/i, '');
  return commandBase === 'memorix' && server.args?.[0] === 'serve';
}

function sanitizeServer(server: MCPServerEntry): AgentMcpCheck['server'] {
  if (server.url) {
    return {
      transport: 'http',
      url: server.url,
      envKeys: server.env ? Object.keys(server.env) : undefined,
    };
  }
  return {
    transport: 'stdio',
    command: server.command,
    args: server.args ?? [],
    alwaysLoad: server.alwaysLoad,
    envKeys: server.env ? Object.keys(server.env) : undefined,
  };
}

function normalizeProjectKey(projectRoot: string): string {
  return canonicalProjectPath(projectRoot).toLowerCase();
}

function defaultClaudeProjectKey(projectRoot: string): string {
  return canonicalProjectPath(projectRoot);
}

function canonicalProjectPath(projectRoot: string): string {
  const resolved = resolve(projectRoot);
  const canonical = existsSync(resolved) ? realpathSync(resolved) : resolved;
  return canonical.replace(/\\/g, '/');
}

function getClaudeLocalConfigPath(): string {
  return `${homedir()}/.claude.json`;
}

function coerceMcpServer(name: string, value: unknown): MCPServerEntry | null {
  const entry = asRecord(value);
  if (!entry) return null;
  const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
  return {
    name,
    command: typeof entry.command === 'string' ? entry.command : '',
    args,
    ...(asRecord(entry.env) ? { env: entry.env as Record<string, string> } : {}),
    ...(typeof entry.url === 'string' ? { url: entry.url } : {}),
    ...(entry.alwaysLoad === true ? { alwaysLoad: true } : {}),
    ...(entry.disabled === true || entry.enabled === false ? { disabled: true } : {}),
  };
}

function findClaudeLocalProject(config: JsonRecord, projectRoot: string): { key: string; project: JsonRecord } | null {
  const projects = asRecord(config.projects);
  if (!projects) return null;
  const target = normalizeProjectKey(projectRoot);
  for (const [key, value] of Object.entries(projects)) {
    if (normalizeProjectKey(key) !== target) continue;
    const project = asRecord(value);
    return project ? { key, project } : null;
  }
  return null;
}

async function inspectClaudeLocalMcp(projectRoot: string): Promise<AgentMcpCheck> {
  const configPath = getClaudeLocalConfigPath();
  if (!existsSync(configPath)) {
    return {
      scope: 'local',
      path: configPath,
      exists: false,
      status: 'missing',
      issues: ['mcp-config-missing'],
    };
  }

  let config: JsonRecord = {};
  try {
    config = JSON.parse(await readFile(configPath, 'utf-8')) as JsonRecord;
  } catch {
    return {
      scope: 'local',
      path: configPath,
      exists: true,
      status: 'repairable',
      issues: ['mcp-config-unreadable'],
    };
  }

  const localProject = findClaudeLocalProject(config, projectRoot);
  const pathLabel = localProject ? `${configPath}#projects[${localProject.key}]` : configPath;
  if (!localProject) {
    return {
      scope: 'local',
      path: pathLabel,
      exists: true,
      status: 'missing',
      issues: ['mcp-config-missing'],
    };
  }

  const servers = asRecord(localProject.project.mcpServers);
  const server = coerceMcpServer('memorix', servers?.memorix);
  if (!server) {
    return {
      scope: 'local',
      path: pathLabel,
      exists: true,
      status: 'repairable',
      issues: ['memorix-server-missing'],
    };
  }

  const issues: string[] = [];
  if (!server.url && looksLikeStaleMemorixCommand(server)) issues.push('stale-command-path');
  if (!server.url && !isRecommendedStdioServer(server)) issues.push('nonstandard-mcp-command');
  if (server.alwaysLoad !== true) issues.push('claude-always-load-missing');

  return {
    scope: 'local',
    path: pathLabel,
    exists: true,
    status: issues.length > 0 ? 'repairable' : 'ok',
    issues,
    server: sanitizeServer(server),
  };
}

async function installClaudeLocalMcpConfig(projectRoot: string): Promise<void> {
  const configPath = getClaudeLocalConfigPath();
  let config: JsonRecord = {};
  try {
    config = JSON.parse(await readFile(configPath, 'utf-8')) as JsonRecord;
  } catch {
    config = {};
  }

  const projects = asRecord(config.projects) ?? {};
  const existing = findClaudeLocalProject({ ...config, projects }, projectRoot);
  const projectKey = existing?.key ?? defaultClaudeProjectKey(projectRoot);
  const project = existing?.project ?? asRecord(projects[projectKey]) ?? {};
  const mcpServers = asRecord(project.mcpServers) ?? {};
  const server = buildMemorixServer(configuredMcpTransport());
  server.alwaysLoad = true;

  mcpServers.memorix = server.url ? { type: 'http', url: server.url, alwaysLoad: true } : {
    type: 'stdio',
    command: server.command,
    args: server.args,
    alwaysLoad: true,
  };
  project.mcpServers = mcpServers;
  projects[projectKey] = project;
  config.projects = projects;

  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
}

async function pluginHttpUrl(filePath: string): Promise<string | undefined> {
  if (!existsSync(filePath)) return undefined;
  try {
    const config = JSON.parse(await readFile(filePath, 'utf8'));
    const url = config?.mcpServers?.memorix?.url;
    if (typeof url === 'string' && /^https?:\/\//i.test(url) && URL.canParse(url)) return url;
  } catch { /* Broken manifests are checked by the normal repair path. */ }
  return undefined;
}

function bundledManifest(agent: McpConfigAgent, root: string, scope: ConcreteAgentIntegrationScope) {
  if (scope === 'project' && agent === 'antigravity') return resolve(root, '.agents/plugins/memorix/mcp_config.json');
  if (scope !== 'global') return;
  const home = homedir();
  switch (agent) {
    case 'codex': return codexPluginMcpPath();
    case 'copilot': return resolve(getMcpAdapter(agent).getConfigPath(), '..', 'plugins/local/memorix/.mcp.json');
    case 'claude': return resolve(home, '.claude/plugins/marketplaces/memorix-local/plugins/memorix/.mcp.json');
    case 'codebuddy': return resolve(home, '.codebuddy/memorix-local/plugins/memorix/.mcp.json');
    case 'gemini-cli': return hasGeminiRegistration(home) ? resolve(home, '.gemini/extensions/memorix/gemini-extension.json') : undefined;
    case 'openclaw': return resolve(home, '.openclaw/extensions/memorix/.mcp.json');
    case 'antigravity': return resolve(home, '.gemini/config/plugins/memorix/mcp_config.json');
  }
}

async function inspectBundledMcp(agent: McpConfigAgent, root: string, scope: ConcreteAgentIntegrationScope): Promise<AgentMcpCheck | null> {
  const mcpPath = bundledManifest(agent, root, scope);
  if (!mcpPath) return null;
  if (!existsSync(mcpPath)) {
    if (agent !== 'codex' || !inspectCodexPluginRuntime().runtime?.enabled) return null;
    return {
      scope: 'global',
      path: mcpPath,
      exists: false,
      status: 'repairable',
      issues: ['codex-plugin-mcp-manifest-missing'],
      managedByPlugin: true,
    };
  }

  try {
    const config = asRecord(JSON.parse(await readFile(mcpPath, 'utf-8')));
    const server = coerceMcpServer('memorix', asRecord(config?.mcpServers)?.memorix);
    if (!server) {
      return {
        scope,
        path: mcpPath,
        exists: true,
        status: 'repairable',
        issues: [agent + '-plugin-mcp-manifest-invalid'],
        managedByPlugin: true,
      };
    }
    const issues: string[] = [];
    if (server.disabled) issues.push('memorix-server-disabled');
    if (server.url && (!/^https?:\/\//i.test(server.url) || !URL.canParse(server.url))) issues.push('invalid-mcp-url');
    if (looksLikeStaleMemorixCommand(server)) issues.push('stale-command-path');
    if (!server.url && !isRecommendedStdioServer(server)) issues.push('nonstandard-mcp-command');
    return {
      scope,
      path: mcpPath,
      exists: true,
      status: issues.length > 0 ? 'repairable' : 'ok',
      issues,
      managedByPlugin: true,
      server: sanitizeServer(server),
    };
  } catch {
    return {
      scope,
      path: mcpPath,
      exists: true,
      status: 'repairable',
      issues: [agent + '-plugin-mcp-manifest-unreadable'],
      managedByPlugin: true,
    };
  }
}

async function inspectOptionalGrokMcp(scope: AgentIntegrationScope): Promise<AgentIntegrationEntry['mcp']> {
  if (scope === 'project' || scope === 'local') {
    return { status: 'skipped', issues: ['mcp-host-owned'], checks: [] };
  }

  const adapter = getMcpAdapter('grok');
  const configPath = adapter.getConfigPath();
  if (!existsSync(configPath)) {
    return {
      status: 'skipped',
      issues: ['mcp-host-owned'],
      checks: [{
        scope: 'global',
        path: configPath,
        exists: false,
        status: 'skipped',
        issues: ['mcp-host-owned'],
      }],
    };
  }

  const content = await readFile(configPath, 'utf-8');
  const server = adapter.parse(content).find((entry) => entry.name === 'memorix');
  if (!server) {
    return {
      status: 'skipped',
      issues: ['mcp-host-owned'],
      checks: [{
        scope: 'global',
        path: configPath,
        exists: true,
        status: 'skipped',
        issues: ['mcp-host-owned'],
      }],
    };
  }

  const issues: string[] = [];
  if (!server.url && looksLikeStaleMemorixCommand(server)) issues.push('stale-command-path');
  if (!server.url && !isRecommendedStdioServer(server)) issues.push('nonstandard-mcp-command');
  return {
    status: issues.length > 0 ? 'repairable' : 'ok',
    issues,
    checks: [{
      scope: 'global',
      path: configPath,
      exists: true,
      status: issues.length > 0 ? 'repairable' : 'ok',
      issues,
      server: sanitizeServer(server),
    }],
  };
}

async function inspectMcp(agent: AgentName, projectRoot: string, scope: AgentIntegrationScope): Promise<AgentIntegrationEntry['mcp']> {
  if (agent === 'grok') return inspectOptionalGrokMcp(scope);
  if (!isMcpConfigAgent(agent)) {
    return { status: 'skipped', issues: ['mcp-managed-by-package'], checks: [] };
  }

  const adapter = getMcpAdapter(agent);
  const checks: AgentMcpCheck[] = [];

  for (const targetScope of requestedMcpScopes(agent, scope)) {
    if (agent === 'claude' && targetScope === 'local') {
      checks.push(await inspectClaudeLocalMcp(projectRoot));
      continue;
    }

    const configPath = adapter.getConfigPath(targetScope === 'project' ? projectRoot : undefined);
    if (targetScope === 'global' && checks.some(check => check.path === configPath) && scope === 'all') {
      // User-level-only adapters (Trae, DSH) resolve one path for every
      // scope. Deduplicate only when the project iteration also runs;
      // an explicit global-only scope must still inspect the shared path.
      continue;
    }

    const content = existsSync(configPath) ? await readFile(configPath, 'utf-8') : undefined;
    const server = content && adapter.parse(content).find(entry => entry.name === 'memorix');
    // A plugin can be the sole transport. A standalone entry, including an
    // explicitly disabled one, must remain visible to its owner.
    if (!server) {
      const bundled = await inspectBundledMcp(agent, projectRoot, targetScope);
      if (bundled) {
        checks.push(bundled);
        continue;
      }
    }
    if (content === undefined) {
      checks.push({ scope: targetScope, path: configPath, exists: false, status: 'missing', issues: ['mcp-config-missing'] });
      continue;
    }
    if (agent === 'claude' && targetScope === 'global') {
      try {
        const parsed = JSON.parse(content) as JsonRecord;
        if (asRecord(parsed.projects) && !asRecord(parsed.mcpServers)) {
          checks.push({
            scope: targetScope,
            path: configPath,
            exists: true,
            status: 'missing',
            issues: ['mcp-config-missing'],
          });
          continue;
        }
      } catch {
        checks.push({
          scope: targetScope,
          path: configPath,
          exists: true,
          status: 'repairable',
          issues: ['mcp-config-unreadable'],
        });
        continue;
      }
    }

    if (!server) {
      checks.push({
        scope: targetScope,
        path: configPath,
        exists: true,
        status: 'repairable',
        issues: ['memorix-server-missing'],
      });
      continue;
    }

    const issues: string[] = [];
    const projectBuild = agent === 'codex' && targetScope === 'project' && isProjectBuild(server, projectRoot);
    if (server.disabled) issues.push('memorix-server-disabled');
    if (!server.url && !projectBuild && looksLikeStaleMemorixCommand(server)) issues.push('stale-command-path');
    if (!server.url && !projectBuild && !isRecommendedStdioServer(server)) issues.push('nonstandard-mcp-command');
    if (agent === 'claude' && server.alwaysLoad !== true) issues.push('claude-always-load-missing');

    checks.push({
      scope: targetScope,
      path: configPath,
      exists: true,
      status: issues.length > 0 ? 'repairable' : 'ok',
      issues,
      server: sanitizeServer(server),
    });
  }

  return {
    status: aggregateMcpStatus(checks),
    issues: aggregateMcpIssues(checks),
    checks,
  };
}

function isCurrentGuidance(content: string): boolean {
  return content.includes(RULES_START) &&
    content.includes('<!-- memorix:end -->') &&
    content.includes('memorix_project_context') &&
    content.includes('read-only work');
}

async function inspectGuidance(agent: AgentName, projectRoot: string, scope: AgentIntegrationScope, bundledGlobal = false): Promise<AgentIntegrationEntry['guidance']> {
  if (!GUIDANCE_AGENTS.has(agent)) {
    return { status: 'skipped', issues: ['guidance-managed-by-package'], checks: [] };
  }

  const checks: AgentGuidanceCheck[] = [];
  for (const targetScope of requestedGuidanceScopes(scope)) {
    // Never add a duplicate global rule when the host loads its plugin guidance.
    if (targetScope === 'global' && (bundledGlobal || agent === 'workbuddy')) continue;
    const root = targetScope === 'project' ? projectRoot : homedir();
    const rulesPath = getAgentRulesPath(agent, root, targetScope === 'global');

    if (!rulesPath) continue;
    if (!existsSync(rulesPath)) {
      if (agent === 'codex') continue;
      checks.push({
        scope: targetScope,
        path: rulesPath,
        exists: false,
        status: 'missing',
        issues: ['guidance-missing'],
      });
      continue;
    }

    const content = await readFile(rulesPath, 'utf-8');
    // Codex MCP and plugins work without a standalone instruction block.
    // An unrelated AGENTS.md belongs to the user and needs no repair.
    if (agent === 'codex' && !content.includes('<!-- memorix:') && !guidanceRange(content)) continue;
    const issues = isCurrentGuidance(content) ? [] : ['guidance-outdated'];
    if (agent === 'workbuddy' && targetScope === 'project') {
      const dir = getAgentSkillsDir(agent, root, false);
      if (!dir || OFFICIAL_MEMORIX_SKILLS.some(skill => !existsSync(resolve(dir, skill.name, 'SKILL.md')))) {
        issues.push('workbuddy-project-skills-missing');
      }
    }
    checks.push({
      scope: targetScope,
      path: rulesPath,
      exists: true,
      status: issues.length > 0 ? 'repairable' : 'ok',
      issues,
    });
  }

  return {
    status: checks.length ? aggregateGuidanceStatus(checks) : 'skipped',
    issues: aggregateGuidanceIssues(checks),
    checks,
  };
}

export async function inspectAgentIntegrations(options: {
  projectRoot?: string;
  agent?: string;
  scope?: string;
} = {}): Promise<AgentIntegrationReport> {
  const projectRoot = options.projectRoot ?? process.cwd();
  const scope = checkedScope(options.scope);
  const agents = requestedAgents(options.agent);
  const entries: AgentIntegrationEntry[] = [];

  for (const agent of agents) {
    if (userOnlyTargets.has(agent) && (scope === 'project' || scope === 'local')) {
      if (options.agent && options.agent !== 'all') throw new Error(agent + ' has user-level settings. Use --scope global.');
      continue;
    }
    const mcp = await inspectMcp(agent, projectRoot, scope);
    const bundledGlobal = (agent === 'claude' || agent === 'gemini-cli') &&
      mcp.checks.some(check => check.scope === 'global' && check.managedByPlugin);
    const guidance = isDirectSetup(mcp) || (agent === 'copilot' || agent === 'antigravity') && mcp.checks.some(c => c.managedByPlugin)
      ? { status: 'skipped' as const, issues: [], checks: [] }
      : await inspectGuidance(agent, projectRoot, scope, bundledGlobal);
    const plugin = isDirectSetup(mcp)
      ? { status: 'skipped' as const, issues: [], checks: [] }
      : await inspectPlugin(agent, scope);
    entries.push({
      agent,
      capability: capabilityParity(agent, projectRoot, scope, mcp, guidance, plugin),
      mcp,
      guidance,
      plugin,
    });
  }

  const entryStatuses = entries.map((entry) => worstStatus([entry.mcp.status, entry.guidance.status, entry.plugin.status]));
  return {
    runtime: { cli: getCliVersion(), onPath: await installedCliVersion() },
    projectRoot,
    injectionMode: getBehaviorConfig({ projectRoot }).sessionInject,
    scope,
    entries,
    summary: {
      checked: entries.length,
      ok: entryStatuses.filter((status) => status === 'ok').length,
      missing: entryStatuses.filter((status) => status === 'missing').length,
      repairable: entryStatuses.filter((status) => status === 'repairable').length,
    },
    repairCommand: `memorix repair agents${options.agent ? ` --agent ${options.agent}` : ''}${scope === 'all' ? '' : ` --scope ${scope}`}`,
  };
}

// Read package metadata beside the first launcher. Never execute an arbitrary
// binary found on PATH just to diagnose a stale global installation.
export async function installedCliVersion(searchPath = process.env.PATH ?? '') {
  for (const dir of searchPath.split(delimiter).filter(Boolean)) {
    const launcher = resolve(dir, process.platform === 'win32' ? 'memorix.cmd' : 'memorix');
    if (!existsSync(launcher)) continue;
    try {
      const manifest = process.platform === 'win32' ? resolve(dir, 'node_modules/memorix/package.json')
        : resolve(dirname(realpathSync(launcher)), '../../package.json');
      const pkg = JSON.parse(await readFile(manifest, 'utf8'));
      if (pkg.name === 'memorix' && typeof pkg.version === 'string' && /^\d+\.\d+\.\d+[-.\w+]*$/.test(pkg.version)) return pkg.version;
    } catch { /* Non-npm wrapper. */ }
    break;
  }
}

export function formatAgentIntegrationReport(report: AgentIntegrationReport): string {
  const lines = [
    'Memorix Agent Doctor',
    `Project: ${report.projectRoot}`,
    `Scope: ${report.scope}`,
    `Memory injection: ${report.injectionMode}`,
    ...(report.runtime ? [`CLI: ${report.runtime.cli} | PATH: ${report.runtime.onPath ?? 'unverified'}`] : []),
    ...(report.runtime?.onPath && report.runtime.cli !== report.runtime.onPath
      ? ['Version mismatch. Update the global CLI before reinstalling host hooks.'] : []),
    '',
  ];

  for (const entry of report.entries) {
    const status = worstStatus([entry.mcp.status, entry.guidance.status, entry.plugin.status]);
    lines.push(`${entry.agent}: ${status}`);
    if (isDirectSetup(entry.mcp)) lines.push('  MCP only: no hook or plugin required.');
    for (const check of entry.mcp.checks) {
      if (check.managedByPlugin) lines.push(`  Bundled MCP file: ${check.path} (confirm activation in the host)`);
    }
    const expected = entry.capability.expectedArtifacts.length > 0
      ? entry.capability.expectedArtifacts.join(', ')
      : 'none';
    const observed = entry.capability.observedTransports.length > 0
      ? entry.capability.observedTransports.join(', ')
      : 'none';
    lines.push(`  Capability: v${entry.capability.manifestVersion}; transport=${entry.capability.defaultTransport}; observed=${observed}; artifacts=${expected}; parity=${entry.capability.status}`);
    if (entry.capability.issues.length > 0) lines.push(`  Capability parity: ${entry.capability.issues.join(', ')}`);
    if (entry.mcp.issues.length > 0) lines.push(`  MCP: ${entry.mcp.issues.join(', ')}`);
    if (entry.guidance.issues.length > 0) lines.push(`  Guidance: ${entry.guidance.issues.join(', ')}`);
    if (entry.agent === 'workbuddy' && entry.mcp.checks.some(check => check.server)) {
      lines.push('  Desktop: check Connectors in your existing profile. Strict MCP mode can skip saved files.');
    }
    const hookTrustPending = entry.plugin.issues.includes('codex-hook-trust-pending');
    const event = PROMPT_RECALL_EVENTS[entry.agent];
    if (entry.agent === 'codex' && report.scope === 'project') {
      lines.push('  Prompt recall: project MCP alone provides tools. Check the user plugin with memorix doctor agents --agent codex --scope global.');
    } else if (report.injectionMode !== 'auto' && event) {
      lines.push('  Prompt recall: off. Automatic prompt matching requires memory.inject = "auto".');
    } else if (report.injectionMode === 'auto') {
      if (!event) lines.push('  Prompt recall: unsupported for this integration.');
      else if (entry.agent === 'codex' && entry.plugin.issues.some(issue => ['codex-plugin-not-installed','codex-plugin-disabled','codex-plugin-bundle-missing'].includes(issue))) {
        lines.push('  Prompt recall: inactive. Enable the Codex plugin and review /hooks.');
      } else if (hookTrustPending) lines.push('  Prompt recall: pending hook approval.');
      else if (entry.agent === 'codex' && !entry.plugin.checks.some(c => c.hooks?.declared.includes(event))) {
        lines.push(`  Prompt recall: no ${event} declaration found in the inspected plugin.`);
      } else lines.push(`  Prompt recall: verify ${event} in the host. A configuration check cannot confirm delivery.`);
    }
    const pluginIssues = entry.plugin.issues.filter((issue) => issue !== 'codex-hook-trust-pending');
    if (pluginIssues.length > 0) lines.push(`  Plugin: ${pluginIssues.join(', ')}`);
    if (hookTrustPending) {
      lines.push('  Hooks: waiting for Codex approval on first use; MCP remains available.');
    }
  }

  lines.push('');
  if (report.summary.missing > 0 || report.summary.repairable > 0) {
    lines.push(`Repair: ${report.repairCommand}`);
  } else {
    lines.push('No file repair needed.');
  }
  return lines.join('\n');
}

export async function repairAgentIntegrations(options: {
  projectRoot?: string;
  agent?: string;
  scope?: string;
  dry?: boolean;
} = {}): Promise<AgentRepairResult> {
  const projectRoot = options.projectRoot ?? process.cwd();
  const scope = checkedScope(options.scope);
  const before = await inspectAgentIntegrations({ projectRoot, agent: options.agent, scope });
  const changed: string[] = [];
  const skipped: string[] = [];
  const canInstallMissing = Boolean(options.agent && scope !== 'all');

  for (const entry of before.entries) {
    if (isMcpConfigAgent(entry.agent)) {
      for (const check of entry.mcp.checks) {
        if (check.status === 'ok' || check.status === 'skipped') continue;
        if (check.issues.includes('memorix-server-disabled')) {
          skipped.push(`${entry.agent}:mcp:${check.scope}:disabled-by-user`);
          continue;
        }
        if (check.managedByPlugin) {
          skipped.push(`${entry.agent}:mcp:${check.scope}:plugin-managed`);
          continue;
        }
        if (check.status === 'missing' && !canInstallMissing) {
          skipped.push(`${entry.agent}:mcp:${check.scope}:missing`);
          continue;
        }
        if (!options.dry) {
          if (entry.agent === 'claude' && check.scope === 'local') {
            await installClaudeLocalMcpConfig(projectRoot);
          } else {
            await installMcpConfig({
              agent: entry.agent,
              projectRoot,
              global: check.scope === 'global',
              mcp: configuredMcpTransport(),
            });
          }
        }
        changed.push(`${entry.agent}:mcp:${check.scope}`);
      }
    } else {
      skipped.push(`${entry.agent}:mcp`);
    }

    if (GUIDANCE_AGENTS.has(entry.agent)) {
      for (const check of entry.guidance.checks) {
        if (check.status === 'ok' || check.status === 'skipped') continue;
        if (check.status === 'missing' && !canInstallMissing) {
          skipped.push(`${entry.agent}:guidance:${check.scope}:missing`);
          continue;
        }
        if (!options.dry) {
          await installAgentGuidance(entry.agent, projectRoot, check.scope === 'global');
        }
        changed.push(`${entry.agent}:guidance:${check.scope}`);
      }
    } else {
      skipped.push(`${entry.agent}:guidance`);
    }

    if (entry.agent === 'codex' && entry.plugin.status !== 'ok' && entry.plugin.status !== 'skipped') {
      const bundleOrMarketplaceNeedsRepair = entry.plugin.checks.some((check) =>
        (check.kind === 'bundle' || check.kind === 'marketplace') && check.status !== 'ok'
      );
      const runtime = entry.plugin.checks.find((check) => check.kind === 'runtime');
      const hookTrust = entry.plugin.checks.find((check) => check.kind === 'hook-trust');
      const needsInstall = runtime?.runtime?.installed === false;
      const needsManualEnable = runtime?.runtime?.installed === true && runtime.runtime.enabled === false;
      const needsHookTrust = hookTrust?.status === 'repairable';
      const missingPluginFiles = entry.plugin.checks.some((check) =>
        (check.kind === 'bundle' || check.kind === 'marketplace') && check.status === 'missing'
      );

      if (needsManualEnable) {
        skipped.push('codex:plugin:global:enable-in-plugin-browser');
      }
      if (needsHookTrust) {
        skipped.push('codex:plugin:global:review-hooks');
      }

      if (bundleOrMarketplaceNeedsRepair || needsInstall) {
        if ((missingPluginFiles || needsInstall) && !canInstallMissing) {
          skipped.push('codex:plugin:global:missing');
        } else {
          if (!options.dry) {
            const preserveUrl = await pluginHttpUrl(codexPluginMcpPath());
            const result = await installPluginPackage({ agent: 'codex' });
            await applyHostHookSettingsToBundle(result.pluginPath);
            if (preserveUrl || configuredMcpTransport() === 'http') {
              await rewriteBundledMemorixMcpToHttp(result.pluginPath, { agent: 'codex', preserveUrl });
            }
            const install = tryInstallCodexPlugin();
            if (install.ok) {
              await migrateLegacyCodexIntegration({ projectRoot });
            } else {
              skipped.push('codex:plugin:global:install-pending');
            }
          }
          changed.push('codex:plugin:global');
        }
      }
    }
  }

  return {
    projectRoot,
    scope,
    changed,
    skipped,
    before,
    after: options.dry ? undefined : await inspectAgentIntegrations({ projectRoot, agent: options.agent, scope }),
  };
}

export function formatAgentRepairResult(result: AgentRepairResult): string {
  const lines = [
    'Memorix Agent Repair',
    `Project: ${result.projectRoot}`,
    `Scope: ${result.scope}`,
    '',
  ];

  if (result.changed.length === 0) {
    lines.push('No repairable agent integration issues found.');
  } else {
    lines.push('Changed:');
    for (const item of result.changed) lines.push(`- ${item}`);
  }

  if (result.skipped.length > 0) {
    lines.push('');
    lines.push('Skipped:');
    for (const item of result.skipped) lines.push(`- ${item}`);
  }

  return lines.join('\n');
}
