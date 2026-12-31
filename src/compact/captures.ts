import type { Observation, SearchOptions } from '../types.js';
import { isHookCapture } from '../memory/hook-captures.js';
import { redactCredentials } from '../memory/secret-filter.js';
import { resolveAliases } from '../project/aliases.js';
import { getObservationStore } from '../store/obs-store.js';
import { normalizeMemoryBrowseQuery } from './engine.js';
import type { RetrievalSurface } from './index-format.js';

export interface CaptureEntry {
  ref: string;
  id: number;
  projectId: string;
  title: string;
  type: string;
  createdAt: string;
  tokens: number;
  admissionState: string;
  unreviewed: true;
}

export interface CaptureSearchOptions extends Pick<SearchOptions, 'query' | 'limit' | 'type' | 'source' | 'status' | 'since' | 'until' | 'maxTokens'> {
  projectId: string;
}

export interface CaptureSearchResult {
  entries: CaptureEntry[];
  formatted: string;
}

export const CAPTURES_HEADING = 'Automatic captures (unreviewed, not project knowledge)';

/**
 * Explicit lookup of automatic hook captures in one project. It is separate
 * from compactSearch so captures never compete with or rank among project
 * memories, and it records no access, feedback or surfaced state.
 */
export async function searchHookCaptures(
  options: CaptureSearchOptions,
  surface: RetrievalSurface,
): Promise<CaptureSearchResult> {
  const store = getObservationStore();
  if (!store.hasLexicalIndex?.() || !store.searchLexical || !store.listRecent) {
    return { entries: [], formatted: 'Automatic captures are unavailable on this storage backend.' };
  }

  const projectIds = await resolveAliases(options.projectId).catch(() => [options.projectId]);
  const requestedLimit = Number.isFinite(options.limit) ? Math.floor(options.limit!) : 20;
  const filters = {
    projectId: projectIds,
    status: options.status ?? 'active',
    type: options.type,
    source: options.source,
    since: options.since,
    until: options.until,
    limit: Math.max(1, Math.min(requestedLimit, 100)),
    capturesOnly: true,
  };
  const query = normalizeMemoryBrowseQuery(options.query);
  const rows: Observation[] = query
    ? (await store.searchLexical({ ...filters, query })).map((hit) => hit.observation)
    : await store.listRecent(filters);
  const captures = rows.filter((row) => isHookCapture(row) && projectIds.includes(row.projectId));
  if (captures.length === 0) return { entries: [], formatted: `${CAPTURES_HEADING}: none matched.` };

  const budget = options.maxTokens && options.maxTokens > 0 ? options.maxTokens : Infinity;
  const entries: CaptureEntry[] = [];
  let usedTokens = 0;
  for (const row of captures) {
    usedTokens += row.tokens;
    if (usedTokens > budget) break;
    entries.push({
      ref: `obs:${row.id}@${row.projectId}`,
      id: row.id,
      projectId: row.projectId,
      title: redactCredentials(row.title),
      type: row.type,
      createdAt: row.createdAt,
      tokens: row.tokens,
      admissionState: row.admissionState!,
      unreviewed: true,
    });
  }
  if (entries.length === 0) {
    return { entries, formatted: `${CAPTURES_HEADING}: none matched within the token budget.` };
  }

  const hint = surface === 'cli'
    ? 'Open one: memorix memory detail <ref> --include-captures'
    : 'Open one: memorix_detail with typedRefs: ["<ref>"] and includeCaptures: true';
  const formatted = [
    `${CAPTURES_HEADING}: ${entries.length}`,
    '',
    '| Ref | Created | State | Title |',
    '|-----|---------|-------|-------|',
    ...entries.map((entry) => {
      const title = entry.title.replace(/\s+/g, ' ').replace(/\|/g, '/').trim();
      return `| ${entry.ref} | ${entry.createdAt} | ${entry.admissionState} | ${title} |`;
    }),
    '',
    hint,
  ].join('\n');
  return { entries, formatted };
}
