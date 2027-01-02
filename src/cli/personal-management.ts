import { createInterface } from 'node:readline/promises';
import { z } from 'zod/v4';
import { emitResult } from './commands/operator-shared.js';
import { parseManagement } from './personal-management-args.js';

type Send = (name: string, input: unknown, mutation: boolean) => Promise<unknown>;
const item = z.strictObject({
  id: z.uuid(), title: z.string(), updatedAt: z.string(), portability: z.enum(['portable', 'project-bound']),
  state: z.enum(['candidate', 'qualified', 'approved', 'archived']),
});
const page = z.strictObject({
  ok: z.literal(true), origin: z.string(), next: z.uuid().optional(),
  items: z.array(item.extend({ reviewDate: z.string() })).max(100),
});
const receipt = z.strictObject({
  ok: z.literal(true), origin: z.string(), mode: z.enum(['archive','revoke','erase']),
  ids: z.array(z.uuid()).min(1).max(1000), digest: z.string().regex(/^[a-f0-9]{64}$/),
  items: z.array(item).max(1000), changed: z.int().nonnegative(), replayed: z.boolean(),
});
type Receipt = z.infer<typeof receipt>;
const invalid = () => new Error('Invalid or mismatched personal management response.');
const lines = (items: z.infer<typeof item>[]) =>
  items.map(i => i.id + ' [' + i.state + ', ' + i.portability + '] ' + JSON.stringify(i.title)).join('\n');

async function confirm(preview: Receipt) {
  if (process.stdin.isTTY) {
    if (!process.stderr.isTTY) throw new Error('Use a visible terminal to review this selection.');
    const terminal = createInterface({ input: process.stdin, output: process.stderr });
    try {
      const warning = preview.mode === 'erase' ? 'Remove archived rows permanently from this store' : 'Retire selected personal rules';
      const answer = await terminal.question(lines(preview.items) + '\n' + warning + ' (' + preview.ids.length +
        '). Type ' + preview.mode + ' to confirm: ');
      if (answer !== preview.mode) throw new Error('Cancelled. No batch was submitted.');
    } finally { terminal.close(); }
    return;
  }
  // Noninteractive callers carry the complete reviewed JSON in memory.
  // Never accept a bare yes, an operation ID or a caller-supplied digest flag.
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (raw.length > 4_000_000) throw new Error('Reviewed JSON exceeds the input limit.');
  }
  let approved;
  try { approved = receipt.safeParse(JSON.parse(raw)); } catch { /* missing or malformed */ }
  if (!approved?.success || JSON.stringify(approved.data) !== JSON.stringify(preview)) {
    throw new Error('Supply the complete, unchanged reviewed JSON on stdin. No batch was submitted.');
  }
}

/** The same command can rediscover its verified outcome after a lost reply.
 * An uncertain commit is followed by a read only, never an automatic second write. */
export async function managePersonal(args: string[], json: boolean, send: Send, origin: string) {
  let query;
  try { query = parseManagement(args); } catch { throw new Error('Invalid personal management arguments.'); }
  if (query.action === 'list') {
    const { action: _, ...options } = query;
    if (options.before) options.before = new Date(options.before).toISOString();
    const result = page.safeParse(await send('memorix_personal_review', options, false));
    if (!result.success) throw invalid();
    const data = result.data;
    if (data.origin !== origin || data.items.length > (options.limit ?? 50) ||
        (data.next && data.next !== data.items.at(-1)?.id) ||
        data.items.some((v, i) => (v.state === 'archived') !== Boolean(options.archived) ||
          v.id <= (i ? data.items[i - 1].id : options.afterId ?? ''))) throw invalid();
    return emitResult(data, lines(data.items) + (data.next ? '\nNext: --after ' + data.next : ''), json);
  }
  const { ids, except, mode, apply } = query;
  const selection = { ids, mode, ...(except.length ? { except } : {}) };
  const expected = ids.filter(id => !except.includes(id)).sort();
  const matches = (values: string[]) => values.length === expected.length && values.every((v,i) => v === expected[i]);
  async function request(digest?: string) {
    const action = digest ? 'apply' : 'preview';
    const r = receipt.safeParse(await send('memorix_personal_batch', { ...selection, action, digest }, !!digest));
    if (!r.success) throw invalid();
    const data = r.data;
    if (data.origin !== origin || data.mode !== mode || !matches(data.ids) ||
        (digest && data.digest !== digest) || (data.replayed && data.changed !== 0)) throw invalid();
    if (!digest && !data.replayed) {
      if (data.changed || !matches(data.items.map(i => i.id)) ||
          data.items.some(i => (i.state === 'archived') !== (mode === 'erase'))) throw invalid();
    } else if (data.items.length || (!data.replayed && data.changed !== expected.length)) throw invalid();
    return data;
  }

  let result = await request();
  if (!result.replayed && !apply) {
    return emitResult(result, lines(result.items) + '\nPreview only. Run with --apply to review and confirm.', json);
  }
  if (!result.replayed) {
    await confirm(result);
    const reviewed = result.digest;
    try { result = await request(reviewed); } catch {
      const status = await request().catch(() => null);
      if (!status?.replayed || status.digest !== reviewed) {
        throw new Error('No verified commit. Repeat the same preview to check the outcome before applying again.');
      }
      result = status;
    }
  }
  const label = result.replayed ? 'Verified previous commit' : 'Committed';
  return emitResult(result, label + ' (' + mode + '): ' + result.ids.length + ' records.', json);
}
