import type { Observation } from '../types.js';

const HOOK_ACTOR = /^hook:[0-9a-f]{24}$/;

/**
 * True only for an unreviewed record written by the automatic hook path.
 * No single field is enough: 'personal' also marks notes a user made private,
 * and sourceDetail 'hook' also marks orchestration records.
 * Keep in step with hookCaptureClauses() in store/sqlite-fts.ts.
 */
export function isHookCapture(row: Observation): boolean {
  return row.visibility === 'personal'
    && row.sourceDetail === 'hook'
    && HOOK_ACTOR.test(row.createdByAgentId ?? '')
    && (row.admissionState === 'candidate' || row.admissionState === 'ephemeral')
    && !row.topicKey
    && !row.sharedWithAgentIds?.length;
}
