import { randomUUID } from 'node:crypto';
import { sanitizeCredentials } from '../memory/secret-filter.js';
import { MemoryFeedbackStore } from '../memory/feedback.js';
import { applicableVerifications, conditionDigest, latestVerifications, verificationBinding } from './continuity-verification.js';
import { getDatabase } from '../store/sqlite-db.js';

export const TASK_CONTINUITY_EVENT_KINDS = [
  'task',
  'requirement',
  'decision',
  'verification',
  'risk',
  'outcome',
] as const;

export type TaskContinuityEventKind = typeof TASK_CONTINUITY_EVENT_KINDS[number];
export const VERIFICATION_STATUSES = ['pending', 'attempted', 'passed', 'failed', 'skipped', 'environment-blocked'] as const;
export type TaskContinuityVerificationStatus = typeof VERIFICATION_STATUSES[number];
export type TaskContinuityOutcomeStatus = 'completed' | 'blocked' | 'abandoned';
export type TaskContinuityStatus = 'open' | TaskContinuityOutcomeStatus;
export type TaskContinuityOutcomeState = 'validated' | 'validated-with-risks' | 'at-risk' | 'in-progress' | 'unverified';

export interface TaskContinuityEvent {
  id: string;
  projectId: string;
  taskId: string;
  task: string;
  kind: TaskContinuityEventKind;
  content: string;
  status?: TaskContinuityVerificationStatus | TaskContinuityOutcomeStatus;
  sourceRef?: string;
  evidenceRefs: string[];
  actor?: string;
  at: string;
  eventKey?: string;
  itemKey?: string;
  supersedesId?: string;
  conditionHash?: string;
  sourceBinding?: string;
}

export interface TaskContinuityVerification {
  id?: string;
  eventId?: string;
  conditionHash?: string;
  sourceBinding?: string;
  recoveredFrom?: string;
  content: string;
  status: TaskContinuityVerificationStatus;
  sourceRef?: string;
  evidenceRefs: string[];
}

export interface TaskContinuityLedger {
  taskId: string;
  projectId: string;
  task: string;
  status: TaskContinuityStatus;
  requirements: string[];
  decisions: string[];
  verification: TaskContinuityVerification[];
  risks: string[];
  outcomes: string[];
  outcome: TaskContinuityOutcomeProjection;
  updatedAt: string;
  events: TaskContinuityEvent[];
}

export interface TaskContinuityOutcomeProjection {
  state: TaskContinuityOutcomeState;
  score: number;
  verification: {
    passed: number;
    failed: number;
    pending: number;
    skipped: number;
    attempted: number;
    environmentBlocked: number;
  };
  reasons: string[];
}

const MAX_TEXT_LENGTH = 2_000;
const MAX_TASK_LENGTH = 1_000;
const MAX_LIST_ITEMS = 8;
const MAX_EVIDENCE_REFS = 8;
const MAX_EVENTS_PER_TASK = 200;

function clean(value: string, maxLength = MAX_TEXT_LENGTH): string {
  return sanitizeCredentials(value).replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function cleanList(values: string[] | undefined, maxLength = MAX_TEXT_LENGTH): string[] {
  return [...new Set((values ?? []).map(value => clean(value, maxLength)).filter(Boolean))].slice(0, MAX_LIST_ITEMS);
}

function parseRefs(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed)
      ? cleanList(parsed.filter(item => typeof item === 'string'), 500).slice(0, MAX_EVIDENCE_REFS)
      : [];
  } catch {
    return [];
  }
}

export function evaluateTaskContinuity(ledger: Pick<
  TaskContinuityLedger,
  'status' | 'verification' | 'outcomes' | 'risks'
>): TaskContinuityOutcomeProjection {
  const verification = {
    passed: ledger.verification.filter(item => item.status === 'passed').length,
    failed: ledger.verification.filter(item => item.status === 'failed').length,
    pending: ledger.verification.filter(item => item.status === 'pending').length,
    attempted: ledger.verification.filter(item => item.status === 'attempted').length,
    environmentBlocked: ledger.verification.filter(item => item.status === 'environment-blocked').length,
    skipped: ledger.verification.filter(item => item.status === 'skipped').length,
  };
  const reasons: string[] = [];
  if (verification.failed > 0) reasons.push('verification-failed');
  if (verification.pending > 0) reasons.push('verification-pending');
  if (verification.attempted > 0) reasons.push('verification-attempted');
  if (verification.environmentBlocked > 0) reasons.push('environment-blocked');
  if (ledger.risks.length > 0) reasons.push('open-risks');
  if (ledger.status === 'blocked') reasons.push('task-blocked');
  if (ledger.status === 'abandoned') reasons.push('task-abandoned');

  if (ledger.status === 'blocked' || ledger.status === 'abandoned' || verification.failed > 0) {
    return {
      state: 'at-risk',
      score: verification.passed > verification.failed ? 0.55 : 0.2,
      verification,
      reasons,
    };
  }
  const allPassed = verification.passed > 0 && verification.passed === ledger.verification.length;
  if (ledger.status === 'completed') {
    if (allPassed) {
      return {
        state: ledger.risks.length > 0 ? 'validated-with-risks' : 'validated',
        score: ledger.risks.length > 0 ? 0.8 : 1,
        verification,
        reasons: reasons.length > 0 ? reasons : ['verification-passed'],
      };
    }
    return {
      state: 'unverified',
      score: 0.4,
      verification,
      reasons: reasons.length > 0 ? reasons : ['no-passing-verification'],
    };
  }
  return {
    state: 'in-progress',
    score: allPassed ? 0.75 : 0.5,
    verification,
    reasons: reasons.length > 0 ? reasons : ['task-open'],
  };
}

function rowToEvent(row: any): TaskContinuityEvent {
  const status = row.item_status ? String(row.item_status) : undefined;
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    taskId: String(row.task_id),
    task: clean(String(row.task), MAX_TASK_LENGTH),
    kind: row.kind as TaskContinuityEventKind,
    content: clean(String(row.content)),
    ...(status ? { status: status as TaskContinuityEvent['status'] } : {}),
    ...(row.source_ref ? { sourceRef: clean(String(row.source_ref), 500) } : {}),
    evidenceRefs: parseRefs(row.evidence_json),
    ...(row.actor ? { actor: clean(String(row.actor), 200) } : {}),
    at: String(row.created_at),
    ...(row.event_key ? { eventKey: clean(String(row.event_key), 200) } : {}),
    ...(row.item_key ? { itemKey: clean(String(row.item_key), 120) } : {}),
    ...(row.condition_hash ? { conditionHash: String(row.condition_hash) } : {}),
    ...(row.source_binding ? { sourceBinding: String(row.source_binding) } : {}),
    ...(row.supersedes_id ? { supersedesId: clean(String(row.supersedes_id), 120) } : {}),
  };
}

export class TaskContinuityStore {
  private db: any = null;
  private readonly feedback = new MemoryFeedbackStore();

  async init(dataDir: string): Promise<void> {
    this.db = getDatabase(dataDir);
    await this.feedback.init(dataDir);
  }

  private requireDb(): any {
    if (!this.db) throw new Error('TaskContinuityStore is not initialized.');
    return this.db;
  }

  private insert(input: {
    projectId: string;
    taskId: string;
    task: string;
    kind: TaskContinuityEventKind;
    content: string;
    status?: string;
    sourceRef?: string;
    evidenceRefs?: string[];
    actor?: string;
    at?: string;
    eventKey?: string;
    itemKey?: string;
    conditionHash?: string;
    root?: string;
  }): TaskContinuityEvent {
    const db = this.requireDb();
    const projectId = clean(input.projectId, 500);
    const taskId = clean(input.taskId, 120);
    const eventKey = input.eventKey ? clean(input.eventKey, 200) : undefined;
    const itemKey = input.itemKey ? clean(input.itemKey, 120) || undefined : undefined;
    if (eventKey) {
      const existing = db.prepare(
        'SELECT * FROM task_continuity_events WHERE project_id = ? AND task_id = ? AND event_key = ?',
      ).get(projectId, taskId, eventKey);
      if (existing) {
        const prior = rowToEvent(existing);
        if (prior.kind !== input.kind || prior.itemKey !== itemKey || prior.conditionHash !== input.conditionHash) {
          throw new Error('Idempotency key is already bound to a different operation or conditions.');
        }
        return prior;
      }
    }
    const previous = input.kind === 'verification' && itemKey && db.prepare(`
      SELECT * FROM task_continuity_events WHERE project_id = ? AND task_id = ?
        AND kind = 'verification' AND item_key = ? AND condition_hash IS ?
      ORDER BY created_at DESC, rowid DESC LIMIT 1
    `).get(projectId, taskId, itemKey, input.conditionHash ?? null);
    const event: TaskContinuityEvent = {
      id: randomUUID(),
      projectId,
      taskId,
      task: clean(input.task, MAX_TASK_LENGTH),
      kind: input.kind,
      content: clean(input.content),
      ...(input.status ? { status: input.status as TaskContinuityEvent['status'] } : {}),
      ...(input.sourceRef ? { sourceRef: clean(input.sourceRef, 500) } : {}),
      evidenceRefs: cleanList(input.evidenceRefs, 500).slice(0, MAX_EVIDENCE_REFS),
      ...(input.actor ? { actor: clean(input.actor, 200) } : {}),
      at: input.at ?? new Date().toISOString(),
      ...(eventKey ? { eventKey } : {}),
      ...(itemKey ? { itemKey } : {}),
      ...(previous ? { supersedesId: String(previous.id) } : {}),
      ...(input.conditionHash ? { conditionHash: input.conditionHash } : {}),
    };
    if (event.kind === 'verification') {
      const binding = verificationBinding(db, this.feedback, projectId, input.root, [event.sourceRef, ...event.evidenceRefs]);
      if (binding) event.sourceBinding = binding;
      // Two hosts may report the same source. Explicit attempts retain their own retry keys.
      if (previous && event.sourceRef && !eventKey && !input.at) {
        const prior = rowToEvent(previous);
        if (prior.sourceRef === event.sourceRef && prior.sourceBinding === event.sourceBinding
          && prior.status === event.status && prior.content === event.content
          && JSON.stringify(prior.evidenceRefs) === JSON.stringify(event.evidenceRefs)) return prior;
      }
    }
    const existingCount = db.prepare(
      'SELECT COUNT(*) AS count FROM task_continuity_events WHERE project_id = ? AND task_id = ?',
    ).get(projectId, taskId) as { count?: number };
    if (Number(existingCount?.count ?? 0) >= MAX_EVENTS_PER_TASK) {
      throw new Error('Task continuity ledger reached its 200-event limit.');
    }
    db.prepare(`
      INSERT INTO task_continuity_events (
        id, project_id, task_id, task, kind, content, item_status,
        source_ref, evidence_json, actor, created_at, event_key, item_key, supersedes_id,
        condition_hash, source_binding
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      event.id,
      event.projectId,
      event.taskId,
      event.task,
      event.kind,
      event.content,
      event.status ?? null,
      event.sourceRef ?? null,
      JSON.stringify(event.evidenceRefs),
      event.actor ?? null,
      event.at,
      event.eventKey ?? null,
      event.itemKey ?? null,
      event.supersedesId ?? null,
      event.conditionHash ?? null,
      event.sourceBinding ?? null,
    );
    return event;
  }

  start(input: {
    projectId: string;
    task: string;
    taskId?: string;
    requirements?: string[];
    actor?: string;
    idempotencyKey?: string;
  }): { taskId: string; ledger: TaskContinuityLedger } {
    const task = clean(input.task, MAX_TASK_LENGTH);
    if (!task) throw new Error('A non-empty task is required.');
    const idempotencyKey = input.idempotencyKey ? clean(input.idempotencyKey, 200) : undefined;
    const taskId = clean(input.taskId ?? idempotencyKey ?? '', 120) || randomUUID();
    const requirements = cleanList(input.requirements);
    const eventKey = idempotencyKey ? clean('start:' + idempotencyKey, 200) : undefined;
    const db = this.requireDb();
    const transaction = db.transaction(() => {
      if (eventKey && db.prepare(`
        SELECT 1 FROM task_continuity_events
        WHERE project_id = ? AND task_id = ? AND event_key = ? AND kind = 'task'
      `).get(clean(input.projectId, 500), taskId, eventKey)) return;
      this.insert({
        projectId: input.projectId,
        taskId,
        task,
        kind: 'task',
        content: task,
        status: 'open',
        actor: input.actor,
        ...(eventKey ? { eventKey } : {}),
      });
      for (const requirement of requirements) {
        this.insert({
          projectId: input.projectId,
          taskId,
          task,
          kind: 'requirement',
          content: requirement,
          actor: input.actor,
        });
      }
    });
    transaction.immediate();
    return { taskId, ledger: this.get(input.projectId, taskId)! };
  }

  record(input: {
    projectId: string;
    taskId: string;
    kind: Exclude<TaskContinuityEventKind, 'task' | 'outcome'>;
    content: string;
    verificationStatus?: TaskContinuityVerificationStatus;
    sourceRef?: string;
    evidenceRefs?: string[];
    actor?: string;
    at?: string;
    verificationId?: string;
    conditions?: string;
    root?: string;
    idempotencyKey?: string;
  }): { event: TaskContinuityEvent; ledger: TaskContinuityLedger } {
    const projectId = clean(input.projectId, 500);
    const taskId = clean(input.taskId, 120);
    if (input.conditions !== undefined && (input.kind !== 'verification' || !input.verificationId?.trim())) {
      throw new Error('Conditions require a verification with a stable verificationId.');
    }
    const existing = this.get(projectId, taskId);
    if (!existing) throw new Error('Task continuity ledger not found: ' + taskId);
    const transaction = this.requireDb().transaction(() => this.insert({
      projectId,
      taskId,
      task: existing.task,
      kind: input.kind,
      content: input.content,
      ...(input.kind === 'verification' && input.verificationStatus
        ? { status: input.verificationStatus }
        : {}),
      sourceRef: input.sourceRef,
      evidenceRefs: input.evidenceRefs,
      actor: input.actor,
      at: input.at,
      ...(input.idempotencyKey ? { eventKey: input.idempotencyKey } : {}),
      root: input.root,
      conditionHash: conditionDigest(input.conditions),
      ...(input.verificationId ? { itemKey: input.verificationId } : {}),
    }));
    const event = transaction.immediate();
    return { event, ledger: this.get(projectId, taskId)! };
  }

  close(input: {
    projectId: string;
    taskId: string;
    status: TaskContinuityOutcomeStatus;
    content: string;
    sourceRef?: string;
    evidenceRefs?: string[];
    actor?: string;
    at?: string;
    idempotencyKey?: string;
  }): { event: TaskContinuityEvent; ledger: TaskContinuityLedger } {
    const projectId = clean(input.projectId, 500);
    const taskId = clean(input.taskId, 120);
    const existing = this.get(projectId, taskId);
    if (!existing) throw new Error('Task continuity ledger not found: ' + taskId);
    const transaction = this.requireDb().transaction(() => this.insert({
      projectId,
      taskId,
      task: existing.task,
      kind: 'outcome',
      content: input.content,
      status: input.status,
      sourceRef: input.sourceRef,
      evidenceRefs: input.evidenceRefs,
      actor: input.actor,
      at: input.at,
      ...(input.idempotencyKey ? { eventKey: input.idempotencyKey } : {}),
    }));
    const event = transaction.immediate();
    return { event, ledger: this.get(projectId, taskId)! };
  }

  get(projectId: string, taskId: string): TaskContinuityLedger | undefined {
    const normalizedProjectId = clean(projectId, 500);
    const normalizedTaskId = clean(taskId, 120);
    const rows = this.requireDb().prepare(`
      SELECT * FROM task_continuity_events
      WHERE project_id = ? AND task_id = ?
      ORDER BY created_at ASC, rowid ASC
    `).all(normalizedProjectId, normalizedTaskId);
    if (rows.length === 0) return undefined;
    return aggregate(rows.map(rowToEvent));
  }

  /** Deliver only applicable checks. Full event history belongs to explicit inspection. */
  forContext(projectId: string, taskId: string, options: { root: string; conditions?: string }) {
    const ledger = this.get(projectId, taskId);
    if (!ledger) return;
    const verification = applicableVerifications(ledger.verification, options.conditions, refs =>
      verificationBinding(this.requireDb(), this.feedback, projectId, options.root, refs));
    const view = { ...ledger, verification, events: [] };
    return { ...view, outcome: evaluateTaskContinuity(view) };
  }

  list(projectId: string, limit = 20): TaskContinuityLedger[] {
    const rows = this.requireDb().prepare(`
      SELECT task_id
      FROM task_continuity_events
      WHERE project_id = ?
      GROUP BY task_id
      ORDER BY MAX(created_at) DESC
      LIMIT ?
    `).all(projectId, Math.min(100, Math.max(1, Math.floor(limit))));
    return rows
      .map((row: any) => this.get(projectId, String(row.task_id)))
      .filter((ledger: TaskContinuityLedger | undefined): ledger is TaskContinuityLedger => Boolean(ledger));
  }
}

function aggregate(events: TaskContinuityEvent[]): TaskContinuityLedger {
  const first = events.find(event => event.kind === 'task') ?? events[0];
  const latestOutcome = [...events].reverse().find(event => event.kind === 'outcome');
  const ledger = {
    taskId: first.taskId,
    projectId: first.projectId,
    task: first.task,
    status: (latestOutcome?.status as TaskContinuityStatus | undefined) ?? 'open',
    requirements: events.filter(event => event.kind === 'requirement').map(event => event.content),
    decisions: events.filter(event => event.kind === 'decision').map(event => event.content),
    verification: latestVerifications(events),
    risks: events.filter(event => event.kind === 'risk').map(event => event.content),
    outcomes: events.filter(event => event.kind === 'outcome').map(event => event.content),
    updatedAt: events[events.length - 1].at,
    events,
  };
  return { ...ledger, outcome: evaluateTaskContinuity(ledger) };
}
