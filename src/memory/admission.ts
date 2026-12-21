import type { Observation, ObservationAdmissionState } from '../types.js';
import { resolveObservationVisibility } from './visibility.js';

// Stored admission reasons also identify the two existing automatic evidence paths.
// Treat unknown and legacy ambiguous candidates as private until explicitly reviewed.
export const EDIT_EVIDENCE = 'file mutation awaits Code Memory qualification';
export const VERIFIED_FIX_EVIDENCE = 'verified orchestration fix awaits current Code Memory qualification';

/**
 * Legacy observations predate admission metadata and retain their existing
 * delivery behavior. New automatic captures must explicitly earn delivery.
 */
export function isEligibleForAutomaticDelivery(observation: Pick<Observation, 'admissionState'>): boolean {
  return observation.admissionState !== 'ephemeral' && observation.admissionState !== 'candidate';
}

export function isCandidateObservation(observation: Pick<Observation, 'admissionState'>): boolean {
  return observation.admissionState === 'candidate';
}

export function isEligibleForKnowledgePromotion(
  observation: Pick<Observation, 'admissionState' | 'valueCategory' | 'visibility'>,
): boolean {
  return isEligibleForAutomaticDelivery(observation)
    && observation.valueCategory !== 'ephemeral'
    && resolveObservationVisibility(observation) === 'project';
}

export interface CandidateQualification {
  admissionState: ObservationAdmissionState;
  admissionReason: string;
}

/** A current symbol proves relevance, never the truth of a conversation. */
export function qualifyCandidateFromCurrentCode(input: {
  observation: Pick<Observation, 'admissionState' | 'valueCategory' | 'type' | 'sourceDetail'
    | 'admissionReason' | 'executionOutcome' | 'visibility' | 'supersededBy' | 'sharedWithAgentIds'>;
  currentCodeReferenceCount: number;
}): CandidateQualification | undefined {
  const row = input.observation;
  if (!isCandidateObservation(row) || row.sourceDetail !== 'hook' || row.valueCategory === 'ephemeral'
    || row.supersededBy != null || row.visibility === 'team' || row.sharedWithAgentIds?.length
    || (row.executionOutcome && row.executionOutcome.status !== 'success')
    || !(input.currentCodeReferenceCount > 0)) return;
  const edit = row.admissionReason === EDIT_EVIDENCE && row.type === 'what-changed';
  const fix = row.admissionReason === VERIFIED_FIX_EVIDENCE && row.type === 'problem-solution';
  if (!edit && !fix) return;
  return {
    admissionState: 'qualified',
    admissionReason: edit
      ? 'Observed file edit linked to current code. Behavior has not been verified.'
      : 'Orchestration gate passed and the fix is linked to current code.',
  };
}
