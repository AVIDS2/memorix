// One compiled module graph for the bundled agent. Direct and transitive
// imports must share the same SQLite store and in-memory search index.
export const modules: Record<string, () => Promise<unknown>> = {
  'compact/engine.js': () => import('../compact/engine.js'),
  'compact/token-budget.js': () => import('../compact/token-budget.js'),
  'config.js': () => import('../config.js'),
  'config/resolved-config.js': () => import('../config/resolved-config.js'),
  'core/retrieval-policy.js': () => import('../core/retrieval-policy.js'),
  'hooks/handler.js': () => import('../hooks/handler.js'),
  'llm/provider.js': () => import('../llm/provider.js'),
  'memory/compaction.js': () => import('../memory/compaction.js'),
  'memory/feedback.js': () => import('../memory/feedback.js'),
  'memory/graph-context.js': () => import('../memory/graph-context.js'),
  'memory/observations.js': () => import('../memory/observations.js'),
  'memory/retention.js': () => import('../memory/retention.js'),
  'memory/secret-filter.js': () => import('../memory/secret-filter.js'),
  'project/aliases.js': () => import('../project/aliases.js'),
  'project/detector.js': () => import('../project/detector.js'),
  'store/mini-skill-store.js': () => import('../store/mini-skill-store.js'),
  'store/obs-store.js': () => import('../store/obs-store.js'),
  'store/orama-store.js': () => import('../store/orama-store.js'),
  'store/persistence.js': () => import('../store/persistence.js'),
  'store/session-store.js': () => import('../store/session-store.js'),
};
