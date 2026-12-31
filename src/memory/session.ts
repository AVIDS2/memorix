/**
 * Session Lifecycle Manager
 *
 * Tracks coding sessions across agents and provides context injection
 * for new sessions. Inspired by Engram's session management pattern.
 *
 * Key features:
 * - Start/end session tracking
 * - Structured session summaries (Goal/Discoveries/Accomplished/Files)
 * - Auto-inject previous session context on session start
 * - Cross-agent session awareness (all agents share session data)
 */

import type { Observation, ObservationReader, Session } from '../types.js';
import { OBSERVATION_ICONS } from '../types.js';
import { isEligibleForAutomaticDelivery } from './admission.js';
import { classifyLayer } from './disclosure-policy.js';
import { resolveAliases } from '../project/aliases.js';
import { getObservationStore } from '../store/obs-store.js';
import { getSessionStore } from '../store/session-store.js';
import { KnowledgeGraphManager } from './graph.js';
import { redactCredentials, sanitizeCredentials } from './secret-filter.js';
import { canReadObservation } from './visibility.js';

// Types eligible for L2 "Key Project Memories" injection. Session requests carry
// the original goal and change records carry the latest outcome, so both matter
// when an agent resumes work after a handoff.
const PRIORITY_TYPES = new Set([
  'gotcha',
  'decision',
  'problem-solution',
  'trade-off',
  'discovery',
  'session-request',
  'what-changed',
]);
const RESUME_TYPES = new Set([
  'gotcha',
  'decision',
  'problem-solution',
  'trade-off',
  'discovery',
  'how-it-works',
  'what-changed',
  'reasoning',
]);
const TYPE_WEIGHTS: Record<string, number> = {
  'gotcha': 6,
  'decision': 5.5,
  'problem-solution': 5.25,
  'trade-off': 4.75,
  'session-request': 4.5,
  'discovery': 4.25,
  'what-changed': 4,
};
// Markers that identify a memory as a demo/scratch artifact rather than real
// working context. These are TITLE conventions — see isNoiseObservation.
//
// Deliberately excluded: 验证 / 兼容 / compat / 交接 / handoff. Those are ordinary
// engineering vocabulary, not noise signals. Matching them silently dropped real
// memories: any Chinese note about verification or compatibility, and any handoff
// note that merely named a handoff tool, disappeared from session context with no
// diagnostic. A noise filter must not veto the words its users normally write.
const NOISE_PATTERNS = [
  /\[测试\]/i,
  /\[test\]/i,
  /\bdemo\b/i,
  /展示/i,
  /全能力/i,
  /for_memmcp_test/i,
  /\bbenchmark\b/i,
  /\bsandbox\b/i,
  /\bplayground\b/i,
];

// Command-trace observations (debug commands, shell output) are low-value noise
// in session context. They may have been stored by hooks but shouldn't surface.
const COMMAND_TRACE_PATTERNS = [
  /^Ran:\s/i,
  /^Command:\s/i,
  /^Executed:\s/i,
  /^Used\s+(?:edit_file|write_file|read_file|run_command|grep_search|find_by_name|replace_file_content|multi_replace_file_content)\b/i,
  /\b2>&1\b/,
  /\bSelect-String\b/i,
  /\bGet-Content\b/i,
  /\bnpx\s+vitest\b/i,
  /\bnpx\s+tsc\b/i,
];

// Observations about Memorix itself (its tools, internals, runtime modes) should almost
// never be injected into unrelated projects.  These get a much heavier penalty.
const SYSTEM_SELF_PATTERNS = [
  /memorix.demo/i,
  /memorix.*全能力/i,
  /memorix.*工具.*能力/i,
  /memorix.*runtime.*mode/i,
  /memorix.*运行模式/i,
  /memorix.*control.plane/i,
  /session.*inject(?:ion)?/i,
  /注入.*逻辑/i,
  /\b22\s*(?:个|tools?).*(?:工具|能力|capabilit)/i,
  /memorix.*(?:v\d|版本|version)/i,
  /memorix.*(?:兼容|compat)/i,
  /memorix.*(?:测试|test)/i,
  /memmcp/i,
];

/**
 * Resolve a projectId into a Set of all known aliases.
 * Ensures sessions stored under any alias are found regardless of which IDE stored them.
 */
async function resolveProjectIds(projectId: string): Promise<Set<string>> {
  try {
    const aliases = await resolveAliases(projectId);
    return new Set(aliases);
  } catch {
    return new Set([projectId]);
  }
}

async function loadAliasSessions(projectIds: Set<string>): Promise<Session[]> {
  const store = getSessionStore();
  const groups = await Promise.all([...projectIds].map((projectId) => store.loadByProject(projectId)));
  return groups.flat();
}

async function loadAliasActiveSessions(projectIds: Set<string>): Promise<Session[]> {
  const store = getSessionStore();
  const groups = await Promise.all([...projectIds].map((projectId) => store.loadActive(projectId)));
  return groups.flat();
}

const SESSION_RESUME_OBSERVATION_LIMIT = 64;
const SESSION_CONTEXT_OBSERVATION_LIMIT = 128;
const SESSION_OBSERVATION_SCAN_LIMIT = 10_000;

/**
 * Newest readable rows. The store applies its limit before visibility, so
 * private captures must not crowd out project memory: widen until enough fit.
 */
async function loadAliasActiveObservations(
  projectIds: Set<string>,
  limit: number = SESSION_RESUME_OBSERVATION_LIMIT,
  reader?: ObservationReader,
): Promise<Observation[]> {
  const store = getObservationStore();
  const groups = await Promise.all(
    [...projectIds].map(async (projectId) => {
      for (let window = limit; ; window = Math.min(SESSION_OBSERVATION_SCAN_LIMIT, window * 4)) {
        const rows = await store.loadByProject(projectId, {
          status: 'active',
          limit: window,
          newestFirst: true,
        });
        const readable = readableAliasObservations(rows, projectIds, reader);
        if (readable.length >= limit || rows.length < window || window >= SESSION_OBSERVATION_SCAN_LIMIT) {
          return readable.slice(0, limit);
        }
      }
    }),
  );
  return groups.flat();
}

/**
 * Generate a unique session ID.
 */
function generateSessionId(): string {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `sess-${ts}-${rand}`;
}

function tokenizeProjectId(projectId: string): string[] {
  const leaf = projectId.split('/').at(-1) ?? projectId;
  return Array.from(
    new Set(
      leaf
        .toLowerCase()
        .split(/[^a-z0-9]+/i)
        .map((token) => token.trim())
        .filter((token) => token.length >= 2),
    ),
  );
}

function stringifyObservation(obs: Observation, includeFiles: boolean = true): string {
  const parts = [
    obs.title,
    obs.narrative,
    obs.entityName,
    ...(obs.facts ?? []),
    ...(obs.concepts ?? []),
  ];

  if (includeFiles) {
    parts.push(...(obs.filesModified ?? []));
  }

  return parts
    .filter(Boolean)
    .join('\n')
    .toLowerCase();
}

function isCommandTrace(obs: Observation): boolean {
  const title = obs.title ?? '';
  return COMMAND_TRACE_PATTERNS.some((pattern) => pattern.test(title));
}

function isNoiseObservation(obs: Observation): boolean {
  // Match the title only. Demo/scratch markers are a titling convention, so scanning
  // the narrative/facts/concepts produced false positives on real memories that merely
  // *mentioned* one of these words in prose — and because this filter runs before the
  // PRIORITY_TYPES check and drops the observation outright (not a score penalty), a
  // single unlucky word in a long narrative made the whole memory unreachable.
  const title = obs.title ?? '';
  return NOISE_PATTERNS.some((pattern) => pattern.test(title)) || isCommandTrace(obs);
}

function isSystemSelfObservation(obs: Observation): boolean {
  const text = stringifyObservation(obs, false);
  return SYSTEM_SELF_PATTERNS.some((pattern) => pattern.test(text));
}

export interface SessionResumeMemory {
  id: number;
  title: string;
  type: string;
  detail?: string;
}

/** A compact, source-aware view of prior work for a task continuation. */
export interface SessionResumeBrief {
  previousSession?: {
    id: string;
    agent?: string;
    endedAt?: string;
    summary: string;
  };
  memories: SessionResumeMemory[];
}

function readerForAlias(
  reader: ObservationReader | undefined,
  aliases: Set<string>,
  observation: Observation,
): ObservationReader | undefined {
  if (!reader) return undefined;
  return reader.projectId && aliases.has(observation.projectId)
    ? { ...reader, projectId: observation.projectId }
    : reader;
}

function readableAliasObservations(
  observations: Observation[],
  aliases: Set<string>,
  reader?: ObservationReader,
): Observation[] {
  return reader
    ? observations.filter((observation) => canReadObservation(
      observation,
      readerForAlias(reader, aliases, observation),
    ))
    : observations;
}

export const IMPLICIT_SESSION_END_SUMMARY = '(session ended implicitly by new session start)';
export const DEFAULT_MAX_SESSION_RESUME_AGE_DAYS = 14;

export function isMeaningfulSessionSummary(summary: string | undefined): summary is string {
  const trimmed = summary?.trim();
  return Boolean(trimmed)
    && trimmed !== IMPLICIT_SESSION_END_SUMMARY
    && !NOISE_PATTERNS.some((pattern) => pattern.test(trimmed!))
    && !SYSTEM_SELF_PATTERNS.some((pattern) => pattern.test(trimmed!));
}

export function isFreshSessionForResume(
  session: Pick<Session, 'endedAt' | 'startedAt'>,
  nowMs: number = Date.now(),
  maxAgeDays: number = DEFAULT_MAX_SESSION_RESUME_AGE_DAYS,
): boolean {
  if (!Number.isFinite(maxAgeDays) || maxAgeDays <= 0) return true;
  const stamp = Date.parse(session.endedAt || session.startedAt || '');
  if (!Number.isFinite(stamp)) return false;
  const ageMs = nowMs - stamp;
  return ageMs <= maxAgeDays * 24 * 60 * 60 * 1000;
}

function continuationRecencyAdjustment(observation: Observation, nowMs: number): number {
  const stamp = Date.parse(observation.updatedAt || observation.createdAt || '');
  if (!Number.isFinite(stamp)) return 0;
  const ageDays = Math.max(0, (nowMs - stamp) / (24 * 60 * 60 * 1000));
  if (ageDays <= 1) return 4;
  if (ageDays <= 7) return 2.5;
  if (ageDays <= 30) return 1;
  if (ageDays > 90) return -2;
  return 0;
}

function continuationTaskTokens(task?: string): string[] {
  return [...new Set(
    (task?.toLowerCase().match(/[a-z0-9_./-]+|[\u4e00-\u9fff]+/g) ?? [])
      .map((token) => token.trim())
      .filter((token) => token.length > 1 && !['continue', 'resume', '继续', '接手', '恢复'].includes(token)),
  )].slice(0, 8);
}

function continuationScore(observation: Observation, projectTokens: string[], task?: string, nowMs: number = Date.now()): number {
  let score = scoreObservationForSessionContext(observation, projectTokens);
  if (observation.type === 'session-request' || observation.type === 'what-changed') score += 1;
  const text = stringifyObservation(observation);
  const matches = continuationTaskTokens(task).filter((token) => text.includes(token)).length;
  score += Math.min(matches, 2) * 2;
  score += continuationRecencyAdjustment(observation, nowMs);
  return score;
}

/**
 * Return only the latest meaningful session summary and a few durable memory
 * anchors. It is deliberately separate from the verbose session-context view:
 * this is a delivery projection for one bounded Task Workset, not another
 * storage model or an automatic transcript dump.
 */
export async function getSessionResumeBrief(
  projectId: string,
  task?: string,
  reader?: ObservationReader,
  options?: { now?: Date; maxSessionAgeDays?: number },
): Promise<SessionResumeBrief> {
  const nowMs = (options?.now ?? new Date()).getTime();
  const maxSessionAgeDays = options?.maxSessionAgeDays ?? DEFAULT_MAX_SESSION_RESUME_AGE_DAYS;
  const aliasSet = await resolveProjectIds(projectId);
  const [sessions, allObs] = await Promise.all([
    loadAliasSessions(aliasSet),
    loadAliasActiveObservations(aliasSet, SESSION_RESUME_OBSERVATION_LIMIT, reader),
  ]);
  const readableObs = readableAliasObservations(allObs, aliasSet, reader);
  const previous = sessions
    .filter((session) => session.status === 'completed')
    .sort((a, b) => new Date(b.endedAt || b.startedAt).getTime() - new Date(a.endedAt || a.startedAt).getTime())
    .find((session) => (
      isMeaningfulSessionSummary(session.summary)
      && isFreshSessionForResume(session, nowMs, maxSessionAgeDays)
    ));

  const projectTokens = tokenizeProjectId(projectId);
  const memories = readableObs
    .filter((observation) => RESUME_TYPES.has(observation.type))
    .filter((observation) => classifyLayer(observation) === 'L2')
    .filter((observation) => !isNoiseObservation(observation) && !isSystemSelfObservation(observation))
    .map((observation) => ({
      observation,
      score: continuationScore(observation, projectTokens, task, nowMs),
    }))
    .sort((a, b) => (
      b.score - a.score
      || new Date(b.observation.createdAt).getTime() - new Date(a.observation.createdAt).getTime()
      || a.observation.id - b.observation.id
    ))
    .slice(0, 3)
    .map(({ observation }) => ({
      id: observation.id,
      title: sanitizeCredentials(observation.title),
      type: observation.type,
      ...(observation.facts?.[0]
        ? { detail: sanitizeCredentials(observation.facts[0]) }
        : observation.narrative
          ? { detail: sanitizeCredentials(observation.narrative) }
          : {}),
    }));

  return {
    ...(previous?.summary
      ? {
        previousSession: {
          id: previous.id,
          ...(previous.agent ? { agent: previous.agent } : {}),
          ...(previous.endedAt ? { endedAt: previous.endedAt } : {}),
          summary: sanitizeCredentials(previous.summary),
        },
      }
      : {}),
    memories,
  };
}

const AUTO_RESUME_SUMMARY_LIMIT = 480;
const AUTO_RESUME_TITLE_LIMIT = 180;

function compactResumeText(text: string, limit: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length <= limit ? normalized : `${normalized.slice(0, Math.max(0, limit - 3)).trimEnd()}...`;
}

/**
 * Render the bounded automatic delivery form of a resume brief.
 *
 * Full session context remains available through getSessionContext() and
 * individual memory details remain on demand. Automatic session start gets an
 * index, not a transcript, so it cannot crowd out the new task's context.
 */
export function renderSessionResumeCard(brief: SessionResumeBrief): string {
  if (!brief.previousSession && brief.memories.length === 0) return '';

  const lines = ['## Memorix Resume'];
  if (brief.previousSession) {
    const agent = brief.previousSession.agent ? ` (${brief.previousSession.agent})` : '';
    lines.push(`Previous session: ${brief.previousSession.id}${agent}`);
    lines.push(compactResumeText(brief.previousSession.summary, AUTO_RESUME_SUMMARY_LIMIT));
  }

  if (brief.memories.length > 0) {
    lines.push('', 'Relevant memory references:');
    for (const memory of brief.memories) {
      lines.push(`- #${memory.id} [${memory.type}] ${compactResumeText(memory.title, AUTO_RESUME_TITLE_LIMIT)}`);
    }
    lines.push('Read a listed memory only when its title is relevant to the current task.');
  }

  return lines.join('\n');
}

export function scoreObservationForSessionContext(obs: Observation, projectTokens: string[], now = Date.now()): number {
  let score = TYPE_WEIGHTS[obs.type] ?? 1;
  const text = stringifyObservation(obs);
  const ageDays = Math.max(0, (now - new Date(obs.createdAt).getTime()) / (1000 * 60 * 60 * 24));

  // Recency still matters, but should not dominate everything.
  score += Math.max(0.2, 2.5 - Math.min(ageDays, 45) * 0.05);

  // Prefer observations that mention the current project name or touch its paths.
  if (projectTokens.length > 0) {
    const matchingTokens = projectTokens.filter((token) => text.includes(token));
    if (matchingTokens.length > 0) {
      score += 2 + matchingTokens.length * 0.6;
    } else if ((obs.filesModified?.length ?? 0) > 0) {
      score -= 1.25;
    }
  }

  // Avoid injecting obviously stale or completed memories back into new sessions.
  if (obs.status === 'resolved' || obs.status === 'archived') {
    score -= 100;
  }

  // Downrank demos, tests, migrations, and handoff records.
  if (isNoiseObservation(obs)) {
    score -= 8;
  }

  // Heavy penalty for observations about Memorix itself (system self-reference).
  // These should almost never surface in unrelated project sessions.
  if (isSystemSelfObservation(obs)) {
    score -= 15;
  }

  // Source-aware adjustments (neutral when sourceDetail/valueCategory absent — backward-compatible)
  if (obs.sourceDetail === 'hook') {
    // Hook auto-captures are L1 routing signals, not L2 working context
    score -= 3;
    if (obs.valueCategory === 'ephemeral') {
      // Hook + ephemeral = high-noise auto-capture with no lasting value
      score -= 5;
    }
  }
  if (obs.valueCategory === 'core') {
    // Formation-classified core memory: high-value, prefer in working context
    score += 2;
  }

  // Probe observations are operational heartbeats — never surface as priority session context
  if (obs.type === 'probe') {
    score -= 100;
  }

  return score;
}

/**
 * Start a new coding session.
 *
 * Creates a session record and returns context from previous sessions
 * so the agent can resume work without re-explaining everything.
 */
export async function startSession(
  _projectDir: string,
  projectId: string,
  opts?: { sessionId?: string; agent?: string; reader?: ObservationReader },
): Promise<{ session: Session; previousContext: string }> {
  const sessionId = opts?.sessionId || generateSessionId();
  const now = new Date().toISOString();

  const session: Session = {
    id: sessionId,
    projectId,
    startedAt: now,
    status: 'active',
    agent: opts?.agent,
  };

  // Automatic delivery stays intentionally small. The explicit context tool can
  // still provide the expanded packet when an agent chooses to inspect it.
  const previousContext = renderSessionResumeCard(
    await getSessionResumeBrief(projectId, undefined, opts?.reader),
  );

  // Atomic rollover: complete all active sessions for this project's aliases
  // and insert the new session in a single SQLite transaction.
  // Prevents concurrent startSession() from leaving multiple active sessions.
  const sessionStore = getSessionStore();
  const aliasSet = await resolveProjectIds(projectId);
  await sessionStore.atomicRolloverInsert(session, [...aliasSet], now);

  return { session, previousContext };
}

/**
 * End a coding session with an optional structured summary.
 *
 * Summary format (following Engram's convention):
 * ## Goal
 * ## Discoveries
 * ## Accomplished
 * ## Relevant Files
 */
export async function endSession(
  projectDir: string,
  sessionId: string,
  summary?: string,
): Promise<Session | null> {
  const sessionStore = getSessionStore();
  const session = await sessionStore.getById(sessionId);

  if (!session) return null;

  session.status = 'completed';
  session.endedAt = new Date().toISOString();
  if (summary) {
    session.summary = sanitizeCredentials(summary);
  }

  await sessionStore.update(session);
  return session;
}

/**
 * Get formatted context from previous sessions for injection into a new session.
 *
 * Returns a layered context packet:
 *   L1 Routing     — recent hook signals + search guidance
 *   Recent Handoff — last session summary (L2)
 *   Key Memories   — durable explicit working context (L2)
 *   Session History— orientation log
 *   L3 Evidence    — pointers to git-memory and hook traces (on-demand)
 *
 * When a reader is supplied, automatic observation delivery follows that
 * identity's visibility boundary. Omit it only for trusted maintenance paths.
 */
export async function getSessionContext(
  projectDir: string,
  projectId: string,
  limit: number = 3,
  reader?: ObservationReader,
): Promise<string> {
  const aliasSet = await resolveProjectIds(projectId);
  const [sessions, allObs] = await Promise.all([
    loadAliasSessions(aliasSet),
    loadAliasActiveObservations(aliasSet, SESSION_CONTEXT_OBSERVATION_LIMIT, reader),
  ]);
  const readableObs = readableAliasObservations(allObs, aliasSet, reader);
  /** Check if a session summary contains noise/system-self content */
  const isNoisySummary = (summary: string | undefined): boolean => {
    if (!summary) return false;
    return NOISE_PATTERNS.some((p) => p.test(summary)) || SYSTEM_SELF_PATTERNS.some((p) => p.test(summary));
  };

  const projectSessions = sessions
    .filter((session) => session.status === 'completed')
    .filter((session) => !isNoisySummary(session.summary))
    .sort((a, b) => new Date(b.endedAt || b.startedAt).getTime() - new Date(a.endedAt || a.startedAt).getTime())
    .slice(0, limit);

  if (projectSessions.length === 0 && readableObs.length === 0) {
    return '';
  }

  const lines: string[] = [];
  const projectTokens = tokenizeProjectId(projectId);

  // ── Partition project observations by disclosure layer ─────────────
  const projectObs = readableObs
    .filter((obs) => !isNoiseObservation(obs) && !isSystemSelfObservation(obs));

  // L2: durable working context (explicit/undefined/core), priority types only
  const l2Scored = projectObs
    .filter((obs) => PRIORITY_TYPES.has(obs.type) && classifyLayer(obs) === 'L2')
    .map((obs) => ({ obs, score: scoreObservationForSessionContext(obs, projectTokens) }))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return new Date(b.obs.createdAt).getTime() - new Date(a.obs.createdAt).getTime();
    });

  // Per-entity cap: only when multiple distinct entities are present.
  // Prevents one workstream from monopolizing session context.
  // When all candidates belong to a single entity, skip the cap — no pollution risk.
  const distinctL2Entities = new Set(l2Scored.map(({ obs }) => obs.entityName).filter(Boolean)).size;
  const l2Obs = (distinctL2Entities > 1
    ? (() => {
        const entityCount = new Map<string, number>();
        const ENTITY_CAP = 3;
        return l2Scored.filter(({ obs }) => {
          const key = obs.entityName ?? '';
          const count = entityCount.get(key) ?? 0;
          if (count >= ENTITY_CAP) return false;
          entityCount.set(key, count + 1);
          return true;
        });
      })()
    : l2Scored
  ).slice(0, 5).map(({ obs }) => obs);

  // L1: recent hook activity signals (titles only, most recent first)
  const l1HookObs = projectObs
    .filter((obs) => isEligibleForAutomaticDelivery(obs) && classifyLayer(obs) === 'L1')
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, 3);

  // L3: git-ingest evidence count (pointer only, not injected)
  const l3GitCount = projectObs.filter((obs) => classifyLayer(obs) === 'L3').length;
  const totalHookCount = projectObs
    .filter((obs) => isEligibleForAutomaticDelivery(obs) && classifyLayer(obs) === 'L1')
    .length;

  // Active entities: unique entity names from top-scored L2 memories.
  // Surfaced in L1 Routing as next-hop search guidance — not working context.
  // Capped at 5, derived from the same l2Obs already scored above.
  const activeEntities = [
    ...new Set(l2Obs.map((o) => o.entityName).filter((n): n is string => !!n && n.trim().length > 0)),
  ].slice(0, 5);

  // ── L1 Routing ─────────────────────────────────────────────────────
  // L1 Routing requires actual L1/L3 signals (hooks or git evidence).
  // Active entities enrich the section when it is shown but do not open it alone.
  const hasL1Content = l1HookObs.length > 0 || l3GitCount > 0;
  if (hasL1Content) {
    // Graph relations do not yet carry observation visibility metadata, so an
    // agent-facing reader must not use them as an indirect disclosure channel.
    // Trusted maintenance paths retain the existing routing hint.
    let graphNeighbors: string[] = [];
    if (!reader && activeEntities.length > 0) {
      try {
        const graphMgr = new KnowledgeGraphManager(projectDir, projectId);
        await graphMgr.init();
        const { relations } = await graphMgr.readGraph();
        const activeSet = new Set(activeEntities.map((n) => n.toLowerCase()));
        const neighborSet = new Set<string>();
        for (const rel of relations) {
          const fromLower = rel.from.toLowerCase();
          const toLower = rel.to.toLowerCase();
          if (activeSet.has(fromLower) && !activeSet.has(toLower)) neighborSet.add(rel.to);
          if (activeSet.has(toLower) && !activeSet.has(fromLower)) neighborSet.add(rel.from);
        }
        graphNeighbors = [...neighborSet].slice(0, 5);
      } catch {
        // Graph unavailable or empty — silently skip
      }
    }

    lines.push('## L1 Routing');
    lines.push('*Recent activity signals and search guidance for this session.*');

    if (l1HookObs.length > 0) {
      for (const obs of l1HookObs) {
        lines.push(`[HOOK] ${redactCredentials(obs.title)}`);
      }
      lines.push('');
    }

    const hints: string[] = [];
    if (activeEntities.length > 0) {
      hints.push(`Active entities: ${activeEntities.join(', ')}`);
    }
    if (graphNeighbors.length > 0) {
      hints.push(`Graph neighbors: ${graphNeighbors.join(', ')}`);
    }
    if (l3GitCount > 0) {
      hints.push(`${l3GitCount} git-memory item(s) available — search \`what-changed\` or by entity/commit`);
    }
    if (totalHookCount > 0) {
      hints.push(`${totalHookCount} hook trace(s) available — use \`memorix_timeline\` for activity expansion`);
    }
    for (const hint of hints) {
      lines.push(`[TIP] ${hint}`);
    }
    lines.push('');
  }

  // ── L2 Recent Handoff ──────────────────────────────────────────────
  if (projectSessions.length > 0) {
    // Walk back to find the most recent session with a real summary.
    let handoff = projectSessions[0];
    for (const s of projectSessions) {
      if (s.summary && s.summary !== '(session ended implicitly by new session start)') {
        handoff = s;
        break;
      }
    }
    lines.push('## Recent Handoff');
    lines.push('*Last session with a recorded summary — pick up where it left off.*');
    if (handoff.agent) {
      lines.push(`Agent: ${handoff.agent}`);
    }
    lines.push(`Ended: ${handoff.endedAt || handoff.startedAt}`);
    if (handoff.summary && handoff.summary !== '(session ended implicitly by new session start)') {
      lines.push('', redactCredentials(handoff.summary));
    }
    lines.push('');
  }

  // ── L2 Key Project Memories ────────────────────────────────────────
  if (l2Obs.length > 0) {
    lines.push('## Key Project Memories');
    lines.push('*Durable working context — explicit decisions, gotchas, and discoveries.*');
    for (const obs of l2Obs) {
      // Same labels as memorix_search and the hooks; a local copy had
      // gotcha as [DISCOVERY] and decision/why-it-exists swapped.
      const emoji = OBSERVATION_ICONS[obs.type] ?? '[PIN]';
      const fact = obs.facts?.[0] ? ` — ${redactCredentials(obs.facts[0])}` : '';
      lines.push(`${emoji} ${redactCredentials(obs.title)}${fact}`);
    }
    lines.push('');
  }

  // ── Session History ────────────────────────────────────────────────
  if (projectSessions.length > 1) {
    lines.push(`## Recent Session History (last ${projectSessions.length})`);
    lines.push('*Chronological session log — for orientation, not action.*');
    for (const session of projectSessions) {
      const date = (session.endedAt || session.startedAt).slice(0, 10);
      const agent = session.agent ? ` [${session.agent}]` : '';
      const rawSummary = session.summary && session.summary !== '(session ended implicitly by new session start)'
        ? session.summary : null;
      const summary = rawSummary
        ? ` — ${redactCredentials(rawSummary.split('\n')[0].replace(/^#+\s*/, '')).slice(0, 80)}`
        : '';
      lines.push(`- ${date}${agent}${summary}`);
    }
    lines.push('');
  }

  // ── L3 Evidence Hints ─────────────────────────────────────────────
  const l3Lines: string[] = [];
  if (l3GitCount > 0) {
    l3Lines.push(`[PIN] ${l3GitCount} git-memory item(s) — use \`memorix_search\` to retrieve repository evidence`);
  }
  if (totalHookCount > 0) {
    l3Lines.push(`[HOOK] ${totalHookCount} hook trace(s) — use \`memorix_timeline\` for full activity expansion`);
  }
  if (l3Lines.length > 0) {
    lines.push('## L3 Evidence');
    lines.push('*Deeper context available on demand — kept out of working context to stay compact.*');
    for (const l of l3Lines) {
      lines.push(l);
    }
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * List all sessions for a project.
 */
export async function listSessions(
  projectDir: string,
  projectId?: string,
): Promise<Session[]> {
  const sessionStore = getSessionStore();
  if (projectId) {
    const aliasSet = await resolveProjectIds(projectId);
    return loadAliasSessions(aliasSet);
  }
  return sessionStore.loadAll();
}

/**
 * Get the currently active session for a project (if any).
 */
export async function getActiveSession(
  projectDir: string,
  projectId: string,
): Promise<Session | null> {
  const aliasSet = await resolveProjectIds(projectId);
  const sessions = await loadAliasActiveSessions(aliasSet);
  return sessions
    .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime())[0]
    ?? null;
}
