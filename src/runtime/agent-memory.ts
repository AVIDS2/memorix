/** Public in-process agent port. Only named operations cross this boundary.
 * Keep the lazy imports in one build entry so every operation shares state.
 */
export const version = 1 as const;

async function projectContext(cwd: string, requireGit = false) {
  const { detectProject } = await import('../project/detector.js');
  const { getProjectDataDir } = await import('../store/persistence.js');
  const { initAliasRegistry, registerAlias, resolveAliases } = await import('../project/aliases.js');
  const detected = detectProject(cwd);
  if (!detected && requireGit) throw new Error('No .git found for native hook storage');
  const detectedId = detected?.id ?? cwd;
  const dataDir = await getProjectDataDir(detectedId);
  initAliasRegistry(dataDir);
  const canonicalId = detected ? await registerAlias(detected, dataDir) : detectedId;
  const aliases = await resolveAliases(canonicalId, dataDir);
  return { cwd, detectedId, dataDir, canonicalId, aliases,
    rootPath: detected?.rootPath, gitRemote: detected?.gitRemote };
}

async function capture() {
  const { captureCompactionCheckpoint } = await import('../memory/compaction.js');
  const { sanitizeCredentials } = await import('../memory/secret-filter.js');
  const { handleHookEvent, createTurnCapture } = await import('../hooks/handler.js');
  const { initObservations, storeObservation } = await import('../memory/observations.js');
  type HookRecord = Omit<Parameters<typeof storeObservation>[0], 'projectId' | 'sessionId' | 'sourceDetail'>;
  return {
    captureCompactionCheckpoint, sanitizeCredentials, handleHookEvent, createTurnCapture,
    async saveHook(observation: HookRecord, metadata: { cwd: string; sessionId: string }) {
      const { dataDir, canonicalId } = await projectContext(metadata.cwd || process.cwd(), true);
      const { initObservationStore } = await import('../store/obs-store.js');
      const { initMiniSkillStore } = await import('../store/mini-skill-store.js');
      const { initSessionStore } = await import('../store/session-store.js');
      await initObservationStore(dataDir);
      await initMiniSkillStore(dataDir);
      await initSessionStore(dataDir);
      await initObservations(dataDir);
      await storeObservation({ ...observation, projectId: canonicalId, sessionId: metadata.sessionId, sourceDetail: 'hook' });
    },
  };
}

export const capabilities = {
  project: async () => ({ projectContext }),
  capture,
  async localNotes() {
    const { manageLocalContext, learnLocalPrompt } = await import('../memory/local-context.js');
    return { manageLocalContext, learnLocalPrompt };
  },
  async defaults() {
    const { getResolvedConfigForCwd } = await import('../config/resolved-config.js');
    return { getResolvedConfigForCwd: (cwd: string) => ({ agent: getResolvedConfigForCwd(cwd).agent }) };
  },
  async records() {
    const { initObservations, ensureFreshObservations, prepareSearchIndex, getObservationCount,
      getSearchIndexStatus, getVectorStatus, probeSearchIndex, backfillVectorEmbeddings,
      storeObservation, resolveObservations } = await import('../memory/observations.js');
    return { initObservations, ensureFreshObservations, prepareSearchIndex, getObservationCount,
      getSearchIndexStatus, getVectorStatus, probeSearchIndex, backfillVectorEmbeddings,
      storeObservation, resolveObservations };
  },
  async reader() {
    const { getObservationStore } = await import('../store/obs-store.js');
    const store = getObservationStore();
    return {
      countAll: () => {
        if (!store.countAll) throw new Error("Observation totals unavailable");
        return store.countAll();
      }, countByProject: store.countByProject.bind(store),
      loadByProject: store.loadByProject.bind(store), getById: store.getById.bind(store),
    };
  },
  async retrieval() {
    const { compactDetail, compactSearch, normalizeMemoryBrowseQuery } = await import('../compact/engine.js');
    return { compactDetail, compactSearch, normalizeMemoryBrowseQuery };
  },
  async recall() {
    const { countTextTokens } = await import('../compact/token-budget.js');
    const { isValidAtTimestamp } = await import('../core/retrieval-policy.js');
    const { redactCredentials } = await import('../memory/secret-filter.js');
    const { openLocalContext } = await import('../memory/local-context.js');
    const { declinesMemory } = await import('../memory/prompt-privacy.js');
    const { openRepairLead } = await import('../memory/repair-experience.js');
    const { pickGitHistory } = await import('../search/automatic-recall.js');
    return { countTextTokens, isValidAtTimestamp, redactCredentials, openLocalContext, declinesMemory, openRepairLead, pickGitHistory };
  },
  async feedback() {
    const { MemoryFeedbackStore, observationIdFromRef } = await import('../memory/feedback.js');
    return { observationIdFromRef, async openFeedback(dataDir: string) {
      const feedback = new MemoryFeedbackStore();
      await feedback.init(dataDir);
      return { describe: feedback.describe.bind(feedback), record: feedback.record.bind(feedback),
        currentProjectObservation: feedback.currentProjectObservation.bind(feedback) };
    } };
  },
  async graph() {
    const { readProjectGraphContext } = await import('../memory/project-graph-context.js');
    const { formatGraphContextPrompt } = await import('../memory/graph-context.js');
    return { readProjectGraphContext, formatGraphContextPrompt };
  },
  async topics() {
    const { readTopicDetail, validateTopicKey } = await import('../memory/topic-detail.js');
    return { readTopicDetail, validateTopicKey };
  },
  async continuity() {
    const { readContinuityBrief } = await import('../knowledge/continuity-brief.js');
    return { readContinuityBrief };
  },
  async transfer() {
    const { prepareTransfer } = await import('../memory/experience-transfer.js');
    return { prepareTransfer };
  },
  async retention() {
    const { getRetentionSummary } = await import('../memory/retention.js');
    return { getRetentionSummary };
  },
  async embedding() {
    const config = await import('../config.js');
    return { getEmbeddingMode: config.getEmbeddingMode, getEmbeddingModel: config.getEmbeddingModel,
      getEmbeddingDimensions: config.getEmbeddingDimensions, hasEmbeddingKey: () => !!config.getEmbeddingApiKey() };
  },
  async provider() {
    const { initLLM } = await import('../llm/provider.js');
    const config = initLLM({ scope: 'memory' });
    return config ? { provider: config.provider, model: config.model, baseUrl: config.baseUrl } : null;
  },
};
export type AgentCapabilities = typeof capabilities;
