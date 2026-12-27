import { createRetrievalFacade } from '../core/retrieval-facade.js';
import { applyBiTemporalValidity, applyRetrievalFeedback, applyTokenBudget } from '../core/retrieval-policy.js';
import { automaticRecallMatcher, pickGitHistory } from './automatic-recall.js';
import type { Observation } from '../types.js';
import { MemoryFeedbackStore } from '../memory/feedback.js';
import { getObservationStoreDataDir } from '../store/obs-store.js';
import { searchObservationsDetailed } from '../store/orama-store.js';

export const retrievalFacade = createRetrievalFacade(async (plan) => {
  if (plan.automaticRecall && !plan.projectId) throw new Error('Automatic recall requires a project.');
  // Reserve a bounded set of alternatives before feedback and scope checks.
  // Charge the delivery budget only to rows that may actually be shown.
  const result = await searchObservationsDetailed(plan.automaticRecall ? {
    ...plan, limit: Math.max(plan.limit, Math.min(32, Math.max(12, plan.limit * 4))), maxTokens: 0,
  } : plan);
  const baseExecution = {
    entries: result.entries,
    receipt: result.diagnostics,
    views: result.derivedViews,
  };
  const validExecution = applyBiTemporalValidity(baseExecution, {
    status: plan.status,
    asOf: plan.asOf,
    includeExpired: plan.includeExpired,
  });
  let selected;
  if (!plan.projectId || validExecution.entries.length === 0) {
    selected = { ...validExecution, receipt: { ...validExecution.receipt, omittedByFeedback: 0 } };
  } else {
    try {
      const feedback = new MemoryFeedbackStore();
      await feedback.init(getObservationStoreDataDir());
      const ids = validExecution.entries.map(entry => String(entry.id));
      const weights = feedback.observationWeights(plan.projectId, ids);
      selected = applyRetrievalFeedback(validExecution, weights, plan.status);
      if (plan.automaticRecall) {
        const projectId = plan.projectId;
        const matches = automaticRecallMatcher(plan.query);
        let held = 0;
        let irrelevant = 0;
        const commits = new Map<string, Observation>();
        const matched = selected.entries.filter(entry => {
          plan.signal?.throwIfAborted();
          const row = entry.projectId === projectId && (!entry.documentType || entry.documentType === 'observation')
            && feedback.currentProjectObservation(projectId, String(entry.id), plan.recallRoot);
          if (!row || row.title !== entry.title) {
            held++;
            return false;
          }
          if (!matches(row)) {
            irrelevant++;
            return false;
          }
          if (row.source === 'git') commits.set(String(entry.id), row);
          return true;
        });
        const lead = pickGitHistory(plan.query, [...commits.values()]);
        const eligible = matched.filter(entry => !commits.has(String(entry.id)) || commits.get(String(entry.id)) === lead);
        irrelevant += matched.length - eligible.length;
        const limited = eligible.slice(0, plan.limit);
        const entries = plan.maxTokens > 0 ? applyTokenBudget(limited, plan.maxTokens) : limited;
        selected = { ...selected, entries, receipt: {
          ...selected.receipt, selectedCount: entries.length,
          omittedCount: selected.receipt.candidateCount - entries.length,
          omittedByFeedback: (selected.receipt.omittedByFeedback ?? 0) + held,
          omittedByRelevance: irrelevant,
          omittedByLimit: eligible.length - limited.length,
          omittedByTokenBudget: limited.length - entries.length,
        } };
      }
    } catch (error) {
      // The optional Pi extension skips injection on policy failure.
      if (plan.automaticRecall) throw error;
      selected = {
        ...validExecution,
        receipt: {
          ...validExecution.receipt,
          omittedByFeedback: 0,
          degradedReasons: [
            ...(validExecution.receipt.degradedReasons ?? []),
            'feedback state unavailable',
          ],
        },
      };
    }
  }
  result.recordAccess?.(selected.entries);
  return selected;
});
