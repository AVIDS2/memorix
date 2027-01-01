import { createHash } from 'node:crypto';
import { z } from 'zod/v4';
import { needsConfirmation } from '../memory/formation/evidence.js';
import {
  LONG_TERM_MEMORY_KINDS, LONG_TERM_MEMORY_PORTABILITIES, LONG_TERM_MEMORY_STATES,
} from '../memory/long-term-types.js';

const id = z.uuid();
const text = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\0]+$/);
const kind = z.enum(LONG_TERM_MEMORY_KINDS);
const portability = z.enum(LONG_TERM_MEMORY_PORTABILITIES);
const state = z.enum(LONG_TERM_MEMORY_STATES);
const terms = z.array(text(500)).max(40);
const fields = {
  scope: z.literal('user'), kind, portability, title: text(500), content: text(12_000),
  facts: terms, tags: terms, applicability: text(1000).optional(),
};
const transition = { id, reason: text(1000) };
const changes = ['add', 'replace', 'qualify', 'approve', 'archive', 'supersede'] as const;
const task = text(4096);

// MCP discovery needs an object schema. Validate each action strictly before dispatch.
export const personalInput = z.strictObject({
  action: z.enum(['capabilities', 'list', 'show', 'context', ...changes]),
  ...z.object({ ...fields, ...transition, supersededBy: id, afterArchive: id, task }).partial().shape,
  all: z.boolean().optional(), limit: z.int().min(1).max(100).optional(), activeOnly: z.boolean().optional(),
});
export const personalRequest = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('capabilities') }),
  z.strictObject({ action: z.literal('list'), all: z.boolean().default(false), limit: z.int().min(1).max(100).default(50) }),
  z.strictObject({ action: z.literal('show'), id, activeOnly: z.boolean().default(false) }),
  z.strictObject({ action: z.literal('context'), task }),
  z.strictObject({ action: z.literal('add'), ...fields, facts: terms.default([]), tags: terms.default([]), afterArchive: id.optional() }),
  z.strictObject({ action: z.literal('replace'), ...transition, ...fields, facts: terms.default([]), tags: terms.default([]) }),
  z.strictObject({ action: z.enum(['qualify', 'approve', 'archive']), ...transition }),
  z.strictObject({ action: z.literal('supersede'), ...transition, supersededBy: id }),
]);
export type PersonalRequest = z.infer<typeof personalRequest>;
export type PersonalMutation = Extract<PersonalRequest, { action: typeof changes[number] }>;

export function isMutation(input: PersonalRequest): input is PersonalMutation {
  return input.action !== 'list' && input.action !== 'show' && input.action !== 'capabilities' && input.action !== 'context';
}

// Zod fixes field order and applies defaults. A retry never needs a client-side journal.
export function personalDigest(input: PersonalMutation): string {
  const canonical = input.action === 'add' || input.action === 'replace' ? { ...input, ...documentFields(input) } : input;
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

type Document = Pick<Extract<PersonalMutation, { action: 'add' }>, keyof typeof fields>;
export function personalNeedsReview(value: Document): boolean {
  const body = [value.content, ...value.facts, ...value.tags, value.applicability ?? ''].join(' ');
  return needsConfirmation(value.title, body) || /待确认/u.test(value.title + ' ' + body);
}
function documentFields(value: Document) {
  const compact = (s: string) => s.replace(/\s+/g, ' ').trim();
  const terms = (list: string[]) => [...new Set(list.map(compact))];
  return {
    kind: value.kind, scope: value.scope, portability: value.portability,
    title: compact(value.title), content: compact(value.content), applicability: compact(value.applicability ?? ''),
    facts: terms(value.facts), tags: terms(value.tags),
  };
}

export function samePersonalDocument(left: Document, right: Document) {
  return JSON.stringify(documentFields(left)) === JSON.stringify(documentFields(right));
}

export const personalReceipt = z.strictObject({
  operationId: z.uuid(), action: z.enum(changes), id, state, committedAt: z.iso.datetime(),
  requestHash: z.string().regex(/^[a-f0-9]{64}$/), replaces: id.optional(),
}).refine(receipt => receipt.action === 'replace'
  ? !!receipt.replaces && receipt.replaces !== receipt.id && receipt.state === 'qualified'
  : receipt.replaces === undefined);
const entry = {
  memory: z.strictObject({
    ...fields, id, state, createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
    origin: z.literal('manual'), supersededBy: id.optional(),
  }),
  evidence: z.array(z.strictObject({
    kind: z.literal('user'), relation: z.literal('user-confirmed'), createdAt: z.iso.datetime(),
  })).length(1),
};
const event = z.strictObject({
  kind: z.enum(['created', 'qualified', 'approved', 'superseded', 'archived']),
  fromState: state.optional(), toState: state, detail: text(1000).optional(), createdAt: z.iso.datetime(),
});

const count = z.int().nonnegative();
export const personalReference = 'Read ref for the complete preference and its conditions.';
const item = z.strictObject({
  id: z.uuid(), kind: z.enum(LONG_TERM_MEMORY_KINDS), scope: z.literal('user'),
  portability: z.enum(LONG_TERM_MEMORY_PORTABILITIES), state: z.enum(['qualified', 'approved']),
  referenceOnly: z.literal(true).optional(),
  title: z.string().min(1).max(500), summary: z.string().min(1).max(1600), reason: z.string().min(1).max(512),
}).refine(value => !!value.referenceOnly === (value.summary === personalReference));
export const personalSelection = z.strictObject({
  items: z.array(item).max(3),
  diagnostics: z.strictObject({
    status: z.enum(['idle', 'empty', 'lexical']), eligible: count, lexical: count, belowThreshold: z.literal(0),
    truncated: count, selected: count, suppressed: count,
  }),
}).refine(({ items, diagnostics: d }) => {
  return items.length === d.selected && new Set(items.map(i => i.id)).size === d.selected &&
    d.selected === Math.min(3, d.lexical) && d.lexical === d.selected + d.truncated && d.suppressed + d.lexical === d.eligible &&
    (d.status === 'lexical' ? d.eligible > 0 : d.eligible === 0);
});

const success = {
  ok: z.literal(true), projectId: text(1024).regex(/^[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+$/i),
  personal: z.strictObject({
    version: z.literal(1), read: z.literal(true), write: z.boolean(), context: z.boolean(),
    binding: z.string().regex(/^[a-f0-9]{64}$/),
  }),
};
export const personalFailure = z.strictObject({
  ok: z.literal(false),
  code: z.enum(['forbidden', 'invalid_request', 'not_found', 'conflict', 'invalid_transition', 'unsupported', 'storage_error']),
});

export const personalSuccess = z.discriminatedUnion('action', [
  z.strictObject({ ...success, action: z.literal('capabilities') }),
  z.strictObject({ ...success, action: z.literal('context'), task, selection: personalSelection }),
  z.strictObject({ ...success, action: z.literal('list'), memories: z.array(z.strictObject(entry)).max(100) }),
  z.strictObject({ ...success, action: z.literal('show'), ...entry, events: z.array(event) }),
  z.strictObject({ ...success, action: z.enum(changes), ...entry, receipt: personalReceipt, replayed: z.boolean() }),
]);
export type PersonalResult = z.infer<typeof personalSuccess> | z.infer<typeof personalFailure>;
