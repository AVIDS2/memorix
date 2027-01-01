import { execFileSync } from 'node:child_process';
import { z } from 'zod/v4';
import { containsCredential } from '../memory/secret-filter.js';
import { resolveGitRemoteIdentity } from '../project/remote-identity.js';
import { MCP_MODERN_PROTOCOL_VERSION as version } from '../server/mcp-discovery.js';
import { coerceRetrievalQuality, emitResult, parseCsvList, parsePositiveInt } from './commands/operator-shared.js';
import { searchRemote, type RemoteObservation } from './remote-read-quality.js';

const row = z.object({
  id: z.number().int().positive().safe(),
  title: z.string(),
  narrative: z.string(),
  revision: z.number().int().positive().safe(),
});
const receipt = z.object({
  binding: z.object({
    projectId: z.string().max(1024).regex(/^[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+$/i)
      .refine(id => !/^(local|untracked|device|workspace)\//.test(id) &&
        id.split('/').every(part => part !== '.' && part !== '..')),
    origin: z.string(),
    mode: z.literal('read-only'),
    capabilities: z.object({
      search: z.literal('literal'), ranked: z.boolean().optional(),
      detail: z.literal(true), global: z.literal(false), write: z.literal(false),
    }),
  }),
  data: z.array(row).max(50),
  retrieval: z.object({
    quality: z.enum(['fast', 'balanced', 'thorough']),
    backend: z.enum(['keyword', 'hybrid', 'vector']),
    vectorUsed: z.boolean(),
    intent: z.string(),
  }).optional(),
});

const reply = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.number(),
  error: z.never().optional(),
  result: z.object({ isError: z.literal(false).optional(), structuredContent: receipt }),
});

function currentOrigin(): string {
  // Use only this checkout's explicit origin, never a path-derived project ID.
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(GIT_|MEMORIX_REMOTE_)/i.test(key)) delete env[key];
  let origin;
  try {
    const url = execFileSync('git', ['config', '--local', '--get-all', 'remote.origin.url'], {
      env, encoding: 'utf8', timeout: 5000, maxBuffer: 4096, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    origin = resolveGitRemoteIdentity(url.replace(/\r?\n$/, ''))?.origin;
  } catch { /* Do not include a Git URL or local path in diagnostics. */ }
  if (!origin) throw new Error('Remote reads require one supported Git origin in the selected checkout.');
  return origin;
}

async function connect() {
  const url = process.env.MEMORIX_REMOTE_URL;
  const token = process.env.MEMORIX_REMOTE_DEVICE_TOKEN;
  const match = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})$/.exec(url ?? '');
  if (!url || !match || Number(match[1]) > 65535 || !token || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error('Set MEMORIX_REMOTE_URL to a loopback HTTP origin with port and supply MEMORIX_REMOTE_DEVICE_TOKEN.');
  }
  const origin = currentOrigin();
  let sequence = 0;
  let projectId: string | undefined;
  let ranked = false;

  async function request(name?: string, args?: object) {
    const id = ++sequence;
    const method = 'tools/call';
    const payload = { jsonrpc: '2.0', id, method, params: { name, arguments: args, _meta: {
      'io.modelcontextprotocol/protocolVersion': version,
      'io.modelcontextprotocol/clientInfo': { name: 'memorix-cli', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': {},
    } } };
    const response = await fetch(url + (name ? '/mcp' : '/health'), {
      signal: AbortSignal.timeout(15_000), redirect: 'error',
      ...(name ? {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
          'mcp-project-origin': origin, 'mcp-protocol-version': version, 'mcp-method': method, 'mcp-name': name,
        },
        body: JSON.stringify(payload),
      } : {}),
    }).catch(() => { throw new Error('Remote service unavailable. Check the endpoint or tunnel.'); });
    if (response.status === 401 || response.status === 403) throw new Error('Remote device or project access denied.');
    if (response.status !== 200) throw new Error('Remote service unavailable (HTTP ' + response.status + ').');
    const body = await response.json().catch(() => null);
    if (!name) {
      if (!z.object({ mode: z.literal('remote-read-only') }).safeParse(body).success) {
        throw new Error('Endpoint did not confirm remote read-only mode.');
      }
      return { data: [], retrieval: undefined };
    }
    const parsed = reply.safeParse(body);
    if (!parsed.success || parsed.data.id !== id) throw new Error('Invalid or failed remote read response.');
    const { binding, data, retrieval } = parsed.data.result.structuredContent;
    if (binding.origin !== origin || (projectId && (binding.projectId !== projectId ||
        ranked !== !!binding.capabilities.ranked))) {
      throw new Error('Remote project binding changed.');
    }
    projectId = binding.projectId;
    ranked = !!binding.capabilities.ranked;
    return { data, retrieval };
  }

  await request(); // No credential before positive mode discovery.
  const initial = await request('memorix_session_start', {});
  if (!projectId || initial.data.length) throw new Error('Missing remote binding.');
  return { project: { id: projectId, origin, mode: 'read-only' }, ranked, request };
}

export async function runRemoteRead(
  action: string, args: Record<string, unknown>, input: string, json: boolean,
): Promise<void> {
  if (action !== 'search' && action !== 'detail') {
    throw new Error('Remote memory is read-only. Only search and detail by ID are supported.');
  }
  const allowed = action === 'search' ? ['query', 'limit', 'quality', 'status', 'retrieval'] : ['id', 'ids'];
  if (Object.keys(args).some(key => !['_', 'json', 'scope', 'visibility', ...allowed].includes(key) &&
      args[key] != null && args[key] !== false) ||
      (args.scope != null && args.scope !== 'project') || (args.visibility != null && args.visibility !== 'project') ||
      (args.status != null && args.status !== 'active')) {
    throw new Error('Unsupported remote option. Only active project observations are available.');
  }
  if (action === 'search') {
    if (containsCredential(input)) throw new Error('Remove credentials before searching remotely.');
    const query = input.trim();
    const limit = parsePositiveInt(args.limit as string | undefined, 10);
    const quality = coerceRetrievalQuality(args.quality);
    if (!query || query.length > 512 || query.includes('\0') || limit > 50) {
      throw new Error('Remote search requires 1–512 characters and a limit of 1–50.');
    }
    const mode = args.retrieval ?? (quality === 'fast' ? 'keyword' : 'hybrid');
    if (mode !== 'keyword' && mode !== 'vector' && mode !== 'hybrid') {
      throw new Error('--retrieval must be keyword, vector or hybrid.');
    }
    const { project, ranked, request } = await connect();
    let entries, retrieval;
    if (ranked) {
      const page = await request('memorix_search', { query, quality, mode, limit, scope: 'project' });
      const info = page.retrieval;
      if (!info || info.quality !== quality || page.data.length > limit ||
          (mode !== info.backend && !(mode === 'hybrid' && info.backend === 'keyword')) ||
          (info.backend === 'keyword' && info.vectorUsed) ||
          (info.backend !== 'keyword' && page.data.length && !info.vectorUsed)) {
        throw new Error('Invalid remote retrieval receipt.');
      }
      entries = page.data;
      retrieval = info;
    } else {
      if (args.retrieval != null) throw new Error('The selected server supports literal search only.');
      ({ entries, retrieval } = await searchRemote(query, quality, limit,
        async (text, size) => (await request('memorix_search', { query: text, limit: size, scope: 'project' })).data));
    }
    const index = entries.map(({ id, title, revision }) => ({ id, title, revision, projectId: project.id }));
    const summary = index.map(item => '#' + item.id + ' ' + item.title).join('\n') || 'No results.';
    emitResult({ project, entries: index, retrieval }, '[remote ' + retrieval.backend + ' / ' + quality + '] ' + project.id + '\n' + summary, json);
    return;
  }

  const refs = parseCsvList(input);
  if (!refs.length || (args.id && args.ids)) throw new Error('Provide one --id or a list of --ids.');
  const { project, request } = await connect();
  const ids = [...new Set(refs.map(ref => {
    const match = /^(?:obs:)?([1-9]\d*)(?:@(.+))?$/.exec(ref);
    if (!match || !Number.isSafeInteger(Number(match[1])) || (match[2] && match[2] !== project.id)) {
      throw new Error('Expected a positive observation ID in the bound remote project.');
    }
    return Number(match[1]);
  }))];
  const documents: RemoteObservation[] = [];
  for (let offset = 0; offset < ids.length; offset += 20) {
    const batch = ids.slice(offset, offset + 20);
    const { data: page } = await request('memorix_detail', { ids: batch });
    if (page.some(item => !batch.includes(item.id))) throw new Error('Unexpected remote detail response.');
    documents.push(...page);
  }
  if (ids.length === 1 && !documents.length) throw new Error('No readable remote memory found.');
  const text = documents.map(item => '#' + item.id + ' ' + item.title + '\n' + item.narrative).join('\n\n');
  emitResult({ project, documents }, '[remote] ' + project.id + '\n' + (text || 'No results.'), json);
}
