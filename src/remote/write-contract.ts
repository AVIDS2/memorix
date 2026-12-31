import { z } from 'zod/v4';
import { OBSERVATION_ICONS, type ObservationType } from '../types.js';

const positive = z.number().int().positive().safe();
const text = (limit: number) => z.string().min(1).max(limit).refine(s => !!s.trim() && !s.includes('\0'));
const common = { operationId: z.uuid(), expectedRevision: z.number().int().nonnegative().safe().optional() };

// Fixed field order after parsing is also the canonical order for the request digest.
export const projectMutation = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('store'), ...common,
    topicKey: text(512), title: text(1024), entityName: text(256), narrative: text(32768),
    type: z.enum((Object.keys(OBSERVATION_ICONS) as ObservationType[]).filter(t => t !== 'probe')),
    facts: z.array(text(2048)).max(128), concepts: z.array(text(512)).max(128),
    filesModified: z.array(text(1024)).max(128),
  }),
  z.strictObject({
    action: z.enum(['resolve', 'archive']), ...common,
    ids: z.array(positive).min(1).max(100).refine(ids => new Set(ids).size === ids.length),
  }),
]);

export type ProjectMutation = z.infer<typeof projectMutation>;

export const writeBinding = z.strictObject({
  mode: z.literal('write'),
  accountId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
  origin: text(1024),
  projectId: z.string().max(1024).regex(/^[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+$/i)
    .refine(id => !/^(local|untracked|device|workspace)\//.test(id) &&
      id.split('/').every(part => part !== '.' && part !== '..')),
});

export const writeReceipt = z.strictObject({
  operationId: z.uuid(), action: z.enum(['store', 'resolve', 'archive']),
  committedAt: z.iso.datetime(),
  changes: z.array(z.strictObject({
    id: positive, revisionCount: positive, changed: z.boolean(),
    status: z.enum(['active', 'resolved', 'archived']),
  })).min(1).max(100),
});
