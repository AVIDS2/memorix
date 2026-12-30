import type { MemoryAnchor } from '../core/memory-anchor.js';

export interface RemoteProjectSelection {
  /** Canonical HTTPS origin selected by the request. */
  origin: string;
  /**
   * Trusted, pre-authorized mappings for this store. Never accept this
   * list from a request. The embedding host owns authentication and grants.
   */
  bindings: readonly { origin: string; projectId: string }[];
}

function validPath(value: string): boolean {
  return typeof value === 'string' && value.length <= 1024 && value.includes('/') &&
    value.split('/').every(part => part !== '.' && part !== '..' && /^[a-zA-Z0-9_.-]+$/.test(part));
}

function isCanonicalOrigin(value: string): boolean {
  if (typeof value !== 'string' || value.length > 1024 || value.endsWith('.git')) return false;
  const match = /^https:\/\/([a-z0-9.-]+)\/(.+)$/.exec(value);
  if (!match || !validPath(match[2])) return false;
  const labels = match[1].split('.');
  return match[1].length <= 253 && labels.length > 1 &&
    labels.every(label => label && label.length <= 63 && !label.startsWith('-') && !label.endsWith('-'));
}

/** Exact lookup only. A repository path or a local alias cannot establish a binding. */
export function bindRemoteProject(selection: RemoteProjectSelection): MemoryAnchor {
  if (!selection || !isCanonicalOrigin(selection.origin) || !Array.isArray(selection.bindings)) {
    throw new Error('[memorix-sdk] Invalid remote project selection');
  }
  const origins = new Map<string, string>();
  const projects = new Set<string>();
  for (const row of selection.bindings) {
    if (!row || !isCanonicalOrigin(row.origin) || !validPath(row.projectId) ||
        /^(device|workspace|local)\//.test(row.projectId) ||
        origins.has(row.origin) || projects.has(row.projectId)) {
      throw new Error('[memorix-sdk] Invalid or ambiguous remote project bindings');
    }
    origins.set(row.origin, row.projectId);
    projects.add(row.projectId);
  }
  const id = origins.get(selection.origin);
  if (!id) throw new Error('[memorix-sdk] Unregistered remote project');
  return { kind: 'git', id, label: id };
}
