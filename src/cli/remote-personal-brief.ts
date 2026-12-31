import { resolveTaskLens } from '../codegraph/task-lens.js';
import { countTextTokens } from '../compact/token-budget.js';
import { buildBoundedContextReceipt } from '../knowledge/context-receipt.js';
import { renderTaskWorksetPrompt, type TaskWorkset } from '../knowledge/workset.js';
import type { PersonalResult } from '../remote/personal-contract.js';

/** Render authorized selections only. Never read local project facts to fill an empty brief. */
export function renderPersonalBrief(
  page: Extract<PersonalResult, { action: 'context' }>, elapsedMs: number,
) {
  const { task, selection: { items, diagnostics } } = page;
  const durableMemory: TaskWorkset['durableMemory'] = items.map(item => ({
    id: item.id, kind: item.kind, scope: item.scope, state: item.state,
    quality: item.state === 'approved' ? 'verified' : 'probationary', title: item.title, summary: item.summary,
    evidenceRefs: [], reason: item.reason,
  }));
  const base = {
    version: '1.3' as const, task, lens: resolveTaskLens(task).id,
    currentFacts: ['Remote personal preferences only. Check conditions against the full user task.'],
    startHere: [], reliableMemory: [], cautionMemory: [], hiddenCautionMemoryCount: 0,
    claims: [], pages: [], durableMemory, workflows: [], cautions: [], verification: [], evidenceIds: [], provenance: {},
  };
  const maxTokens = 1024;
  const rendered = renderTaskWorksetPrompt({
    ...base, task: countTextTokens(task) > 34 ? 'See the complete user task and its exceptions.' : task,
    budget: { maxTokens },
  });
  const ids = new Set(rendered.selected.filter(entry => entry.kind === 'durable-memory').map(entry => entry.id));
  const included = items.filter(item => ids.has('durable:' + item.id));
  const referenceOnly = included.filter(item => item.referenceOnly).length;
  const omitted = items.length - included.length;
  const budget = { maxTokens, tokenCount: rendered.tokenCount, omitted: rendered.omitted };
  const receipt: TaskWorkset['receipt'] = {
    version: '1.3', target: 'project-context', elapsedMs,
    budget: { maxTokens, tokenCount: budget.tokenCount },
    retrieval: {
      mode: 'lexical', fallbackUsed: false, candidateCount: diagnostics.lexical, selectedCount: included.length,
      omittedCount: diagnostics.truncated + omitted,
      durable: { ...diagnostics, delivered: included.length - referenceOnly },
    },
    selected: rendered.selected, omitted: [
      ...(diagnostics.truncated ? [{ kind: 'durable-memory' as const, reason: 'unavailable' as const, count: diagnostics.truncated }] : []),
      ...(omitted ? [{ kind: 'durable-memory' as const, reason: 'token-budget' as const, count: omitted }] : []),
    ], scheduledActions: [],
  };
  const workset: TaskWorkset = {
    ...base, durableMemory: durableMemory.filter(item => ids.has('durable:' + item.id)),
    evidenceIds: included.map(item => 'durable:' + item.id), budget, receipt, prompt: rendered.prompt,
  };
  return {
    ...buildBoundedContextReceipt({ workset }),
    projectId: page.projectId, remote: { mode: 'personal', readOnly: true, personal: page.personal, referenceOnly },
    code: { selected: 'unavailable', quality: 'unavailable', externalState: 'unavailable' },
  };
}
