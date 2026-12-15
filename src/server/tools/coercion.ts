/**
 * Shared parameter coercion helpers and constants for Memorix MCP tool handlers.
 *
 * Defensive coercion exists for clients/models (e.g. Claude Code CLI + non-Anthropic
 * models) that sometimes serialize JSON arrays/objects/numbers as strings in tool calls.
 */

import { createHash } from 'node:crypto';
import type { FormationStage } from '../../memory/formation/types.js';
import { parseFormationTimeoutMs } from '../formation-timeout.js';

export const FORMATION_TIMEOUT_MS = parseFormationTimeoutMs(process.env.MEMORIX_FORMATION_TIMEOUT_MS);
export const COMPACT_ON_WRITE_TIMEOUT_MS = 12_000;
export const COMPRESSION_TIMEOUT_MS = 5_000;

export const READ_ONLY_TASK_PATTERN =
  /\b(?:do not|don't|never)\s+(?:modify|edit|change|write)\b|\bread[- ]only\b|(?:不要|不准|勿|禁止).{0,6}(?:修改|编辑|写入)|只读/i;

/** Valid observation types for input validation */
export const OBSERVATION_TYPES: [string, ...string[]] = [
  'session-request',
  'gotcha',
  'problem-solution',
  'reasoning',
  'how-it-works',
  'what-changed',
  'discovery',
  'why-it-exists',
  'decision',
  'trade-off',
  'probe',
];

export function formatFormationStageDurations(stageDurationsMs: Partial<Record<FormationStage, number>>): string {
  const orderedStages: FormationStage[] = ['extract', 'resolve', 'evaluate'];
  const parts = orderedStages
    .filter(stage => stageDurationsMs[stage] !== undefined)
    .map(stage => `${stage}=${stageDurationsMs[stage]}ms`);
  return parts.join(', ');
}

export function coerceNumberArray(val: unknown): number[] {
  if (Array.isArray(val)) return val.map(Number);
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) return parsed.map(Number);
    } catch { /* not valid JSON */ }
  }
  return [];
}

export function coerceObservationRefs(val: unknown): Array<{ id: number; projectId?: string }> {
  if (Array.isArray(val)) {
    const refs: Array<{ id: number; projectId?: string }> = [];
    for (const item of val) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      const id = Number(record['id']);
      if (!Number.isFinite(id) || id <= 0) continue;

      const projectId = typeof record['projectId'] === 'string' ? record['projectId'] : undefined;
      refs.push(projectId ? { id, projectId } : { id });
    }
    return refs;
  }
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return coerceObservationRefs(parsed);
    } catch {
      return [];
    }
  }
  return [];
}

export function coerceNumber(val: unknown, fallback: number): number {
  if (typeof val === 'number') return val;
  if (typeof val === 'string') {
    const n = Number(val);
    if (!Number.isNaN(n)) return n;
  }
  return fallback;
}

export function coerceStringArray(val: unknown): string[] {
  if (Array.isArray(val)) return val.map(String);
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch { /* not valid JSON */ }
  }
  return [];
}

export function coerceObject<T>(val: unknown): T | null {
  if (typeof val === 'object' && val !== null && !Array.isArray(val)) return val as T;
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      if (typeof parsed === 'object' && parsed !== null) return parsed as T;
    } catch { /* not valid JSON */ }
  }
  return null;
}

export function coerceObjectArray<T>(val: unknown): T[] {
  if (Array.isArray(val)) {
    return val.map(item => {
      if (typeof item === 'string') {
        try { return JSON.parse(item); } catch { return item; }
      }
      return item;
    });
  }
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) return parsed;
    } catch { /* not valid JSON */ }
  }
  return [];
}

export function createDeterministicInstanceId(projectId: string, agentType: string, agentName?: string): string {
  const digest = createHash('sha256')
    .update(projectId)
    .update('\n')
    .update(agentType)
    .update('\n')
    .update(agentName ?? '')
    .digest('hex')
    .slice(0, 24);
  return `auto-${digest}`;
}
