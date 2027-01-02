import { execFileSync } from 'node:child_process';
import { z } from 'zod/v4';
import { containsCredential } from '../memory/secret-filter.js';
import { resolveGitRemoteIdentity } from '../project/remote-identity.js';
import { MCP_MODERN_PROTOCOL_VERSION as version } from '../server/mcp-discovery.js';
import {
  personalDigest, personalRequest, personalFailure, personalSuccess, isMutation, samePersonalDocument, type PersonalRequest,
} from '../remote/personal-contract.js';
import { personalNeedsReview } from '../remote/personal-review.js';
import { buildPersonalRequest } from './remote-personal-args.js';
import { emitResult } from './commands/operator-shared.js';

type Target = { url: string; origin: string; token: string };
type Page = z.infer<typeof personalSuccess>;
const response = z.object({
  jsonrpc: z.literal('2.0'), id: z.number(), error: z.never().optional(),
  result: z.object({ isError: z.boolean().optional(), structuredContent: z.record(z.string(), z.unknown()) }),
});
const mismatch = () => new Error('Invalid remote personal receipt. Check the service before retrying.');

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
  if (!origin) throw new Error('Personal memory requires one supported Git origin in the selected checkout.');
  return origin;
}

function verify(input: PersonalRequest, page: Page) {
  if (input.action !== page.action) return false;
  if (input.action === 'list' && page.action === 'list') {
    return page.memories.length <= input.limit && page.memories.every(({ memory }) =>
      input.all || !['archived', 'superseded'].includes(memory.state));
  }
  if (input.action === 'show' && page.action === 'show') {
    return input.id === page.memory.id && (!input.activeOnly || ['qualified', 'approved'].includes(page.memory.state));
  }
  if (input.action === 'context' && page.action === 'context') return input.task === page.task;
  if (!isMutation(input)) return input.action === 'capabilities';
  if (!('receipt' in page)) return false;
  const { receipt, memory } = page;
  if (receipt.requestHash !== personalDigest(input) || receipt.action !== input.action ||
      receipt.id !== memory.id || receipt.state !== memory.state) return false;
  if (input.action === 'add' || input.action === 'replace') {
    return (input.action !== 'replace' || receipt.replaces === input.id) &&
      (memory.state === 'candidate' || memory.state === 'qualified') && samePersonalDocument(input, memory);
  }
  if (input.id !== memory.id) return false;
  if (input.action === 'supersede') return memory.state === 'superseded' && input.supersededBy === memory.supersededBy;
  return memory.state === ({ qualify: 'qualified', approve: 'approved', archive: 'archived' } as const)[input.action];
}

function transport({ url, token, origin }: Target) {
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(url)?.[1];
  if (!port || Number(port) > 65535 || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error('Set MEMORIX_REMOTE_PERSONAL_URL to a loopback origin with port and supply MEMORIX_REMOTE_DEVICE_TOKEN.');
  }
  let sequence = 0;
  return async (name: string, input: unknown, mutation: boolean) => {
    const id = ++sequence;
    const method = 'tools/call';
    const res = await fetch(url + '/mcp', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: {
        authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        'mcp-method': method, 'mcp-name': name, 'mcp-project-origin': origin, 'mcp-protocol-version': version,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params: { name, arguments: input, _meta: {
        'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/clientInfo': { name: 'memorix-cli', version: '1' },
      } } }),
    }).catch(() => null);
    if (!res || res.status >= 500) throw new Error(mutation
      ? 'Personal write outcome unknown. Retry the identical command with the same account.'
      : 'Remote personal service unavailable.');
    if (res.status !== 200) throw new Error('Personal request rejected (HTTP ' + res.status + ').');
    const rpc = response.safeParse(await res.json().catch(() => null));
    if (!rpc.success || rpc.data.id !== id) throw mismatch();
    const data = rpc.data.result.structuredContent;
    const failure = personalFailure.safeParse(data);
    if (failure.success) throw new Error('Remote personal request failed: ' + failure.data.code);
    if (rpc.data.result.isError || data.origin !== origin) throw mismatch();
    return data;
  };
}

export async function callPersonal(target: Target, raw: unknown, beforeWrite?: () => Promise<void>): Promise<Page & { origin: string }> {
  const { origin } = target;
  const send = transport(target);
  const parsed = personalRequest.safeParse(raw);
  if (!parsed.success) throw new Error('Invalid remote personal arguments.');
  if ((parsed.data.action === 'add' || parsed.data.action === 'replace') &&
      personalNeedsReview(parsed.data)) {
    throw new Error('Personal memory requires local review and confirmed wording before sending.');
  }
  // Apply the server's existing policy before any private text leaves the client.
  if ((isMutation(parsed.data) || parsed.data.action === 'context') &&
      Object.values(parsed.data).flat().some(value => typeof value === 'string' && containsCredential(value))) {
    throw new Error('Remove credentials before sending personal memory.');
  }
  async function request(input: PersonalRequest) {
    const name = isMutation(input) ? 'memorix_personal_write' :
      input.action === 'context' ? 'memorix_personal_context' : 'memorix_personal_read';
    const { origin: returned, ...rest } = await send(name, input, isMutation(input));
    const parsedPage = personalSuccess.safeParse(rest);
    if (returned !== origin || !parsedPage.success || !verify(input, parsedPage.data)) throw mismatch();
    return { ...parsedPage.data, origin };
  }

  const caps = await request({ action: 'capabilities' });
  const input = parsed.data;
  if (input.action === 'capabilities') return caps;
  if (isMutation(input) && !caps.personal.write) throw new Error('Personal writes are not enabled for this device.');
  if (input.action === 'context' && !caps.personal.context) throw new Error('Personal context is disabled.');
  if (isMutation(input)) await beforeWrite?.();
  const result = await request(input);
  if (result.projectId !== caps.projectId || result.personal.binding !== caps.personal.binding ||
      result.personal.write !== caps.personal.write || result.personal.context !== caps.personal.context) throw mismatch();
  return result;
}

export async function runPersonalCli(args: string[], asJson: boolean) {
  const target = {
    url: process.env.MEMORIX_REMOTE_PERSONAL_URL ?? '', token: process.env.MEMORIX_REMOTE_DEVICE_TOKEN ?? '',
    origin: currentOrigin(),
  };
  if (args[0] === 'manage') {
    const { managePersonal } = await import('./personal-management.js');
    return managePersonal(args.slice(1), asJson, transport(target), target.origin);
  }
  if (args[0] === 'sync-reviewed') {
    // Keep local stores out of the light personal entry bundle.
    const modulePath = new URL('./personal-sync-module.js', import.meta.url);
    const { syncReviewedPersonal } = await import(modulePath.href) as typeof import('./remote-personal-sync.js');
    const page = await syncReviewedPersonal(target, args.slice(1));
    if (page.action !== 'add') throw mismatch();
    return emitResult(page, (page.replayed ? 'Replayed' : 'Synced') + ' reviewed personal memory.', asJson);
  }
  let request;
  try { request = buildPersonalRequest(args); } catch { throw new Error('Invalid remote personal command or option.'); }
  const at = performance.now();
  const page = await callPersonal(target, request);
  if (page.action === 'context') {
    const { renderPersonalBrief } = await import('./remote-personal-brief.js');
    const result = renderPersonalBrief(page, performance.now() - at);
    return emitResult(result, result.brief, asJson);
  }
  const text = page.action === 'capabilities' ? 'Personal memory ' + (page.personal.write ? 'read/write' : 'read only')
    : page.action === 'list' ? page.memories.map(({ memory }) => memory.id + ' [' + memory.state + '] ' + memory.title).join('\n')
    : page.action === 'show' ? [page.memory.title, page.memory.content, page.memory.applicability].filter(Boolean).join('\n')
    : (page.replayed ? 'Replayed ' : 'Committed ') + page.action + ' ' + page.memory.id + ' [' + page.memory.state + ']';
  emitResult(page, text, asJson);
}
