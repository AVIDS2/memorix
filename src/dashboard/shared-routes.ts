/**
 * Shared Dashboard HTTP Route Helpers
 *
 * Single implementation for static SPA serving, maintenance preview/execute
 * dispatch, observation deletion + graph cleanup, and JSON export shared by
 * both standalone `src/dashboard/server.ts` and `src/cli/commands/serve-http.ts`.
 */

import { promises as fs } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { ObservationStore } from '../store/obs-store.js';
import { initGraphStore } from '../store/graph-store.js';
import { canManageObservation } from '../memory/visibility.js';
import { scopeKnowledgeGraphToProject } from '../memory/graph-scope.js';
import {
  DashboardMaintenanceError,
  executeCleanup,
  executeConsolidate,
  executeDeduplicate,
  executeRetentionArchive,
  previewCleanup,
  previewConsolidate,
  previewDeduplicate,
  previewRetentionArchive,
  type DashboardMaintenanceContext,
} from './maintenance.js';

export const DASHBOARD_MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const NO_CACHE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
  'Pragma': 'no-cache',
  'Expires': '0',
};

// History is requested separately. Never attach old content to the observations
// feed, exports or the search index. Both dashboard hosts have no agent identity.
export async function sendDashboardHistory(
  res: ServerResponse,
  input: { dataDir: string; projectId: string; observationId: number },
) {
  const { listObservationRevisions } = await import('../memory/observation-history.js');
  const { projectId, observationId } = input;
  const versions = projectId && Number.isSafeInteger(observationId) && observationId > 0
    ? await listObservationRevisions({ ...input, reader: { projectId } }) : [];
  res.writeHead(versions.length ? 200 : 404, { ...NO_CACHE_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
  if (!versions.length) {
    res.end(JSON.stringify({ error: 'Not found' }));
    return;
  }
  const previous = versions.slice(-21, -1).reverse().map(({ revision, revisionAt, title, narrative, facts }) =>
    ({ revision, revisionAt, title, narrative, facts }));
  res.end(JSON.stringify({ previous, truncated: versions.length > 21 }));
}

/**
 * Serve static SPA assets with strict `path.relative` traversal defense.
 */
export async function serveDashboardStaticAsset(
  req: IncomingMessage,
  res: ServerResponse,
  staticDir: string,
  fallbackHost = '127.0.0.1',
): Promise<void> {
  const host = req.headers.host || fallbackHost;
  let urlPath = new URL(req.url || '/', `http://${host}`).pathname;
  if (urlPath === '/' || !urlPath.includes('.')) {
    urlPath = '/index.html';
  }

  const resolvedRoot = path.resolve(staticDir);
  const resolvedTarget = path.resolve(resolvedRoot, urlPath.replace(/^\/+/, ''));
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Forbidden' }));
    return;
  }

  try {
    const data = await fs.readFile(resolvedTarget);
    const ext = path.extname(resolvedTarget);
    res.writeHead(200, {
      'Content-Type': DASHBOARD_MIME_TYPES[ext] || 'application/octet-stream',
      ...NO_CACHE_HEADERS,
    });
    res.end(data);
  } catch {
    try {
      const idx = await fs.readFile(path.join(resolvedRoot, 'index.html'));
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        ...NO_CACHE_HEADERS,
      });
      res.end(idx);
    } catch {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Not found' }));
    }
  }
}

/**
 * Execute one of the 8 `/maintenance/(cleanup|deduplicate|consolidate|retention)/(preview|execute)` actions.
 */
export async function dispatchDashboardMaintenanceAction(
  apiPath: string,
  body: Record<string, unknown>,
  context: DashboardMaintenanceContext,
): Promise<unknown> {
  switch (apiPath) {
    case '/maintenance/cleanup/preview':
      return previewCleanup(context, body.includeNoise === true);
    case '/maintenance/cleanup/execute':
      return executeCleanup(context, body.payload, body.token);
    case '/maintenance/deduplicate/preview':
      return previewDeduplicate(context);
    case '/maintenance/deduplicate/execute':
      return executeDeduplicate(context, body.payload, body.token);
    case '/maintenance/consolidate/preview':
      return previewConsolidate(context);
    case '/maintenance/consolidate/execute':
      return executeConsolidate(context, body.payload, body.token);
    case '/maintenance/retention/preview':
      return previewRetentionArchive(context);
    case '/maintenance/retention/execute':
      return executeRetentionArchive(context, body.payload, body.token);
    default:
      throw new DashboardMaintenanceError('Unknown maintenance action.', 404);
  }
}

export interface DashboardDeleteResult {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Delete an observation on behalf of an unbound dashboard host, enforcing
 * project isolation, visibility permissions, and graph reference cleanup.
 */
export async function deleteDashboardObservation(input: {
  obsId: number;
  projectId: string;
  dataDir: string;
  store: ObservationStore;
}): Promise<DashboardDeleteResult> {
  const { obsId, projectId, dataDir, store } = input;
  const matchObs = await store.getById(obsId);
  if (!matchObs) {
    return { status: 404, body: { error: 'Observation not found' } };
  }
  if (matchObs.projectId !== projectId) {
    return {
      status: 403,
      body: { error: `Observation #${obsId} belongs to project "${matchObs.projectId}", not "${projectId}"` },
    };
  }
  if (!canManageObservation(matchObs, { projectId })) {
    return {
      status: 403,
      body: { error: `Observation #${obsId} is not manageable from the unbound dashboard.` },
    };
  }

  await store.atomic(async (tx) => {
    await tx.remove(obsId);
    await tx.enqueueMaintenanceJob?.({
      projectId,
      kind: 'observation-project',
      dedupeKey: `observation-project:${obsId}`,
      payload: { observationId: obsId, deleted: true },
    });
  });

  // Clean up graph entity references for the deleted observation (best-effort).
  try {
    const gStore = await initGraphStore(dataDir, projectId);
    const prefix = `[#${obsId}] `;
    const deletions: { entityName: string; observations: string[] }[] = [];
    for (const entity of gStore.loadEntities()) {
      const toRemove = entity.observations.filter((o: string) => o.startsWith(prefix));
      if (toRemove.length > 0) deletions.push({ entityName: entity.name, observations: toRemove });
    }
    if (deletions.length > 0) gStore.deleteObservations(deletions);
  } catch {
    // Graph projection cleanup is best-effort; canonical SQLite deletion already succeeded.
  }

  return { status: 200, body: { ok: true, deleted: obsId } };
}

/**
 * Build and stream the project JSON export attachment.
 */
export async function sendDashboardExportResponse(input: {
  res: ServerResponse;
  dataDir: string;
  projectId: string;
  projectName: string;
  observations: Array<{ entityName?: string; relatedEntities?: string[]; status?: string }>;
  store: ObservationStore;
}): Promise<void> {
  const { res, dataDir, projectId, projectName, observations, store } = input;
  const gStore = await initGraphStore(dataDir, projectId);
  const fullGraph = { entities: gStore.loadEntities(), relations: gStore.loadRelations() };
  const nextId = await store.loadIdCounter();
  const scoped = scopeKnowledgeGraphToProject(fullGraph, observations);
  const exportData = {
    project: { id: projectId, name: projectName },
    exportedAt: new Date().toISOString(),
    graph: { entities: scoped.entities, relations: scoped.relations },
    observations,
    nextId,
  };
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Content-Disposition': `attachment; filename="memorix-${projectId.replace(/\//g, '-')}-export.json"`,
  });
  res.end(JSON.stringify(exportData, null, 2));
}
