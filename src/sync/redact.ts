/**
 * Credential redaction at the relay boundary.
 *
 * Local rows keep their original text. Only the copy placed in a change batch
 * is redacted, and a redacted value coming back from another device never
 * replaces the matching local original.
 */
import { sanitizeCredentials } from '../memory/secret-filter.js';
import type { Observation } from '../types.js';

/** Routing identity, not content: changing it would detach the row. */
const IDENTITY_FIELDS = new Set(['projectId']);

/** The shareable copy of a row. Returns the same object when nothing matched. */
export function redactObservation(row: Observation): Observation {
  let copy: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(row)) {
    if (IDENTITY_FIELDS.has(key)) continue;
    const redacted = redactValue(value);
    if (redacted !== value) (copy ??= { ...row } as Record<string, unknown>)[key] = redacted;
  }
  return (copy as Observation | undefined) ?? row;
}

/**
 * Put local originals back wherever the incoming value is exactly their
 * redacted form. `lostOriginal` reports that at least one local value with a
 * credential has no counterpart in the incoming row and would be overwritten.
 */
export function restoreOriginals(
  incoming: Observation,
  local: Observation,
): { row: Observation; lostOriginal: boolean } {
  if (redactObservation(local) === local) return { row: incoming, lostOriginal: false };
  const row = { ...incoming, ...restoreObject({ ...incoming }, { ...local }) } as Observation;
  const kept = new Set(sensitiveStrings(row));
  return { row, lostOriginal: sensitiveStrings(local).some((value) => !kept.has(value)) };
}

function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return sanitizeCredentials(value);
  if (Array.isArray(value)) {
    const next = value.map(redactValue);
    return next.some((item, index) => item !== value[index]) ? next : value;
  }
  if (isRecord(value)) {
    const entries = Object.entries(value).map(([key, item]) => [key, redactValue(item)] as const);
    return entries.some(([key, item]) => item !== value[key]) ? Object.fromEntries(entries) : value;
  }
  return value;
}

function restoreValue(incoming: unknown, local: unknown): unknown {
  if (typeof incoming === 'string') {
    return typeof local === 'string' && sanitizeCredentials(local) === incoming ? local : incoming;
  }
  if (Array.isArray(incoming) && Array.isArray(local)) {
    // Items may have moved, so match on the redacted form instead of the index.
    const originals = new Map<string, unknown[]>();
    for (const item of local) {
      const redacted = redactValue(item);
      if (redacted === item) continue;
      const key = JSON.stringify(redacted);
      originals.set(key, [...(originals.get(key) ?? []), item]);
    }
    return incoming.map((item) => originals.get(JSON.stringify(item))?.shift() ?? item);
  }
  if (isRecord(incoming) && isRecord(local)) return restoreObject(incoming, local);
  return incoming;
}

function restoreObject(incoming: Record<string, unknown>, local: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(incoming).map(([key, value]) =>
    [key, IDENTITY_FIELDS.has(key) ? value : restoreValue(value, local[key])]));
}

function sensitiveStrings(value: unknown): string[] {
  if (typeof value === 'string') return sanitizeCredentials(value) === value ? [] : [value];
  if (Array.isArray(value)) return value.flatMap(sensitiveStrings);
  if (isRecord(value)) {
    return Object.entries(value).flatMap(([key, item]) => (IDENTITY_FIELDS.has(key) ? [] : sensitiveStrings(item)));
  }
  return [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
