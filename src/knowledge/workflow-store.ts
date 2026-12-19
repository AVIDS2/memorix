import { randomUUID } from 'node:crypto';
import { sanitizeCredentials, redactCredentials } from '../memory/secret-filter.js';
import { sourceDigest } from '../store/source-policy.js';
import { conditionDigest } from './continuity-verification.js';
import { getDatabase } from '../store/sqlite-db.js';
import type {
  WorkflowRun,
  WorkflowRunInput,
  WorkflowRunContext,
  WorkflowRunOutcome,
  WorkflowSpec,
  WorkflowVerificationVerdict,
} from './workflow-types.js';

function verificationScope(workflow: WorkflowSpec | undefined, context: WorkflowRunContext): string | null {
  const conditions = conditionDigest(context.conditions);
  const snapshot = context.startingSnapshotId?.trim();
  if (!conditions || !snapshot || !workflow?.sourceHash) return null;
  return sourceDigest(JSON.stringify([workflow.sourceHash, context.task.trim(), snapshot, conditions]));
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || !value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function rowToWorkflow(row: any): WorkflowSpec {
  return parseJson<WorkflowSpec>(row.specJson, {
    id: row.id,
    workspaceId: row.workspaceId,
    title: row.title,
    description: '',
    status: row.status,
    version: row.version,
    taskLenses: [],
    triggers: [],
    assumptions: [],
    requiredContext: [],
    guardrails: [],
    allowedTools: [],
    phases: [],
    verificationGates: [],
    claimIds: [],
    evidenceRefs: [],
    codeRefs: [],
    compatibleAgents: [],
    body: '',
    sourcePath: row.sourcePath,
    sourceHash: row.sourceHash,
    contentHash: row.contentHash,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

function rowToRun(row: any): WorkflowRun {
  return {
    id: row.id,
    workflowId: row.workflowId,
    projectId: row.projectId,
    task: redactCredentials(row.task),
    ...(optionalText(row.startingSnapshotId) ? { startingSnapshotId: row.startingSnapshotId } : {}),
    selectedEvidence: parseJson<string[]>(row.selectedEvidenceJson, []),
    phaseState: parseJson<WorkflowRun['phaseState']>(row.phaseStateJson, {}),
    outcome: row.outcome as WorkflowRunOutcome,
    verificationVerdict: row.verificationVerdict as WorkflowVerificationVerdict,
    ...(optionalText(row.failureReason) ? { failureReason: redactCredentials(row.failureReason) } : {}),
    startedAt: row.startedAt,
    ...(optionalText(row.completedAt) ? { completedAt: row.completedAt } : {}),
  };
}

export class WorkflowStore {
  private db: any = null;

  async init(dataDir: string): Promise<void> {
    this.db = getDatabase(dataDir);
  }

  upsertWorkflow(workflow: WorkflowSpec): WorkflowSpec {
    this.db.prepare(
      'INSERT INTO knowledge_workflows (id, workspaceId, sourcePath, title, status, version, sourceHash, contentHash, specJson, importedFrom, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(workspaceId, sourcePath) DO UPDATE SET id = excluded.id, title = excluded.title, status = excluded.status, version = excluded.version, sourceHash = excluded.sourceHash, contentHash = excluded.contentHash, specJson = excluded.specJson, importedFrom = excluded.importedFrom, updatedAt = excluded.updatedAt',
    ).run(
      workflow.id,
      workflow.workspaceId,
      workflow.sourcePath,
      workflow.title,
      workflow.status,
      workflow.version,
      workflow.sourceHash,
      workflow.contentHash,
      JSON.stringify(workflow),
      workflow.importedFrom ?? null,
      workflow.createdAt,
      workflow.updatedAt,
    );
    return this.getWorkflowByPath(workflow.workspaceId, workflow.sourcePath)!;
  }

  getWorkflow(id: string): WorkflowSpec | undefined {
    const row = this.db.prepare('SELECT * FROM knowledge_workflows WHERE id = ?').get(id);
    return row ? rowToWorkflow(row) : undefined;
  }

  getWorkflowByPath(workspaceId: string, sourcePath: string): WorkflowSpec | undefined {
    const row = this.db.prepare('SELECT * FROM knowledge_workflows WHERE workspaceId = ? AND sourcePath = ?').get(workspaceId, sourcePath);
    return row ? rowToWorkflow(row) : undefined;
  }

  listWorkflows(workspaceId: string, status?: WorkflowSpec['status']): WorkflowSpec[] {
    const rows = status
      ? this.db.prepare('SELECT * FROM knowledge_workflows WHERE workspaceId = ? AND status = ? ORDER BY title, id').all(workspaceId, status)
      : this.db.prepare('SELECT * FROM knowledge_workflows WHERE workspaceId = ? ORDER BY title, id').all(workspaceId);
    return rows.map(rowToWorkflow);
  }

  recordRun(input: WorkflowRunInput): WorkflowRun {
    const run: WorkflowRun = {
      id: randomUUID(),
      workflowId: input.workflowId,
      projectId: input.projectId,
      task: sanitizeCredentials(input.task.trim()),
      ...(input.startingSnapshotId ? { startingSnapshotId: input.startingSnapshotId } : {}),
      selectedEvidence: [...new Set(input.selectedEvidence ?? [])],
      phaseState: input.phaseState ?? {},
      outcome: input.outcome,
      verificationVerdict: input.verificationVerdict ?? (input.outcome === 'failed' ? 'failed' : 'not-run'),
      ...(input.failureReason?.trim() ? { failureReason: sanitizeCredentials(input.failureReason.trim()).slice(0, 1000) } : {}),
      startedAt: input.startedAt ?? new Date().toISOString(),
      ...(input.completedAt ? { completedAt: input.completedAt } : input.outcome !== 'in-progress' ? { completedAt: new Date().toISOString() } : {}),
    };
    this.db.prepare(
      'INSERT INTO knowledge_workflow_runs (id, workflowId, projectId, task, startingSnapshotId, selectedEvidenceJson, phaseStateJson, outcome, verificationVerdict, failureReason, startedAt, completedAt, verificationScope) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      run.id,
      run.workflowId,
      run.projectId,
      run.task,
      run.startingSnapshotId ?? null,
      JSON.stringify(run.selectedEvidence),
      JSON.stringify(run.phaseState),
      run.outcome,
      run.verificationVerdict,
      run.failureReason ?? null,
      run.startedAt,
      run.completedAt ?? null,
      verificationScope(this.getWorkflow(input.workflowId), input),
    );
    return this.getRun(run.id)!;
  }

  getRun(id: string): WorkflowRun | undefined {
    const row = this.db.prepare('SELECT * FROM knowledge_workflow_runs WHERE id = ?').get(id);
    return row ? rowToRun(row) : undefined;
  }

  listRuns(projectId: string, workflowId?: string, limit = 20): WorkflowRun[] {
    const boundedLimit = Math.max(1, Math.min(Math.floor(limit), 100));
    const rows = workflowId
      ? this.db.prepare('SELECT * FROM knowledge_workflow_runs WHERE projectId = ? AND workflowId = ? ORDER BY startedAt DESC LIMIT ?').all(projectId, workflowId, boundedLimit)
      : this.db.prepare('SELECT * FROM knowledge_workflow_runs WHERE projectId = ? ORDER BY startedAt DESC LIMIT ?').all(projectId, boundedLimit);
    return rows.map(rowToRun);
  }

  recentFailureCautions(projectId: string, workflow: WorkflowSpec, context: WorkflowRunContext): string[] {
    const scope = verificationScope(workflow, context);
    if (!scope) return [];
    const row = this.db.prepare(`
      SELECT id, outcome, verificationVerdict, failureReason FROM knowledge_workflow_runs
      WHERE projectId = ? AND workflowId = ? AND verificationScope = ?
        AND (outcome = 'failed' OR verificationVerdict = 'failed'
          OR (outcome = 'passed' AND verificationVerdict = 'passed'))
      ORDER BY startedAt DESC, rowid DESC LIMIT 1
    `).get(projectId, workflow.id, scope);
    if (!row || (row.outcome === 'passed' && row.verificationVerdict === 'passed')) return [];
    const reason = row.failureReason ? redactCredentials(row.failureReason).replace(/\s+/g, ' ').slice(0, 280)
      : 'Verification failed.';
    return ['Previous run failed: ' + reason + ' [workflow-run:' + row.id + ']'];
  }

  /** Preview-only history. Exceptions include recovered failures and are never copied into adapters. */
  review(projectId: string, workflow: WorkflowSpec) {
    const rows = (failuresOnly: boolean) => this.db.prepare(`
      SELECT id, outcome, verificationVerdict, startedAt, task, failureReason FROM knowledge_workflow_runs
      WHERE projectId = ? AND workflowId = ?
        ${failuresOnly ? "AND (outcome = 'failed' OR verificationVerdict = 'failed')" : ''}
      ORDER BY startedAt DESC, rowid DESC LIMIT ?
    `).all(projectId, workflow.id, failuresOnly ? 3 : 5).map((row: any) => ({
      sourceRef: 'workflow-run:' + row.id, outcome: row.outcome,
      verificationVerdict: row.verificationVerdict, startedAt: row.startedAt,
      task: redactCredentials(row.task).replace(/\s+/g, ' ').slice(0, 160),
      ...(failuresOnly && row.failureReason
        ? { reason: redactCredentials(row.failureReason).replace(/\s+/g, ' ').slice(0, 280) } : {}),
    }));
    return { recentRuns: rows(false), exceptions: rows(true) };
  }
}
