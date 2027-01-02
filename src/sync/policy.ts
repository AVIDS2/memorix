import { sanitizeCredentials } from '../memory/secret-filter.js';
import type { Observation } from '../types.js';

export type SyncScope = 'project' | 'user';

/** Which automatic hook captures this device exchanges. */
export type CaptureLevel = 'off' | 'candidates' | 'all';

export interface CaptureSharing {
  level: CaptureLevel;
  /** Captures created earlier than this many days ago are not sent. */
  maxAgeDays: number;
}

export const NO_CAPTURES: CaptureSharing = { level: 'off', maxAgeDays: 0 };
const DEFAULT_CAPTURE_DAYS = 7;

export interface SyncEligibility {
  eligible: boolean;
  reason?: string;
}

/**
 * The first sync contract is deliberately conservative. A remote relay is not
 * an agent-facing visibility boundary, so only durable project memory crosses
 * it. Personal, team, candidate, and ephemeral records stay local.
 *
 * `--scope project` (default) also drops other-project rows. `--scope user`
 * keeps those rows so one local SQLite can replicate every project.
 *
 * `captures` is the one opt-in exception, limited to `isHookCapture` rows.
 */
export function syncEligibility(
  observation: Observation,
  scopeId: string,
  scope: SyncScope = 'project',
  captures: CaptureLevel = 'off',
): SyncEligibility {
  if (scope === 'project' && observation.projectId !== scopeId) {
    return { eligible: false, reason: 'other-project' };
  }
  if (isHookCapture(observation) && isCarriedCapture(observation, captures)) return { eligible: true };
  // Opt-in only covers private hook captures, never legacy drafts without admission evidence.
  if (observation.sourceDetail === 'hook' && observation.admissionState !== 'qualified') {
    return { eligible: false, reason: 'unqualified-observation' };
  }
  if ((observation.visibility ?? 'project') !== 'project') return { eligible: false, reason: 'non-project-visibility' };
  if ((observation.sharedWithAgentIds?.length ?? 0) > 0) {
    return { eligible: false, reason: 'agent-targeted' };
  }
  if (observation.admissionState === 'candidate' || observation.admissionState === 'ephemeral') {
    return { eligible: false, reason: 'unqualified-observation' };
  }
  if (observation.valueCategory === 'ephemeral') return { eligible: false, reason: 'ephemeral-value' };
  return { eligible: true };
}

export function eligibleObservations(
  observations: Observation[],
  scopeId: string,
  scope: SyncScope = 'project',
  captures: CaptureLevel = 'off',
): {
  eligible: Observation[];
  excluded: number;
} {
  const eligible: Observation[] = [];
  let excluded = 0;
  for (const observation of observations) {
    if (syncEligibility(observation, scopeId, scope, captures).eligible) eligible.push(observation);
    else excluded++;
  }
  return { eligible, excluded };
}

/**
 * Projects this device may exchange, from `MEMORIX_SYNC_PROJECTS`. `undefined`
 * means no restriction. A list that names no project is refused, because
 * reading it as "no restriction" would share everything by accident.
 */
export function allowedSyncProjects(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> | undefined {
  const raw = env.MEMORIX_SYNC_PROJECTS;
  if (raw === undefined) return undefined;
  const projects = raw.split(',').map((value) => value.trim()).filter(Boolean);
  if (projects.length === 0) {
    throw new Error('[memorix] MEMORIX_SYNC_PROJECTS names no project; list project ids separated by commas, or unset it to allow every project');
  }
  return new Set(projects);
}

/**
 * True only for a row written by the automatic hook path and not promoted yet.
 * `visibility: 'personal'` alone also marks notes a user made private, and
 * `sourceDetail: 'hook'` alone also marks orchestration records. The opaque
 * `hook:` actor is assigned by the hook handler only, and no edit changes it.
 */
export function isHookCapture(row: Observation): boolean {
  return row.visibility === 'personal'
    && row.sourceDetail === 'hook'
    && /^hook:[0-9a-f]{24}$/.test(row.createdByAgentId ?? '')
    && (row.admissionState === 'candidate' || row.admissionState === 'ephemeral')
    && !row.topicKey
    && !row.sharedWithAgentIds?.length;
}

function isCarriedCapture(row: Observation, level: CaptureLevel): boolean {
  return level === 'all'
    || (level === 'candidates' && row.admissionState === 'candidate' && row.valueCategory !== 'ephemeral');
}

/** A capture outside this device's level. It is neither sent nor stored. */
export function isUnwantedCapture(row: Observation, level: CaptureLevel): boolean {
  return isHookCapture(row) && !isCarriedCapture(row, level);
}

/**
 * A local capture that is not sent now. Every device archives captures by the
 * same retention rules, so an archived one is left to each device.
 */
export function isHeldCapture(row: Observation, sharing: CaptureSharing, now: number): boolean {
  if (!isHookCapture(row)) return false;
  return !isCarriedCapture(row, sharing.level)
    || (row.status ?? 'active') !== 'active'
    || !(Date.parse(row.createdAt) >= now - sharing.maxAgeDays * 86_400_000)
    || hasCutToken(row);
}

/**
 * Captures stored by earlier versions were shortened before redaction. The
 * start of a token can then be too short for the filter, so keep them local.
 */
function hasCutToken(row: Observation): boolean {
  return [row.title, row.narrative, ...row.facts].some((text) =>
    /\b(?:ghp|ghs|gho|github_pat)_[A-Za-z0-9]|\bsk-(?:(?:proj|ant|svcacct|admin)-|[A-Za-z0-9]{6})|\beyJ[A-Za-z0-9]{6}|Bearer\s+[A-Za-z0-9._\-/+]{6}/
      .test(sanitizeCredentials(text)));
}

/**
 * Capture exchange from `MEMORIX_SYNC_CAPTURES` and `MEMORIX_SYNC_CAPTURE_DAYS`.
 * Anything but a known value is refused, so a typo can never enable it.
 */
export function captureSharing(env: NodeJS.ProcessEnv = process.env): CaptureSharing {
  const level = env.MEMORIX_SYNC_CAPTURES === undefined ? 'off' : env.MEMORIX_SYNC_CAPTURES.trim().toLowerCase();
  if (level !== 'off' && level !== 'candidates' && level !== 'all') {
    throw new Error('[memorix] MEMORIX_SYNC_CAPTURES must be one of: off, candidates, all');
  }
  const days = env.MEMORIX_SYNC_CAPTURE_DAYS === undefined ? String(DEFAULT_CAPTURE_DAYS) : env.MEMORIX_SYNC_CAPTURE_DAYS.trim();
  if (!/^\d{1,3}$/.test(days) || Number(days) < 1 || Number(days) > 365) {
    throw new Error('[memorix] MEMORIX_SYNC_CAPTURE_DAYS must be a whole number between 1 and 365');
  }
  return { level, maxAgeDays: Number(days) };
}
