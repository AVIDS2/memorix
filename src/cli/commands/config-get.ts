import { defineCommand } from 'citty';
import * as p from '@clack/prompts';
import { getResolvedConfigForCwd } from '../../config/resolved-config.js';

export default defineCommand({
  meta: {
    name: 'get',
    description: 'Read a resolved Memorix config value',
  },
  args: {
    key: {
      type: 'positional',
      description: 'Dotted config key, for example agent.model',
      required: true,
    },
  },
  run: async ({ args }) => {
    const key = String(args.key ?? '');
    const resolved = getResolvedConfigForCwd(process.cwd()) as unknown as Record<string, unknown>;
    const value = readDotted(resolved, key);
    if (value === undefined) {
      p.log.warn(`${key}: not set`);
      return;
    }
    p.log.info(`${key}: ${formatValue(value, key)}`);
  },
});

function readDotted(source: Record<string, unknown>, key: string): unknown {
  let cursor: unknown = source;
  for (const part of key.split('.')) {
    if (!cursor || typeof cursor !== 'object') return undefined;
    const record = cursor as Record<string, unknown>;
    const normalizedPart = Object.hasOwn(record, part) ? part : snakeToCamel(part);
    if (!Object.hasOwn(record, normalizedPart)) return undefined;
    cursor = record[normalizedPart];
  }
  return cursor;
}

function snakeToCamel(value: string): string {
  return value.replace(/_([a-z])/g, (_, char: string) => char.toUpperCase());
}

function formatValue(value: unknown, key: string): string {
  if (typeof value === 'string') return String(redactSensitiveValues(value, key));
  if (typeof value === 'number' || typeof value === 'boolean') {
    return shouldRedactKey(key) ? '<redacted>' : String(value);
  }
  return JSON.stringify(redactSensitiveValues(value, key));
}

function redactSensitiveValues(value: unknown, keyPath: string): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveValues(item, keyPath));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const childKey = keyPath ? `${keyPath}.${k}` : k;
      out[k] = redactSensitiveValues(v, childKey);
    }
    return out;
  }
  if (typeof value === 'string' && /(?:baseUrl|base_url)$/i.test(keyPath)) {
    try {
      const url = new URL(value);
      if (url.username || url.password || url.search || url.hash) return url.origin + '/<redacted>';
    } catch { return '<invalid URL>'; }
  }
  if (value !== undefined && shouldRedactKey(keyPath)) {
    return '<redacted>';
  }
  return value;
}

function shouldRedactKey(key: string): boolean {
  return /(^|\.)(apiKey|api_key|key|token|secret|password|passwd|pwd)$/i.test(key);
}
