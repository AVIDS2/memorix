import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { personalNeedsReview } from '../remote/personal-contract.js';
import { getLongTermMemoryDetail } from '../memory/long-term.js';
import { resolveLocalMemoryOwner } from '../memory/owner.js';
import type { LongTermMemoryReader } from '../memory/long-term-types.js';
import { detectProject } from '../project/detector.js';
import { getBaseDataDir } from '../store/persistence.js';
import { callPersonal } from './remote-personal.js';

/** Only an actual local approved record may be the source; never accept caller-supplied document fields. */
export async function buildReviewedPersonalSync(input: {
  dataDir: string; projectRoot: string; projectId: string; id: string; reader: LongTermMemoryReader;
}) {
  const owner = await resolveLocalMemoryOwner(input.dataDir, { create: false });
  if (!owner || owner.id !== input.reader.ownerId || input.reader.projectId !== input.projectId) {
    throw new Error('Local personal owner is unavailable.');
  }
  const detail = await getLongTermMemoryDetail({ ...input, activeOnly: true });
  const { memory, events } = detail;
  const manualQualified = events.some(event => event.kind === 'qualified' && event.fromState === 'candidate' &&
    event.toState === 'qualified' && !!event.detail?.trim() &&
    event.detail !== 'auto-qualified: explicit request carries its own source evidence');
  const manualApproved = events.some(event => event.kind === 'approved' && event.fromState === 'qualified' &&
    event.toState === 'approved' && !!event.detail?.trim());
  if (memory.scope !== 'user' || memory.ownerId !== owner.id || memory.originProjectId !== input.projectId ||
      !(memory.state === 'qualified' && manualQualified || memory.state === 'approved' && manualApproved)) {
    throw new Error('Local memory requires a deliberate review in its originating project.');
  }
  if (personalNeedsReview({ ...memory, scope: 'user' })) {
    throw new Error('Local memory still requires confirmed wording before sending.');
  }
  return { action: 'add' as const, scope: 'user' as const, kind: memory.kind, portability: memory.portability,
    title: memory.title, content: memory.content, facts: memory.facts, tags: memory.tags,
    ...(memory.applicability ? { applicability: memory.applicability } : {}) };
}

export async function syncReviewedPersonal(target: { url: string; origin: string; token: string }, args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: false, strict: true,
    options: { id: { type: 'string' }, json: { type: 'boolean' } } });
  const id = values.id?.replace(/^durable:/i, '');
  if (positionals.length || !id || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error('A local memory ID is required.');
  const project = detectProject(process.cwd());
  if (!project) throw new Error('A local project is required.');
  const dataDir = getBaseDataDir();
  if (!existsSync(join(dataDir, 'memorix.db'))) throw new Error('Local personal memory store is unavailable.');
  const owner = await resolveLocalMemoryOwner(dataDir, { create: false });
  if (!owner) throw new Error('Local personal owner is unavailable.');
  const local = { dataDir, projectRoot: project.rootPath, projectId: project.id,
    id, reader: { projectId: project.id, ownerId: owner.id } };
  const request = await buildReviewedPersonalSync(local);
  return callPersonal(target, request, async () => {
    const current = await buildReviewedPersonalSync(local);
    if (JSON.stringify(current) !== JSON.stringify(request)) throw new Error('Local memory changed during sync. Review it again.');
  });
}
