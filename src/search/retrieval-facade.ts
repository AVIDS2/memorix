import { createRetrievalFacade } from '../core/retrieval-facade.js';
import { applyBiTemporalValidity, applyRetrievalFeedback } from '../core/retrieval-policy.js';
import { MemoryFeedbackStore } from '../memory/feedback.js';
import { getObservationStoreDataDir } from '../store/obs-store.js';
import { searchObservationsDetailed } from '../store/orama-store.js';

export const retrievalFacade = createRetrievalFacade(async (plan) => {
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
      selected = applyRetrievalFeedback(validExecution, feedback.weights(plan.projectId, 'observation'), plan.status);
    } catch {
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
