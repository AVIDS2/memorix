import { createRetrievalFacade } from '../core/retrieval-facade.js';
import { applyBiTemporalValidity, applyRetrievalFeedback } from '../core/retrieval-policy.js';
import { MemoryFeedbackStore } from '../memory/feedback.js';
import { getObservationStoreDataDir } from '../store/obs-store.js';
import { searchObservationsDetailed } from '../store/orama-store.js';

export const retrievalFacade = createRetrievalFacade(async (plan) => {
  if (plan.automaticRecall && !plan.projectId) throw new Error('Automatic recall requires a project.');
  const result = await searchObservationsDetailed(plan);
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
        const entries = selected.entries.filter(entry =>
          entry.projectId === projectId && (!entry.documentType || entry.documentType === 'observation')
          && entry.feedbackStatus !== 'archived' && !feedback.recallHold(projectId, String(entry.id), plan.recallRoot));
        const omitted = selected.entries.length - entries.length;
        selected = { ...selected, entries, receipt: {
          ...selected.receipt, selectedCount: entries.length,
          omittedCount: selected.receipt.omittedCount + omitted,
          omittedByFeedback: (selected.receipt.omittedByFeedback ?? 0) + omitted,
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
