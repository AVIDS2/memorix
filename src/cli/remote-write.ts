import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import { sanitizeCredentials } from '../memory/secret-filter.js';
import { suggestTopicKey } from '../memory/observations.js';
import { validateTopicKey } from '../memory/topic-detail.js';
import { resolveGitRemoteIdentity } from '../project/remote-identity.js';
import { projectMutation, writeBinding, writeReceipt, type ProjectMutation } from '../remote/write-contract.js';
import { asStringArg, coerceObservationType, emitResult, parseCsvList } from './commands/operator-shared.js';
import { confirmOperation, reserveOperation } from './remote-write-journal.js';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const reply = z.strictObject({ binding: writeBinding, replayed: z.boolean(), receipt: writeReceipt });

function checkoutOrigin() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(GIT_|MEMORIX_REMOTE_)/i.test(key)) delete env[key];
  try {
    const raw = execFileSync('git', ['config', '--local', '--get-all', 'remote.origin.url'], {
      env, encoding: 'utf8', timeout: 5000, maxBuffer: 4096, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const remote = resolveGitRemoteIdentity(raw.replace(/\r?\n$/, ''));
    if (remote) return remote.origin;
  } catch { /* Avoid printing a path or credential-bearing remote. */ }
  throw new Error('Remote writes require one supported Git origin in the selected checkout.');
}

function mutation(action: string, args: Record<string, unknown>, positional: string[]) {
  const allowed = new Set(['_', 'json', 'expected-revision', 'visibility', 'scope',
    ...(action === 'store' ? ['topicKey', 'text', 'title', 'entity', 'type', 'facts', 'concepts', 'files']
      : ['id', 'ids', 'status'])]);
  if (Object.keys(args).some(k => !allowed.has(k) && args[k] != null && args[k] !== false) ||
      (args.visibility != null && args.visibility !== 'project') || (args.scope != null && args.scope !== 'project')) {
    throw new Error('Unsupported remote option. Only project-visible writes are supported.');
  }
  const raw = args['expected-revision'];
  if (raw != null && (typeof raw !== 'string' || !/^\d+$/.test(raw))) throw new Error('Invalid expected revision.');
  // Validate and normalize before deriving the pending request key. This temporary ID is never sent.
  const base = { operationId: randomUUID(), ...(raw != null ? { expectedRevision: Number(raw) } : {}) };
  let input;
  if (action === 'store') {
    if (args.text != null && positional.length) throw new Error('Supply the observation text only once.');
    const narrative = sanitizeCredentials(asStringArg(args.text) || positional.join(' ').trim());
    const title = sanitizeCredentials(asStringArg(args.title) || narrative.slice(0, 80));
    const type = coerceObservationType(args.type);
    const topicKey = validateTopicKey(args.topicKey == null ? suggestTopicKey(type, title) : asStringArg(args.topicKey) ?? '');
    const list = (value: unknown) => parseCsvList(value as string | string[] | undefined).map(v => sanitizeCredentials(v));
    input = { ...base, action, topicKey, title, narrative, type,
      entityName: sanitizeCredentials(asStringArg(args.entity) || 'general'),
      facts: list(args.facts), concepts: list(args.concepts), filesModified: list(args.files) };
  } else {
    const status = args.status;
    if (status != null && (status !== 'archived' && status !== 'resolved' || action === 'archive' && status !== 'archived')) {
      throw new Error('Unsupported remote transition.');
    }
    const choices = [args.id, args.ids, positional.length ? positional.join(',') : undefined].filter(v => v != null);
    if (choices.length !== 1 || typeof choices[0] !== 'string') throw new Error('Supply one ID or one list of IDs.');
    const ids = choices[0].split(',').map(id => /^[1-9]\d*$/.test(id.trim()) ? Number(id) : NaN);
    input = { ...base, action: status === 'archived' ? 'archive' : action, ids };
  }
  const parsed = projectMutation.safeParse(input);
  if (!parsed.success) throw new Error('Invalid remote write. Check topic, content, IDs and field lengths.');
  return parsed.data;
}

function verifyResult(value: unknown, request: ProjectMutation, scope: string) {
  const parsed = reply.safeParse(value);
  if (!parsed.success || hash(parsed.data.binding) !== scope) throw new Error('Unconfirmed binding.');
  const { receipt } = parsed.data;
  const status = request.action === 'store' ? 'active' : request.action === 'resolve' ? 'resolved' : 'archived';
  if (receipt.operationId !== request.operationId || receipt.action !== request.action ||
      receipt.changes.some(change => change.status !== status) ||
      (request.action === 'store' ? receipt.changes.length !== 1 :
        receipt.changes.length !== request.ids.length || receipt.changes.some((change, i) => change.id !== request.ids[i]))) {
    throw new Error('Unconfirmed operation.');
  }
  return parsed.data;
}

export async function remoteWrite(action: string, args: Record<string, unknown>, positional: string[]) {
  const url = process.env.MEMORIX_REMOTE_WRITE_URL;
  const token = process.env.MEMORIX_REMOTE_DEVICE_TOKEN;
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(url ?? '');
  if (!url || !match || Number(match[1]) > 65535 || !token || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error('Set MEMORIX_REMOTE_WRITE_URL to the dedicated loopback endpoint and supply MEMORIX_REMOTE_DEVICE_TOKEN.');
  }
  const origin = checkoutOrigin();
  const request = mutation(action, args, positional);
  const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + token, 'mcp-project-origin': origin };
  const post = (route: string, body: string) => fetch(url + route, {
    method: 'POST', body, headers, redirect: 'error', signal: AbortSignal.timeout(10_000),
  });
  const health = await fetch(url + '/health', { redirect: 'error', signal: AbortSignal.timeout(5000) }).catch(() => null);
  if (!health?.ok || !z.object({ mode: z.literal('remote-write') }).safeParse(await health.json().catch(() => null)).success) {
    throw new Error('Remote writer unavailable or wrong mode. Nothing sent.');
  }
  const bound = await post('/v1/bind', '{}').catch(() => null);
  if (!bound?.ok) throw new Error('Remote writer unavailable or access denied. Nothing sent.');
  const result = z.object({ binding: writeBinding }).safeParse(await bound.json().catch(() => null));
  if (!result.success || result.data.binding.origin !== origin) throw new Error('Remote writer binding mismatch.');
  const { binding } = result.data;
  const scope = hash(binding);
  const digest = hash({ ...request, operationId: undefined });
  request.operationId = reserveOperation(scope, digest);
  const body = JSON.stringify({ binding, operation: request });

  // An uncertain response never causes a new operation ID or dispatch to the local store.
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await post('/v1/operations', body).catch(() => null);
    if (!response || response.status >= 500) continue;
    if (response.status === 409 && z.strictObject({ error: z.literal('Write conflict') })
      .safeParse(await response.json().catch(() => null)).success) {
      // The writer checked for a committed receipt before evaluating the precondition.
      confirmOperation(scope, digest, request.operationId);
      throw new Error('Remote write conflict. Check the topic, IDs and expected revision.');
    }
    if (response.status !== 200) {
      throw new Error('Remote write rejected (HTTP ' + response.status + '). Pending ID retained.');
    }
    const value = await response.json().catch(() => null);
    const ack = verifyResult(value, request, scope);
    confirmOperation(scope, digest, request.operationId);
    const changes = ack.receipt.changes.map(change => '#' + change.id + ' r' + change.revisionCount + ' ' + change.status);
    emitResult({ project: { id: binding.projectId, origin }, receipt: ack.receipt, replayed: ack.replayed },
      '[remote' + (ack.replayed ? ' replay' : '') + '] ' + changes.join(', '), !!args.json);
    return;
  }
  throw new Error('Remote write unconfirmed. Repeat the same command to resume with its saved ID.');
}
