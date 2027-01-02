import type { RetrievalQuality } from '../types.js';

// Shared by the remote reader and local commands without loading local stores.
export function emitResult<T>(data: T, text: string, asJson?: boolean): void {
  console.log(asJson ? JSON.stringify(data, null, 2) : text);
}

export function emitError(message: string, asJson?: boolean): void {
  console.error(asJson ? JSON.stringify({ error: message }, null, 2) : `Error: ${message}`);
  process.exitCode = 1;
}

/** Join repeated string arguments, including fragments split by Windows shells. */
export function asStringArg(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string')
      .map(item => item.trim()).filter(Boolean).join(' ') || undefined;
  }
  return undefined;
}

/** Repeated scalar flags use the last value. */
export function lastStringArg(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const strings = value.filter((item): item is string => typeof item === 'string');
    return strings[strings.length - 1];
  }
  return undefined;
}

export function parseCsvList(input?: string | string[] | null): string[] {
  if (!input) return [];
  const source = Array.isArray(input)
    ? input.filter((item): item is string => typeof item === 'string').join(',')
    : input;
  return source.split(',').map(item => item.trim()).filter(Boolean);
}

export function parsePositiveInt(input: string | string[] | undefined, fallback: number): number {
  const value = lastStringArg(input);
  if (value == null || value.trim() === '') return fallback;
  if (!/^\d+$/.test(value.trim())) throw new Error(`Expected a positive integer, received "${value}".`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`Expected a positive integer, received "${value}".`);
  return parsed;
}

export function coerceRetrievalQuality(input?: unknown): RetrievalQuality {
  const normalized = (lastStringArg(input) ?? 'balanced').trim().toLowerCase() as RetrievalQuality;
  if (!(['fast', 'balanced', 'thorough'] as RetrievalQuality[]).includes(normalized)) {
    throw new Error('quality must be fast, balanced, or thorough');
  }
  return normalized;
}
