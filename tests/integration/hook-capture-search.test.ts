import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/embedding/provider.js', () => ({
  getEmbeddingProvider: async () => null,
  getEmbeddingRuntimeHealth: () => ({ status: 'disabled' }),
  isVectorSearchAvailable: async () => false,
  isEmbeddingExplicitlyDisabled: () => true,
  resetProvider: () => {},
}));

import { execSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import memoryCommand from '../../src/cli/commands/memory.js';
import type { CaptureEntry } from '../../src/compact/captures.js';
import { compactSearch } from '../../src/compact/engine.js';
import { resetResolvedConfigCache } from '../../src/config/resolved-config.js';
import { resetTomlConfigCache } from '../../src/config/toml-loader.js';
import { startDashboard } from '../../src/dashboard/server.js';
import { executeHookRequest, resetCooldowns } from '../../src/hooks/handler.js';
import { promptEvidence, recallQuery } from '../../src/hooks/prompt-recall.js';
import { resetObservationRuntime } from '../../src/memory/observations.js';
import { resetAliasCache } from '../../src/project/aliases.js';
import { clearSurfacedRegistry } from '../../src/search/surfaced-registry.js';
import { createMemorixServer } from '../../src/server.js';
import { resetMiniSkillStore } from '../../src/store/mini-skill-store.js';
import { getObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { resetDb } from '../../src/store/orama-store.js';
import { resetSessionStore } from '../../src/store/session-store.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { resetTeamStore } from '../../src/team/team-store.js';
import type { Observation } from '../../src/types.js';

const HEADING = 'Automatic captures (unreviewed, not project knowledge)';
const REFUSED = 'Automatic captures can only be read over a local stdio connection or the CLI.';
const PROMPT = 'We decided to fix verifySession in src/auth.ts because the quokka cache goes stale after login.';
const ENV_KEYS = [
  'MEMORIX_DATA_DIR', 'MEMORIX_EMBEDDING', 'MEMORIX_LLM_API_KEY', 'MEMORIX_LLM_PROVIDER',
  'MEMORIX_LLM_MODEL', 'MEMORIX_LLM_BASE_URL', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY',
];

type Transport = 'stdio' | 'legacy-http' | 'stateless-http' | undefined;

interface ToolResult {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
  structuredContent: { results: Array<{ title: string }>; captures: CaptureEntry[] };
}

interface CliSearchResult {
  entries: Array<{ id: number }>;
  captures: CaptureEntry[];
}

/** The SDK keeps registered handlers private; calling them directly avoids a transport. */
interface ToolRegistry {
  _registeredTools: Record<string, { handler(args: Record<string, unknown>): Promise<ToolResult> }>;
}

type CommandContext = Parameters<NonNullable<typeof memoryCommand.run>>[0];

const textOf = (result: ToolResult): string => result.content.map((item) => item.text).join('\n');

async function cli(args: Record<string, unknown>) {
  const out: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...parts) => { out.push(parts.map(String).join(' ')); });
  const errorSpy = vi.spyOn(console, 'error').mockImplementation((...parts) => { out.push(parts.map(String).join(' ')); });
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    await memoryCommand.run?.({ args, rawArgs: [], cmd: memoryCommand } as unknown as CommandContext);
    return { output: out.join('\n'), exitCode: process.exitCode ?? 0 };
  } finally {
    process.exitCode = previousExitCode;
    logSpy.mockRestore();
    errorSpy.mockRestore();
  }
}

describe('explicit search of automatic hook captures', () => {
  const originalCwd = process.cwd();
  const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  let root = '';
  let project = '';
  let dataDir = '';

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'memorix-capture-search-'));
    project = path.join(root, 'project');
    dataDir = path.join(root, 'data');
    mkdirSync(project, { recursive: true });
    writeFileSync(path.join(project, 'README.md'), '# test\n', 'utf8');
    execSync('git init', { cwd: project, stdio: 'ignore' });
    process.chdir(project);
    for (const key of ENV_KEYS) delete process.env[key];
    process.env.MEMORIX_DATA_DIR = dataDir;
    process.env.MEMORIX_EMBEDDING = 'off';
    await resetGlobals();
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
    await resetGlobals();
    rmSync(root, { recursive: true, force: true });
  });

  async function resetGlobals() {
    resetCooldowns();
    clearSurfacedRegistry();
    resetTomlConfigCache();
    resetResolvedConfigCache();
    resetAliasCache();
    resetObservationRuntime();
    resetObservationStore();
    resetMiniSkillStore();
    resetSessionStore();
    resetTeamStore();
    await resetDb();
    closeAllDatabases();
  }

  /** Store a prompt the way an installed agent hook does and return the stored row. */
  async function capture(prompt = PROMPT): Promise<Observation> {
    await executeHookRequest({
      rawInput: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'session-1', cwd: project, prompt }),
      cwd: project,
      runtimeMode: 'cli',
    });
    const row = (await getObservationStore().loadAll()).find((item) => item.narrative.includes(prompt));
    expect(row).toMatchObject({ visibility: 'personal', sourceDetail: 'hook', admissionState: 'candidate' });
    return row!;
  }

  async function note(title: string, text: string, type = 'discovery'): Promise<Observation> {
    const result = await cli({ _: ['store'], title, text, type, json: true });
    expect(result.exitCode, result.output).toBe(0);
    return JSON.parse(result.output).observation;
  }

  async function variants(seed: Observation, changes: Array<Partial<Observation>>): Promise<Observation[]> {
    const store = getObservationStore();
    const first = Math.max(...(await store.loadAll()).map((row) => row.id)) + 1;
    const rows = changes.map((change, index) => ({ ...seed, id: first + index, ...change }));
    for (const row of rows) await store.insert(row);
    return rows;
  }

  async function connect(options: { bindingTransport?: Transport } = { bindingTransport: 'stdio' }) {
    const { server } = await createMemorixServer(project, undefined, undefined, options);
    const { _registeredTools: tools } = server as unknown as ToolRegistry;
    return (name: string, args: Record<string, unknown>) => tools[name].handler(args);
  }

  const refOf = (row: Observation) => `obs:${row.id}@${row.projectId}`;
  const cliSearch = async (query: string, extra: Record<string, unknown> = {}): Promise<CliSearchResult> =>
    JSON.parse((await cli({ _: ['search'], query, json: true, ...extra })).output);

  it('keeps a real capture out of every default reader', async () => {
    const row = await capture();
    const known = await note('Quokka cache runbook', 'Flush the quokka cache with the runbook command.');
    const tool = await connect();

    const search = await tool('memorix_search', { query: 'quokka cache' });
    expect(search.structuredContent.results.map((entry) => entry.title)).toEqual([known.title]);
    expect(Object.keys(search.structuredContent).sort()).toEqual(['results', 'retrieval']);
    expect(textOf(search)).not.toContain('verifySession');
    expect(textOf(search)).not.toContain(HEADING);

    expect(textOf(await tool('memorix_detail', { typedRefs: [refOf(row)] }))).toContain('No memories found');
    const timeline = textOf(await tool('memorix_timeline', { anchorId: known.id }));
    expect(timeline).toContain(known.title);
    expect(timeline).not.toContain('verifySession');
    expect(textOf(await tool('memorix_session_start', { agent: 'reader' }))).not.toContain('verifySession');

    const cliResult = await cliSearch('quokka cache');
    expect(cliResult.entries.map((entry) => entry.id)).toEqual([known.id]);
    expect(cliResult).not.toHaveProperty('captures');
    const recent = JSON.parse((await cli({ _: ['recent'], json: true })).output) as { observations: Observation[] };
    expect(recent.observations.map((item) => item.id)).toEqual([known.id]);
    const detail = await cli({ _: ['detail'], id: String(row.id), json: true });
    expect(detail.exitCode).toBe(1);
    expect(detail.output).not.toContain('verifySession');

    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const { port } = probe.address() as AddressInfo;
    probe.close();
    await once(probe, 'close');
    await startDashboard(dataDir, port, path.join(root, 'static'), row.projectId, 'project', false);
    const listed = await (await fetch(`http://127.0.0.1:${port}/api/observations`)).json() as Observation[];
    expect(listed.map((item) => item.id)).toEqual([known.id]);
  }, 60_000);

  it('lists captures in their own section on request and opens them by ref', async () => {
    const row = await capture();
    const known = await note('Quokka cache runbook', 'Flush the quokka cache with the runbook command.');
    const tool = await connect();

    const search = await tool('memorix_search', { query: 'quokka cache', includeCaptures: true });
    expect(search.structuredContent.results.map((entry) => entry.title)).toEqual([known.title]);
    expect(search.structuredContent.captures).toEqual([{
      ref: refOf(row), id: row.id, projectId: row.projectId, title: row.title, type: row.type,
      createdAt: row.createdAt, tokens: row.tokens, admissionState: 'candidate', unreviewed: true,
    }]);
    const [normal, section] = textOf(search).split(HEADING);
    expect(normal).not.toContain('verifySession');
    expect(section).toContain(refOf(row));

    const { ref } = search.structuredContent.captures[0];
    const opened = textOf(await tool('memorix_detail', { typedRefs: [ref], includeCaptures: true }));
    expect(opened.split('\n')[0]).toBe('[UNREVIEWED] Automatic capture. Not reviewed, not project knowledge.');
    expect(opened).toContain(PROMPT);
    expect(textOf(await tool('memorix_detail', { ids: [row.id], includeCaptures: true }))).toContain(PROMPT);
    expect(textOf(await tool('memorix_detail', { typedRefs: [ref] }))).not.toContain('verifySession');

    // A normal memory opened with the option reads exactly as it does without it.
    expect(textOf(await tool('memorix_detail', { ids: [known.id], includeCaptures: true })))
      .toBe(textOf(await tool('memorix_detail', { ids: [known.id] })));

    const cliResult = await cliSearch('quokka cache', { includeCaptures: true });
    expect(cliResult.entries.map((entry) => entry.id)).toEqual([known.id]);
    expect(cliResult.captures.map((entry) => entry.ref)).toEqual([ref]);
    const combined = await cliSearch('quokka cache', { 'include-captures': true, 'include-details': true });
    expect(combined).toMatchObject({
      documents: [{ observationId: known.id }],
      captures: [{ ref, unreviewed: true }],
    });
    const cliText = (await cli({ _: ['search'], query: 'quokka cache', 'include-captures': true })).output;
    expect(cliText).toContain(`${HEADING}: 1`);
    expect(cliText).toContain('memorix memory detail <ref> --include-captures');
    const cliDetail = await cli({ _: ['detail', ref], 'include-captures': true });
    expect(cliDetail.exitCode).toBe(0);
    expect(cliDetail.output).toContain('[UNREVIEWED]');
    expect(cliDetail.output).toContain(PROMPT);
    expect((await cli({ _: ['detail', ref] })).exitCode).toBe(1);
  }, 60_000);

  it('does not reveal other private records or captures of another project', async () => {
    const row = await capture();
    const decoys = await variants(row, [
      { createdByAgentId: 'user-1', sourceDetail: 'explicit' },
      { createdByAgentId: 'agent-1' },
      { visibility: 'team' },
      { sharedWithAgentIds: ['agent-2'] },
      { createdByAgentId: `orchestrator:${'a'.repeat(24)}` },
      { createdByAgentId: `hook:${'a'.repeat(23)}` },
      { createdByAgentId: `hook:${'a'.repeat(25)}` },
      { createdByAgentId: `hook:${'A'.repeat(24)}` },
      { topicKey: 'handoff/quokka' },
      { admissionState: 'qualified' },
      { admissionState: undefined },
      { sourceDetail: undefined },
      { projectId: 'someone/else' },
    ].map((change, index) => ({ title: `DECOY quokka cache ${index}`, narrative: `DECOY quokka cache body ${index}`, ...change }) as Partial<Observation>));
    const tool = await connect();

    for (const query of ['quokka cache', '']) {
      const search = await tool('memorix_search', { query, limit: 100, includeCaptures: true });
      expect(search.structuredContent.captures.map((entry) => entry.id)).toEqual([row.id]);
      expect(JSON.stringify(search)).not.toContain('DECOY');
    }
    const cliResult = await cliSearch('quokka cache', { limit: '100', includeCaptures: true });
    expect(cliResult.captures.map((entry) => entry.id)).toEqual([row.id]);
    expect(JSON.stringify(cliResult)).not.toContain('DECOY');

    for (const decoy of decoys) {
      const label = decoy.title;
      const opened = [
        textOf(await tool('memorix_detail', { typedRefs: [refOf(decoy)], includeCaptures: true })),
        textOf(await tool('memorix_detail', { typedRefs: [`obs:${decoy.id}`], includeCaptures: true })),
        textOf(await tool('memorix_detail', { refs: [{ id: decoy.id, projectId: decoy.projectId }], includeCaptures: true })),
        (await cli({ _: ['detail', refOf(decoy)], includeCaptures: true, json: true })).output,
      ];
      expect(opened.join('\n'), label).not.toContain('DECOY');
    }
  }, 60_000);

  it.each<Transport>(['legacy-http', 'stateless-http', undefined])('refuses captures over transport %s', async (transport) => {
    const row = await capture();
    const tool = await connect({ bindingTransport: transport });
    for (const result of [
      await tool('memorix_search', { query: 'quokka cache', includeCaptures: true }),
      await tool('memorix_detail', { typedRefs: [refOf(row)], includeCaptures: true }),
    ]) {
      expect(result).toEqual({ content: [{ type: 'text', text: REFUSED }], isError: true });
    }
  }, 60_000);

  it('requires project scope', async () => {
    await capture();
    const tool = await connect();
    for (const extra of [{ scope: 'global' }, { scope: 'project', status: 'active', transfer: true }]) {
      expect(await tool('memorix_search', { query: 'quokka cache', includeCaptures: true, ...extra }))
        .toEqual({ content: [{ type: 'text', text: 'includeCaptures requires project scope.' }], isError: true });
    }
  }, 60_000);

  it('leaves normal results unchanged when hundreds of captures match better', async () => {
    const row = await capture();
    for (const [title, text] of [
      ['Session store layout', 'Sessions live in the store. The quokka cache fronts it.'],
      ['Login latency budget', 'Login must stay below 200 ms, including one quokka cache miss.'],
      ['Deploy checklist', 'Warm the quokka cache before switching traffic.'],
    ]) await note(title, text);
    await variants(row, Array.from({ length: 300 }, (_, index) => ({
      title: `quokka cache quokka cache ${index}`, narrative: 'quokka cache quokka cache',
    })));
    const tool = await connect();

    clearSurfacedRegistry();
    const without = await tool('memorix_search', { query: 'quokka cache', limit: 10 });
    clearSurfacedRegistry();
    const withCaptures = await tool('memorix_search', { query: 'quokka cache', limit: 10, includeCaptures: true });
    expect(without.structuredContent.results).toHaveLength(3);
    expect(withCaptures.structuredContent.results).toEqual(without.structuredContent.results);
    expect(textOf(withCaptures).startsWith(textOf(without))).toBe(true);
    expect(withCaptures.structuredContent.captures).toHaveLength(10);

    const plain = await cliSearch('quokka cache');
    const flagged = await cliSearch('quokka cache', { includeCaptures: true });
    expect(plain.entries).toHaveLength(3);
    expect(flagged.entries).toEqual(plain.entries);
    expect(flagged.captures).toHaveLength(10);
  }, 60_000);

  it('masks credentials of captures stored before sanitization', async () => {
    const row = await capture();
    const value = ['hunter2', 'hunter2'].join('');
    const secret = `password=${value}`;
    const token = ['gh', 'p_', 'a1B2'.repeat(10)].join('');
    const [legacy] = await variants(row, [{
      title: `Wombat | ${secret}\nsecond line`,
      narrative: `Wombat login used ${secret} and ${token}`,
      facts: [`Command: login ${secret}`],
      concepts: [secret],
      filesModified: [`config/${token}`],
      entityName: `wombat ${secret}`,
      admissionReason: `saw ${secret}`,
      relatedEntities: [secret],
    }]);
    const tool = await connect();

    const outputs = [
      JSON.stringify(await tool('memorix_search', { query: 'wombat', includeCaptures: true })),
      JSON.stringify(await tool('memorix_detail', { typedRefs: [refOf(legacy)], includeCaptures: true })),
      (await cli({ _: ['search'], query: 'wombat', includeCaptures: true })).output,
      (await cli({ _: ['search'], query: 'wombat', includeCaptures: true, json: true })).output,
      (await cli({ _: ['detail', refOf(legacy)], includeCaptures: true })).output,
      (await cli({ _: ['detail', refOf(legacy)], includeCaptures: true, json: true })).output,
    ];
    for (const output of outputs) {
      expect(output).toContain('[REDACTED]');
      expect(output).not.toContain(value);
      expect(output).not.toContain(token);
    }
    const tableRow = outputs[2].split('\n').find((line) => line.includes(refOf(legacy)))!;
    expect(tableRow.split('|')).toHaveLength(6);
    expect(tableRow).toContain('second line');
  }, 60_000);

  it('changes nothing by reading and stays out of automatic context', async () => {
    const row = await capture();
    const known = await note('Quokka cache timeout', 'We previously set the quokka cache timeout to 45 seconds.');
    const tool = await connect();
    const before = await getObservationStore().getById(row.id);
    const { captures } = (await tool('memorix_search', { query: 'quokka cache', includeCaptures: true })).structuredContent;
    expect(textOf(await tool('memorix_detail', { typedRefs: [captures[0].ref], includeCaptures: true }))).toContain(PROMPT);
    await cliSearch('quokka cache', { includeCaptures: true });
    expect(await getObservationStore().getById(row.id)).toEqual(before);

    expect(textOf(await tool('memorix_session_start', { agent: 'reader' }))).not.toContain('verifySession');
    const recalled = await compactSearch({
      query: 'quokka cache timeout', projectId: row.projectId, automaticRecall: true, recallRoot: project,
      reader: { projectId: row.projectId },
    });
    expect(recalled.entries.map((entry) => entry.id)).toEqual([known.id]);
    const recall = await promptEvidence(dataDir, row.projectId, project,
      recallQuery('What was the quokka cache timeout we previously set?')!);
    expect(recall.text).toContain('45 seconds');
    expect(recall.text).not.toContain('verifySession');
  }, 60_000);

  it('lists captures even when every normal result is already in the latest brief', async () => {
    const row = await capture();
    const known = await note('Keep the quokka cache behind QUOKKA_V2', 'Do not enable the quokka cache until the migration test is green.', 'decision');
    const tool = await connect();
    await tool('memorix_project_context', { task: 'Continue the quokka cache rollout safely.', refresh: 'never' });
    const purpose = 'Need the earlier prompt about the quokka cache.';
    const covered = textOf(await tool('memorix_search', { query: 'quokka cache', purpose }));
    expect(covered).toContain('already represented in the latest project brief');

    const search = await tool('memorix_search', { query: 'quokka cache', purpose, includeCaptures: true });
    expect(search.structuredContent.results.map((entry) => entry.title)).toEqual([known.title]);
    expect(search.structuredContent.captures.map((entry) => entry.id)).toEqual([row.id]);
    expect(textOf(await tool('memorix_search', { query: 'migration', purpose, includeCaptures: true })))
      .toContain('already represented in the latest project brief');
  }, 60_000);

  it('applies dates, type, status, limit, token budget, browsing and CJK queries to captures', async () => {
    const seed = await capture('We decided to test the wallaby build because deployment failed twice yesterday.');
    const known = await note('Wallaby build host', 'The wallaby build runs on the shared host.');
    const [old, middle, recent, resolved, chinese] = await variants(seed, [
      { title: 'numbat old', type: 'gotcha', tokens: 30, createdAt: '2024-01-10T00:00:00.000Z' },
      { title: 'numbat middle', type: 'decision', tokens: 30, createdAt: '2024-02-10T00:00:00.000Z' },
      { title: 'numbat recent', type: 'decision', tokens: 30, createdAt: '2024-03-10T00:00:00.000Z', admissionState: 'ephemeral' },
      { title: 'numbat resolved', type: 'decision', tokens: 30, createdAt: '2024-04-10T00:00:00.000Z', status: 'resolved' },
      { title: '修复登录会话缓存过期', narrative: '登录会话缓存过期后需要刷新', tokens: 30, createdAt: '2023-01-01T00:00:00.000Z' },
    ]);
    const tool = await connect();
    const find = async (args: Record<string, unknown>): Promise<number[]> =>
      (await tool('memorix_search', { includeCaptures: true, ...args })).structuredContent.captures.map((entry) => entry.id);
    const sorted = async (args: Record<string, unknown>) => (await find(args)).sort((a, b) => a - b);

    expect(await sorted({ query: 'numbat' })).toEqual([old.id, middle.id, recent.id]);
    expect(await sorted({ query: 'numbat', since: '2024-02-01' })).toEqual([middle.id, recent.id]);
    expect(await sorted({ query: 'numbat', until: '2024-03-01' })).toEqual([old.id, middle.id]);
    expect(await sorted({ query: 'numbat', since: '2024-02-01', until: '2024-03-01T00:00:00+02:00' })).toEqual([middle.id]);
    expect(await sorted({ query: 'numbat', type: 'gotcha' })).toEqual([old.id]);
    expect(await sorted({ query: 'numbat', source: 'agent' })).toHaveLength(3);
    expect(await sorted({ query: 'numbat', source: 'git' })).toEqual([]);
    expect(await sorted({ query: 'numbat', status: 'resolved' })).toEqual([resolved.id]);
    expect(await sorted({ query: 'numbat', status: 'all' })).toHaveLength(4);
    expect(await find({ query: 'numbat', limit: 2 })).toHaveLength(2);

    expect(await find({ query: 'numbat', maxTokens: 0 })).toHaveLength(3);
    expect(await find({ query: 'numbat', maxTokens: 60 })).toHaveLength(2);
    expect(await find({ query: 'numbat', maxTokens: 59 })).toHaveLength(1);
    expect(await find({ query: 'numbat', maxTokens: 29 })).toEqual([]);

    expect(await find({ query: '' })).toEqual([seed.id, recent.id, middle.id, old.id, chinese.id]);
    expect(await find({ query: '', limit: 2, until: '2024-12-31' })).toEqual([recent.id, middle.id]);
    expect(await find({ query: '登录会话缓存' })).toEqual([chinese.id]);
    expect(textOf(await tool('memorix_search', { query: 'thylacine', includeCaptures: true })))
      .toContain(`${HEADING}: none matched.`);

    expect(await find({ query: 'wallaby' })).toContain(seed.id);
    const spent = await tool('memorix_search', { query: 'wallaby', maxTokens: known.tokens, includeCaptures: true });
    expect(spent.structuredContent.results).toHaveLength(1);
    expect(spent.structuredContent.captures).toEqual([]);
    expect(textOf(spent)).toContain('the token budget is used up');
  }, 60_000);
});
