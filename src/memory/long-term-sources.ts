import type { Observation } from '../types.js';
import { observationHash, sourceDigest } from '../store/source-policy.js';
import type { LongTermMemoryStore } from './long-term-store.js';
import type { LongTermMemory, LongTermMemoryEvidenceInput, LongTermMemoryReader } from './long-term-types.js';
import { sanitizeCredentials } from './secret-filter.js';
import { canReadObservation } from './visibility.js';

export interface DurableSourceContext {
  reader?: LongTermMemoryReader;
  projectRoot?: string;
  asOfMs?: number;
}

export class DurableSourceUnavailable extends Error {
  constructor() {
    super('Long-term memory source evidence is unavailable in the current scope.');
  }
}

/** Bind the fields copied into explicit promotions and used to group or synthesize reflections. */
export function durableObservationHash(obs: Observation): string {
  return sourceDigest(JSON.stringify([
    observationHash(obs), obs.createdAt, obs.entityName, obs.type, obs.topicKey, obs.concepts,
    obs.visibility ?? 'project', obs.createdByAgentId, obs.executionOutcome?.status,
  ]));
}

function matchesReceipt(memory: LongTermMemory, ref: LongTermMemoryEvidenceInput, obs: Observation): boolean {
  if (ref.capturedHash?.length === 64) return ref.capturedHash === durableObservationHash(obs);
  if (ref.locator?.startsWith('sleep-reflection:')) {
    // Earlier reflections retained the first 16 hex digits of this exact digest.
    return ref.capturedHash === sourceDigest([obs.title, obs.narrative, obs.facts.join('\0')].join('\0')).slice(0, 16);
  }
  // Historical explicit promotions copied these fields before receipt hashes existed.
  if (ref.capturedHash || ref.relation !== 'derives' || memory.tags.includes('sleep-reflection')) return false;
  const clean = (value: string) => sanitizeCredentials(value).replace(/\s+/g, ' ').trim();
  const facts = [...new Set(obs.facts.filter(Boolean).map(clean))].slice(0, 40);
  return memory.title === clean(obs.title) && memory.content === clean(obs.narrative)
    && JSON.stringify(memory.facts) === JSON.stringify(facts);
}

export function isPortableSource(ref: LongTermMemoryEvidenceInput): boolean {
  return ref.kind === 'manual' || ref.kind === 'user';
}

export function currentDurableSources(
  store: LongTermMemoryStore, memory: LongTermMemory, evidence: LongTermMemoryEvidenceInput[],
  context: DurableSourceContext,
): boolean {
  if (!evidence.length) return false;
  // Imported or older rows may predate the write-time portability check.
  if (memory.portability === 'portable' && (memory.scope !== 'user' || !evidence.every(isPortableSource))) return false;
  const projectId = memory.originProjectId;
  const reader = context.reader ?? { projectId };
  const visibility = memory.scope === 'user' ? 'personal' : memory.scope;
  for (const ref of evidence) {
    if (ref.kind !== 'observation') continue;
    const prefix = 'obs:' + projectId + ':';
    if (!ref.referenceId.startsWith(prefix) || reader.projectId !== projectId) return false;
    const id = ref.referenceId.slice(prefix.length);
    if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) return false;
    const obs = store.feedback.currentObservation(projectId, id, context.projectRoot, visibility, context.asOfMs);
    if (!obs || !canReadObservation(obs, reader) || !matchesReceipt(memory, ref, obs)) return false;
  }
  return true;
}

/** A prior dismissal counts too. Changes to a member require a new, unreviewed candidate. */
export function existingReflection(
  store: LongTermMemoryStore, projectId: string, tag: string, refs: LongTermMemoryEvidenceInput[],
  context: DurableSourceContext,
): LongTermMemory | undefined {
  return store.byObservation(projectId, refs[0].referenceId).find(memory => {
    if (!memory.tags.includes(tag) || memory.scope !== 'project') return false;
    const evidence = store.listEvidence(memory.id);
    return evidence.length === refs.length
      && refs.every(ref => evidence.some(other => other.referenceId === ref.referenceId))
      && currentDurableSources(store, memory, evidence, context);
  });
}

/** Repeat this lookup inside the write transaction so concurrent retries share a candidate. */
export function existingDerivation(
  store: LongTermMemoryStore, memory: LongTermMemory, refs: LongTermMemoryEvidenceInput[],
  context: DurableSourceContext,
): LongTermMemory | undefined {
  const first = refs[0];
  if (first.kind !== 'observation' || first.relation !== 'derives') return;
  if (first.locator?.startsWith('sleep-reflection:')) {
    const cluster = memory.tags.find(tag => tag.startsWith('reflection:cluster:'));
    if (cluster) return existingReflection(store, memory.originProjectId, cluster, refs, context);
  }
  if (refs.length !== 1 || first.locator) return;
  return store.byObservation(memory.originProjectId, first.referenceId).find(item => {
    if (item.kind !== memory.kind || item.scope !== memory.scope || item.ownerId !== memory.ownerId
      || item.title !== memory.title || item.content !== memory.content || item.applicability !== memory.applicability
      || JSON.stringify(item.facts) !== JSON.stringify(memory.facts)
      || JSON.stringify(item.tags) !== JSON.stringify(memory.tags)) return false;
    const prior = store.listEvidence(item.id);
    return prior.length === 1 && prior[0].relation === 'derives' && !prior[0].locator
      && currentDurableSources(store, item, prior, context);
  });
}
