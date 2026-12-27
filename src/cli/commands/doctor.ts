/**
 * memorix doctor — One-stop diagnostic command
 *
 * Answers: "I stored something but the agent doesn't know" by showing
 * which layer in the chain is working and which is degraded.
 */

import { defineCommand } from 'citty';

export default defineCommand({
  meta: {
    name: 'doctor',
    description: 'Check health, inspect agents, or run doctor verify for an isolated MCP round trip',
  },
  args: {
    agent: {
      type: 'string',
      description: 'Agent to inspect for "doctor agents" (default: all)',
    },
    scope: {
      type: 'string',
      description: 'Scope for "doctor agents": local, project, global, or all',
    },
    json: {
      type: 'boolean',
      description: 'Output as JSON instead of human-readable text',
      default: false,
    },
    receipt: {
      type: 'boolean',
      description: 'Include privacy-safe memory handoff receipt',
      default: false,
    },
  },
  run: async ({ args }) => {
    const positional = (args._ as string[]) ?? [];
    if (positional[0] === 'verify') {
      const { verifyMemory } = await import('./verify-memory.js');
      const result = await verifyMemory();
      if (args.json) console.log(JSON.stringify(result));
      else {
        console.log('Memorix ' + result.version + ' · temporary project, separate database, models off');
        for (const step of result.passed) console.log('[OK] ' + step);
        if (result.ok) console.log('Local memory works. Check agent activation separately with memorix doctor agents --agent <name> --scope <scope>.');
        else console.error('[FAIL] ' + result.failed + '. Check Node, the installation and temporary directory permissions.');
      }
      if (!result.ok) process.exitCode = 1;
      return;
    }
    if (positional[0] === 'agents') {
      const { inspectAgentIntegrations, formatAgentIntegrationReport } = await import('./agent-integrations.js');
      const report = await inspectAgentIntegrations({
        agent: args.agent as string | undefined,
        scope: args.scope as string | undefined,
      });
      if (args.json) {
        console.log(JSON.stringify({ agents: report }, null, 2));
      } else {
        console.log(formatAgentIntegrationReport(report));
      }
      return;
    }

    const { existsSync, readFileSync } = await import('node:fs');
    const { join, basename } = await import('node:path');
    const { homedir } = await import('node:os');
    const { execSync } = await import('node:child_process');

    const report: Record<string, unknown> = {};
    const issues: string[] = [];
    const tips: string[] = [];

    const ok = (s: string) => `  [OK] ${s}`;
    const warn = (s: string) => `  [WARN] ${s}`;
    const fail = (s: string) => `  [ERROR] ${s}`;
    const info = (s: string) => `    ${s}`;

    // ── 1. Project Identity ──────────────────────────────────────
    const lines: string[] = [''];
    lines.push('┌─ Project Identity ─────────────────────────────────');

    let projectId = '';
    let projectName = '';
    let dataDir = '';
    let projectRoot = '';
    let projectObservations: any[] = [];
    try {
      const { detectProjectWithDiagnostics } = await import('../../project/detector.js');
      const { getProjectDataDir } = await import('../../store/persistence.js');
      const result = detectProjectWithDiagnostics(process.cwd());

      if (result.project) {
        projectId = result.project.id;
        projectName = result.project.name;
        dataDir = await getProjectDataDir(projectId);

        // Resolve canonical ID
        try {
          const { initAliasRegistry, registerAlias } = await import('../../project/aliases.js');
          initAliasRegistry(dataDir);
          const canonical = await registerAlias(result.project);
          if (canonical !== projectId) {
            lines.push(ok(`Canonical ID: ${canonical} (alias: ${projectId})`));
            projectId = canonical;
          } else {
            lines.push(ok(`Project ID: ${projectId}`));
          }
        } catch {
          lines.push(ok(`Project ID: ${projectId} (alias resolution unavailable)`));
        }

        lines.push(ok(`Name: ${projectName}`));
        lines.push(ok(`Root: ${result.project.rootPath}`));
        lines.push(ok(`Git remote: ${result.project.gitRemote || '(none — local-only)'}`));
        lines.push(ok(`Data dir: ${dataDir}`));
        projectRoot = result.project.rootPath;

        // Load .env BEFORE any process.env reads or provider initialization (#46)
        try {
          const { loadDotenv } = await import('../../config/dotenv-loader.js');
          loadDotenv(projectRoot);
        } catch { /* best-effort */ }

        report.project = { id: projectId, name: projectName, root: result.project.rootPath, dataDir };
      } else {
        const reason = result.failure?.reason ?? 'unknown';
        const detail = result.failure?.detail ?? '';
        lines.push(fail(`No git project detected: [${reason}]`));
        lines.push(info(detail));
        issues.push(`Memorix requires a git repo to establish project identity. Run \`git init\` in this workspace first. (${reason})`);
        report.project = { error: reason, detail };
      }
    } catch (e) {
      lines.push(fail(`Project detection failed: ${e instanceof Error ? e.message : e}`));
      issues.push('Project detection crashed.');
    }

    // ── 2. Runtime Mode ──────────────────────────────────────────
    lines.push('');
    lines.push('┌─ Runtime Mode ─────────────────────────────────────');

    const memorixDir = join(homedir(), '.memorix');
    const bgStatePath = join(memorixDir, 'background.json');
    let bgRunning = false;
    let bgPort = 0;
    let bgPid = 0;
    let backgroundHealthy = false;

    try {
      if (existsSync(bgStatePath)) {
        const bgState = JSON.parse(readFileSync(bgStatePath, 'utf-8'));
        bgPid = bgState.pid;
        bgPort = bgState.port;
        // Check if PID is alive
        try { process.kill(bgPid, 0); bgRunning = true; } catch { /* dead */ }
      }
    } catch { /* no state file */ }

    if (bgRunning) {
      lines.push(ok(`Background control plane running (PID ${bgPid}, port ${bgPort})`));

      // Health check
      try {
        const http = await import('node:http');
        backgroundHealthy = await new Promise<boolean>((resolve) => {
          const req = http.request({ hostname: '127.0.0.1', port: bgPort, path: '/api/team', timeout: 3000 }, (res) => {
            res.resume();
            resolve(res.statusCode === 200);
          });
          req.on('error', () => resolve(false));
          req.on('timeout', () => { req.destroy(); resolve(false); });
          req.end();
        });
        if (backgroundHealthy) {
          lines.push(ok('Health check: OK'));
        } else {
          lines.push(warn('Health check: FAILED (process alive but not responding)'));
          issues.push('Background process is alive but health check failed. Try "memorix background restart".');
        }
      } catch {
        lines.push(warn('Health check: could not connect'));
        issues.push('Background process is alive but its health endpoint could not be reached. Try "memorix background restart".');
      }
      report.mode = { type: 'background', pid: bgPid, port: bgPort, healthy: backgroundHealthy };
    } else {
      lines.push(info('Background control plane: not running'));
      lines.push(info('Current invocation: CLI (stdio)'));
      tips.push('Start background mode with: memorix background start');
      report.mode = { type: 'cli-stdio' };
    }

    // Check for unmanaged foreground on default port
    if (!bgRunning) {
      try {
        const http = await import('node:http');
        const portUsed = await new Promise<boolean>((resolve) => {
          const req = http.request({ hostname: '127.0.0.1', port: 3211, path: '/api/team', timeout: 2000 }, (res) => {
            res.resume();
            resolve(res.statusCode === 200);
          });
          req.on('error', () => resolve(false));
          req.on('timeout', () => { req.destroy(); resolve(false); });
          req.end();
        });
        if (portUsed) {
          lines.push(warn('Unmanaged foreground instance detected on port 3211'));
          issues.push('A foreground "memorix serve-http" is running but not managed by background mode.');
          (report.mode as any).unmanagedForeground = true;
        }
      } catch { /* ignore */ }
    }

    // ── 3. Embedding / Provider Status ───────────────────────────
    lines.push('');
    lines.push('┌─ Embedding / Provider ─────────────────────────────');

    try {
      const { getEmbeddingMode } = await import('../../config.js');
      const mode = getEmbeddingMode();

      if (mode === 'off') {
        lines.push(info('Mode: off (BM25 fulltext only)'));
        lines.push(info('Search: fulltext keyword matching'));
        report.embedding = { mode: 'off', status: 'disabled' };
      } else {
        lines.push(ok(`Mode: ${mode}`));

        // A running control plane is the source of truth for runtime health.
        // A fresh doctor process must not overwrite a live 401/402/timeout
        // diagnosis with a static "configured = ready" result.
        let controlPlaneEmbedding: {
          status?: string;
          provider?: { name?: string; dimensions?: number };
          failure?: { kind?: string; retryAfterMs?: number };
        } | undefined;
        if (bgRunning) {
          try {
            const response = await fetch(`http://127.0.0.1:${bgPort}/health`, { signal: AbortSignal.timeout(3_000) });
            if (response.ok) {
              const health = await response.json() as { embedding?: typeof controlPlaneEmbedding };
              controlPlaneEmbedding = health.embedding;
            }
          } catch { /* health is advisory; fall back to a local probe */ }
        }

        if (controlPlaneEmbedding?.status === 'degraded') {
          const kind = controlPlaneEmbedding.failure?.kind ?? 'upstream';
          const retryAfterMs = controlPlaneEmbedding.failure?.retryAfterMs;
          const retry = typeof retryAfterMs === 'number' && retryAfterMs > 0
            ? `; retry in ${Math.ceil(retryAfterMs / 1000)}s`
            : '';
          lines.push(warn(`Status: degraded in the running control plane (${kind}${retry})`));
          lines.push(info('Search: degraded to BM25 fulltext until the provider recovers'));
          issues.push('The running control plane has an unavailable embedding provider. Check provider credentials, billing, or connectivity.');
          report.embedding = { mode, status: 'degraded', failure: kind };
        } else {
          const { getEmbeddingProvider } = await import('../../embedding/provider.js');
          const provider = await getEmbeddingProvider();

          if (provider) {
            lines.push(ok(`Provider: ${provider.name} (${provider.dimensions}d)`));
            lines.push(ok('Status: ready'));
            lines.push(info('Search: hybrid (BM25 + vector)'));
            report.embedding = { mode, status: 'ready', provider: provider.name, dimensions: provider.dimensions };
          } else {
            lines.push(warn('Status: temporarily unavailable'));
            lines.push(info('Search: degraded to BM25 fulltext (no vector similarity)'));
            issues.push(`Embedding mode is "${mode}" but provider failed to initialize. Check API keys/connectivity.`);
            report.embedding = { mode, status: 'temporarily_unavailable' };
          }
        }

        // Check cached embeddings count
        try {
          const cachePath = join(memorixDir, 'embedding-cache.json');
          if (existsSync(cachePath)) {
            const cache = JSON.parse(readFileSync(cachePath, 'utf-8'));
            const cacheCount = Object.keys(cache).length;
            lines.push(info(`Cached embeddings: ${cacheCount}`));
            (report.embedding as any).cachedEmbeddings = cacheCount;
          }
        } catch { /* no cache */ }
      }
    } catch (e) {
      lines.push(warn(`Embedding config error: ${e instanceof Error ? e.message : e}`));
      report.embedding = { status: 'error' };
    }

    // ── 4. Data Status ───────────────────────────────────────────
    lines.push('');
    lines.push('┌─ Data Status ─────────────────────────────────────');

    if (dataDir && existsSync(dataDir)) {
      // Observations — read from SQLite (canonical store)
      let obsCount = 0;
      let activeCount = 0;
      let ranCount = 0;
      let backendName = 'unknown';
      let backendReason: string | undefined;
      let observationFailure: string | undefined;
      try {
        const { initObservationStore, getObservationStore } = await import('../../store/obs-store.js');
        await initObservationStore(dataDir);
        const store = getObservationStore();
        backendName = store.getBackendName();
        backendReason = store.getBackendReason?.();
        const { filterReadableObservations } = await import('../../memory/visibility.js');
        projectObservations = projectId
          ? filterReadableObservations(await store.loadAll(), { projectId })
          : [];
        obsCount = projectObservations.length;
        activeCount = projectObservations.filter((o: any) => (o.status ?? 'active') === 'active').length;
        ranCount = projectObservations.filter((o: any) => /^Ran:\s/i.test(o.title ?? '')).length;
      } catch (error) {
        // The store could not be opened at all. Without this the counters stay
        // at zero and the branch below reports "0 total" as a healthy result,
        // which is indistinguishable from a project that has no observations.
        observationFailure = error instanceof Error ? error.message : String(error);
      }

      if (observationFailure) {
        lines.push(fail(`Observations: storage unavailable — ${observationFailure}`));
        issues.push(`Observation store could not be opened: ${observationFailure}`);
        (report.data as any) = {
          backend: 'unavailable',
          observations: null,
          active: null,
          commandLogs: null,
          error: observationFailure,
        };
      } else if (backendName === 'degraded') {
        lines.push(fail(`Backend: degraded (read-only; writes disabled${backendReason ? `; ${backendReason}` : ''})`));
        lines.push(fail('Observations: unavailable — count not reported'));
        issues.push('SQLite backend unavailable — observation storage is in degraded read-only mode; observations are not being persisted.');
        (report.data as any) = { backend: 'degraded', ...(backendReason ? { backendReason } : {}), observations: null, active: null, commandLogs: null };
      } else {
        lines.push(ok('Backend: sqlite (read-write)'));
        lines.push(ok(`Observations: ${obsCount} total, ${activeCount} active`));
        if (ranCount > 0) {
          const pct = Math.round(ranCount / obsCount * 100);
          lines.push(warn(`Command logs (Ran:): ${ranCount} (${pct}%) — filtered from search results`));
          if (pct > 50) {
            tips.push(`${pct}% of observations are command logs from hooks. Consider running cleanup or adjusting hook config.`);
          }
        }
      }
      if (!report.data) {
        report.data = { backend: backendName, observations: obsCount, active: activeCount, commandLogs: ranCount };
      } else if (!(report.data as any).backend) {
        (report.data as any).backend = backendName;
      }

      // Sessions — read from SQLite (canonical store)
      let sessionBackend = 'unknown';
      let sessionReason: string | undefined;
      try {
        const { initSessionStore, getSessionStore } = await import('../../store/session-store.js');
        await initSessionStore(dataDir);
        const sessStore = getSessionStore();
        sessionBackend = sessStore.getBackendName();
        sessionReason = sessStore.getBackendReason?.();
        if (sessionBackend === 'degraded') {
          lines.push(fail(`Sessions: unavailable — read-only degraded backend${sessionReason ? `; ${sessionReason}` : ''}`));
          issues.push('Session storage is in degraded read-only mode.');
          (report.data as any).sessions = null;
          if (sessionReason) (report.data as any).sessionBackendReason = sessionReason;
        } else {
          const sess = await sessStore.loadAll();
          const sessCount = sess.length;
          const activeSess = sess.filter((s: any) => s.status === 'active').length;
          lines.push(ok(`Sessions: ${sessCount} total, ${activeSess} active`));
          (report.data as any).sessions = sessCount;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        lines.push(fail(`Sessions: unavailable (${message})`));
        issues.push(`Session storage is unavailable: ${message}`);
        (report.data as any).sessions = null;
      }

      // Mini-skills — read from SQLite (canonical store)
      let skillBackend = 'unknown';
      let skillReason: string | undefined;
      try {
        const { initMiniSkillStore, getMiniSkillStore } = await import('../../store/mini-skill-store.js');
        await initMiniSkillStore(dataDir);
        const skillStore = getMiniSkillStore();
        skillBackend = skillStore.getBackendName();
        skillReason = skillStore.getBackendReason?.();
        if (skillBackend === 'degraded') {
          lines.push(fail(`Mini-skills: unavailable — read-only degraded backend${skillReason ? `; ${skillReason}` : ''}`));
          issues.push('Mini-skill storage is in degraded read-only mode.');
          (report.data as any).miniSkills = null;
          if (skillReason) (report.data as any).miniSkillBackendReason = skillReason;
        } else {
          const skills = await skillStore.loadAll();
          const skillCount = skills.length;
          if (skillCount > 0) {
            lines.push(ok(`Mini-skills: ${skillCount}`));
            (report.data as any).miniSkills = skillCount;
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        lines.push(fail(`Mini-skills: unavailable (${message})`));
        issues.push(`Mini-skill storage is unavailable: ${message}`);
        (report.data as any).miniSkills = null;
      }
    } else {
      lines.push(warn('No data directory found for current project'));
      if (!projectId) {
        issues.push('No project detected — data status unavailable.');
      }
    }

    // ── 5. Project Context ───────────────────────────────────────
    lines.push('');
    lines.push('┌─ Project Context ─────────────────────────────────');

    if (projectId && dataDir) {
      try {
        const { CodeGraphStore } = await import('../../codegraph/store.js');
        const { buildProjectContextOverview } = await import('../../codegraph/project-context.js');
        const { getResolvedConfig } = await import('../../config/resolved-config.js');
        const { inspectExternalCodeGraph } = await import('../../codegraph/external-provider.js');
        const { qualityWithPersistedSemantic } = await import('../../codegraph/semantic-context.js');
        const codeStore = new CodeGraphStore();
        await codeStore.init(dataDir);
        const codeStatus = codeStore.status(projectId);
        const codegraphConfig = getResolvedConfig({ projectRoot: projectRoot || process.cwd() }).codegraph;
        const exclude = codegraphConfig.excludePatterns;
        const overview = buildProjectContextOverview({
          project: {
            id: projectId,
            name: projectName || basename(projectRoot || process.cwd()),
            rootPath: projectRoot || process.cwd(),
          },
          store: codeStore,
          observations: projectObservations,
          exclude,
        });
        const languageText = overview.code.languages.length > 0
          ? overview.code.languages.map((item: any) => `${item.language} ${item.files}`).join(', ')
          : 'none indexed yet';
        const providerQuality = await inspectExternalCodeGraph({
          projectRoot: projectRoot || process.cwd(),
          mode: codegraphConfig.externalContext,
          command: codegraphConfig.externalCommand,
          timeoutMs: codegraphConfig.externalTimeoutMs,
        });
        const effectiveProviderQuality = qualityWithPersistedSemantic(providerQuality.quality, codeStatus);

        if (overview.code.files > 0) {
          lines.push(ok(`Code memory: ${overview.code.files} files, ${overview.code.symbols} symbols, ${overview.code.refs} memory links`));
          lines.push(info(`Languages: ${languageText}`));
        } else {
          lines.push(warn('Code memory: no project scan found yet'));
          tips.push('Run `memorix codegraph refresh` once to seed project context.');
        }

        lines.push(info(
          `Code provider: ${effectiveProviderQuality.semantic.state} semantic layer (${codeStatus.semanticSymbols} symbols, ${codeStatus.semanticEdges} edges); external graph ${providerQuality.health.state}`,
        ));
        if ((codeStatus.staleSymbols ?? 0) > 0) {
          lines.push(warn(`CodeGraph derived storage: ${codeStatus.staleSymbols} stale symbols remain`));
        }
        if ((codeStatus.snapshots ?? 0) > 2) {
          lines.push(warn(`CodeGraph snapshots: ${codeStatus.snapshots} retained; maintenance cleanup is pending`));
        }
        if (codeStatus.parserErrors > 0) {
          lines.push(warn(`CodeGraph parser errors: ${codeStatus.parserErrors}; semantic context is partial until refresh succeeds.`));
        }
        if (providerQuality.health.state !== 'ready'
          && providerQuality.health.state !== 'not-detected'
          && providerQuality.health.state !== 'disabled') {
          lines.push(warn(`External CodeGraph: ${providerQuality.health.reason ?? providerQuality.health.state}`));
        }

        if (overview.freshness.stale > 0 || overview.freshness.suspect > 0) {
          lines.push(warn(`Freshness: ${overview.freshness.current} current, ${overview.freshness.suspect} suspect, ${overview.freshness.stale} stale`));
        } else {
          lines.push(ok(`Freshness: ${overview.freshness.current} current memory link(s)`));
        }

        if (overview.suggestedReads.length > 0) {
          lines.push(info(`Suggested reads: ${overview.suggestedReads.slice(0, 5).join(', ')}`));
        }

        report.codeMemory = {
          provider: overview.code.provider,
          files: overview.code.files,
          symbols: overview.code.symbols,
          edges: overview.code.edges,
          refs: overview.code.refs,
          languages: overview.code.languages,
          freshness: overview.freshness,
          semanticSymbols: codeStatus.semanticSymbols,
          semanticEdges: codeStatus.semanticEdges,
          parserErrors: codeStatus.parserErrors,
          ...(codeStatus.staleSymbols !== undefined ? { staleSymbols: codeStatus.staleSymbols } : {}),
          ...(codeStatus.snapshots !== undefined ? { snapshots: codeStatus.snapshots } : {}),
          ...(codeStatus.snapshotFiles !== undefined ? { snapshotFiles: codeStatus.snapshotFiles } : {}),
          providerQuality: effectiveProviderQuality,
          ...(overview.code.indexedAt ? { indexedAt: overview.code.indexedAt } : {}),
        };
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        lines.push(warn(`Code memory unavailable: ${message}`));
        report.codeMemory = { error: message };
      }
    } else {
      lines.push(info('Project context unavailable without a detected project.'));
    }

    // ── 6. Knowledge Lifecycle ──────────────────────────────────
    lines.push('');
    lines.push('┌─ Knowledge Lifecycle ─────────────────────────────');

    if (projectId && dataDir) {
      try {
        const { collectLifecycleDiagnostics } = await import('../../runtime/lifecycle-status.js');
        const lifecycle = await collectLifecycleDiagnostics({ dataDir, projectId });
        report.lifecycle = lifecycle;

        const queued = lifecycle.maintenance.summary.pending + lifecycle.maintenance.summary.retrying;
        const running = lifecycle.maintenance.summary.running;
        if (lifecycle.maintenance.summary.failed > 0) {
          lines.push(warn(`Maintenance: ${lifecycle.maintenance.summary.failed} failed job(s)`));
          for (const job of lifecycle.maintenance.failedJobs) {
            lines.push(info(`Failed: ${job.kind} after ${job.attempts} attempt(s)`));
          }
          issues.push('Knowledge maintenance has failed work. Run `memorix doctor --json` to inspect the affected job kind.');
        } else if (queued > 0 || running > 0) {
          lines.push(info(`Maintenance: ${queued} queued, ${running} running`));
        } else {
          lines.push(ok('Maintenance: idle'));
        }

        lines.push(info(
          `Claims: ${lifecycle.claims.active} active, ${lifecycle.claims.needsReview} need review, ${lifecycle.claims.unknown} unknown`,
        ));
        if (lifecycle.claims.conflicts > 0) {
          lines.push(warn(`Claim conflicts: ${lifecycle.claims.conflicts}`));
          issues.push('Source-backed claims conflict and need review before they guide work.');
        }

        if (lifecycle.workspaces.length === 0) {
          lines.push(info('Knowledge workspace: not initialized'));
        } else {
          for (const workspace of lifecycle.workspaces) {
            lines.push(info(
              `${workspace.mode} workspace: ${workspace.pages} pages, ${workspace.pendingProposals} pending proposal(s), ${workspace.status}`,
            ));
          }
        }
        lines.push(info(`Workflows: ${lifecycle.workflows.active}/${lifecycle.workflows.total} active, ${lifecycle.workflows.failedRuns} failed run(s)`));
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        lines.push(warn(`Knowledge lifecycle unavailable: ${message}`));
        report.lifecycle = { error: message };
      }
    } else {
      lines.push(info('Knowledge lifecycle unavailable without a detected project.'));
    }

    // ── 7. Conflict Check ────────────────────────────────────────
    lines.push('');
    lines.push('┌─ Conflict Check ──────────────────────────────────');

    let conflictsFound = false;

    // Check for lock file (indicates another process is writing)
    if (dataDir) {
      const lockFile = join(dataDir, '.memorix.lock');
      if (existsSync(lockFile)) {
        try {
          const lockData = JSON.parse(readFileSync(lockFile, 'utf-8'));
          const lockAge = Date.now() - lockData.time;
          if (lockAge < 10000) {
            lines.push(warn(`Active file lock (PID ${lockData.pid}, age ${Math.round(lockAge / 1000)}s)`));
            conflictsFound = true;
          } else {
            lines.push(info(`Stale lock file (PID ${lockData.pid}, age ${Math.round(lockAge / 1000)}s) — will be auto-cleaned`));
          }
        } catch {
          lines.push(info('Lock file exists but unreadable'));
        }
      }
    }

    if (!conflictsFound) {
      lines.push(ok('No conflicts detected'));
    }
    report.conflicts = { found: conflictsFound };

    // ── 8. LLM Status ────────────────────────────────────────────
    lines.push('');
    lines.push('┌─ LLM Enhanced Mode ───────────────────────────────');

    try {
      const { loadDotenv } = await import('../../config.js');
      const { isLLMEnabled, getLLMConfig, initLLM } = await import('../../llm/provider.js');
      loadDotenv(projectRoot || process.cwd());
      initLLM();
      if (isLLMEnabled()) {
        const config = getLLMConfig();
        lines.push(ok(`Provider: ${config?.provider}/${config?.model}`));
        const { isNeuralRerankEnabled } = await import('../../rerank/index.js');
        const rerankCap = isNeuralRerankEnabled()
          ? 'HTTP rerank'
          : 'LLM rerank';
        lines.push(info(`Capabilities: fact extraction, auto-dedup, ${rerankCap}`));
        report.llm = { enabled: true, provider: config?.provider, model: config?.model };
      } else {
        lines.push(info('LLM mode: off (heuristic dedup only)'));
        tips.push('Enable LLM for better memory quality: memorix configure → LLM Enhanced Mode');
        report.llm = { enabled: false };
      }
    } catch {
      lines.push(info('LLM mode: off'));
      report.llm = { enabled: false };
    }

    // ── 9. Auto-Update Status ──────────────────────────────────
    lines.push('');
    lines.push('┌─ Auto-Update ─────────────────────────────────────');

    try {
      const { readCache, getCurrentVersion } = await import('../update-checker.js');
      const cache = await readCache();
      const curVer = getCurrentVersion();
      lines.push(info(`Current version: v${curVer}`));
      if (cache) {
        lines.push(info(`Latest known: v${cache.latestVersion}`));
        const lastCheckAgo = cache.lastCheck ? `${Math.round((Date.now() - cache.lastCheck) / 3600000)}h ago` : 'never';
        lines.push(info(`Last check: ${lastCheckAgo}`));
        if (cache.lastAutoUpdateStatus === 'success') {
          lines.push(ok(`Last auto-update: v${cache.updatedFrom} → v${cache.updatedTo} (restart to apply)`));
        } else if (cache.lastAutoUpdateStatus === 'failed') {
          lines.push(warn(`Last auto-update failed: ${cache.lastAutoUpdateError ?? 'unknown error'}`));
        }
      } else {
        lines.push(info('No update checks recorded yet'));
      }
      const modeRaw = (process.env.MEMORIX_AUTO_UPDATE ?? '').toLowerCase().trim();
      const autoUpdateMode = !modeRaw || modeRaw === 'notify'
        ? 'notify'
        : ['off', 'false', '0'].includes(modeRaw)
          ? 'off'
          : ['install', 'true', '1'].includes(modeRaw)
            ? 'install'
            : 'notify';
      lines.push(info(
        autoUpdateMode === 'off'
          ? 'Auto-update: disabled'
          : autoUpdateMode === 'install'
            ? 'Auto-update: enabled (background install)'
            : 'Auto-update: enabled (notify only)',
      ));
      report.autoUpdate = { enabled: autoUpdateMode !== 'off', mode: autoUpdateMode, currentVersion: curVer, cache };
    } catch {
      lines.push(info('Auto-update status unavailable'));
      report.autoUpdate = { enabled: false };
    }

    // ── Summary ──────────────────────────────────────────────────
    if (args.receipt && projectId) {
      lines.push('');
      lines.push('┌─ Memory Handoff Receipt ─────────────────────────');
      try {
        const { buildHandoffReceipt } = await import('../receipt-service.js');
        const receipt = await buildHandoffReceipt({ cwd: projectRoot || process.cwd(), transport: 'cli' });
        lines.push(ok(`Project identity: ${receipt['project.identity_hash']}`));
        lines.push(ok(`Stored memories: ${receipt['memory.write.count']}`));
        lines.push(info(String(receipt.boundary)));
        report.receipt = receipt;
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        lines.push(warn(`Receipt unavailable: ${message}`));
        report.receipt = { error: message };
      }
    }

    // ── Summary ──────────────────────────────────────────────────
    lines.push('');
    lines.push('┌─ Summary ─────────────────────────────────────────');

    if (issues.length === 0) {
      lines.push(ok('All systems healthy — no issues detected'));
    } else {
      lines.push(warn(`${issues.length} issue(s) found:`));
      for (const issue of issues) {
        lines.push(`  → ${issue}`);
      }
    }

    if (tips.length > 0) {
      lines.push('');
      lines.push('  Tips:');
      for (const tip of tips) {
        lines.push(`  [TIP] ${tip}`);
      }
    }

    lines.push('');

    // ── Output ───────────────────────────────────────────────────
    if (args.json) {
      report.issues = issues;
      report.tips = tips;
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(lines.join('\n'));
    }

    if (issues.some((issue) => /^(Observation store could not be opened|Observation storage |Session storage |Mini-skill storage |SQLite backend unavailable)/.test(issue))) {
      process.exitCode = 1;
    }
  },
});
