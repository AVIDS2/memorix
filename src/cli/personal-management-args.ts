import { parseArgs } from 'node:util';
import { z } from 'zod/v4';

const uuid = z.uuid();
const iso = z.iso.datetime({ offset: true });

function parseIds(value: string | undefined, name: string): string[] {
  if (value === undefined) throw new Error(`--${name} is required`);
  const ids = value.split(',').map(id => id.trim().toLowerCase());
  if (ids.length > 1000 || ids.some(id => !uuid.safeParse(id).success) || new Set(ids).size !== ids.length) {
    throw new Error(`Invalid or duplicate --${name} IDs`);
  }
  return ids;
}

/** Parse only explicit management actions and memory IDs. */
export function parseManagement(args: string[]) {
  const { values, positionals, tokens } = parseArgs({
    args, strict: true, allowPositionals: true, tokens: true,
    options: {
      before: { type: 'string' }, after: { type: 'string' }, limit: { type: 'string' },
      archived: { type: 'boolean' }, ids: { type: 'string' }, except: { type: 'string' },
      apply: { type: 'boolean' }, json: { type: 'boolean' },
    },
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name)) throw new Error(`Duplicate option: ${token.name}`);
    seen.add(token.name);
  }
  if (positionals.length !== 1) throw new Error('Expected exactly one management action');
  const action = positionals[0];
  const allowed = action === 'list' ? ['before', 'after', 'limit', 'archived', 'json']
    : ['revoke', 'erase', 'archive'].includes(action) ? ['ids', 'except', 'apply', 'json'] : [];
  if (!allowed.length || [...seen].some(name => !allowed.includes(name))) throw new Error('Unsupported management action or option');
  if (action === 'list') {
    if (values.before !== undefined && !iso.safeParse(values.before).success) throw new Error('Invalid --before');
    if (values.after !== undefined && !uuid.safeParse(values.after).success) throw new Error('Invalid --after');
    const limit = values.limit === undefined ? undefined : Number(values.limit);
    if (values.limit !== undefined && (!/^\d+$/.test(values.limit) || !Number.isSafeInteger(limit) || limit! < 1 || limit! > 100)) {
      throw new Error('Invalid --limit');
    }
    return { action: 'list' as const, ...(values.before === undefined ? {} : { before: values.before }),
      ...(values.after === undefined ? {} : { afterId: values.after.toLowerCase() }),
      ...(limit === undefined ? {} : { limit }), ...(values.archived ? { archived: true } : {}) };
  }
  if (action !== 'revoke' && action !== 'erase' && action !== 'archive') throw new Error('Unsupported management action');
  if (action === 'erase' && values.except !== undefined) throw new Error('--except is not supported for erase');
  const ids = parseIds(values.ids, 'ids');
  const except = values.except === undefined ? [] : parseIds(values.except, 'except');
  if (except.some(id => !ids.includes(id)) || except.length === ids.length) throw new Error('Invalid --except targets');
  return { action: 'batch' as const, mode: action, ids, except, apply: values.apply === true };
}
