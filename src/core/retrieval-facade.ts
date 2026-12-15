import type { IndexEntry, SearchOptions } from '../types.js';
import { createRetrievalPlan, type RetrievalPlan, type RetrievalReceipt } from './retrieval-contracts.js';

export interface RetrievalExecution<Views> {
  entries: IndexEntry[];
  receipt: RetrievalReceipt;
  views: Views;
}

export type RetrievalPolicy<Views> = (
  execution: RetrievalExecution<Views>,
  plan: RetrievalPlan,
) => RetrievalExecution<Views> | Promise<RetrievalExecution<Views>>;

export function createRetrievalFacade<Views>(
  run: (plan: RetrievalPlan) => Promise<RetrievalExecution<Views>>,
  policies: readonly RetrievalPolicy<Views>[] = [],
): { search(options: SearchOptions): Promise<RetrievalExecution<Views>> } {
  return {
    async search(options) {
      const plan = createRetrievalPlan(options);
      let execution = await run(plan);
      for (const policy of policies) {
        execution = await policy(execution, plan);
      }
      return execution;
    },
  };
}
