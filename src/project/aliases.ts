/**
 * Project Alias Registry
 *
 * Solves the "project identity split" problem: the same project gets different
 * projectIds depending on which IDE detects it (git remote vs local path vs placeholder).
 *
 * Maintains a registry file (~/.memorix/data/.project-aliases.json) that groups
 * all known IDs for the same physical project under one canonical ID.
 *
 * Canonical ID priority: git remote > local > placeholder
 *
 * Matching heuristics (any match → same project):
 *   1. Same normalized rootPath
 *   2. Same git remote URL
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { ProjectInfo } from '../types.js';

const DEFAULT_DATA_DIR = process.env.MEMORIX_DATA_DIR || path.join(os.homedir(), '.memorix', 'data');
const ALIAS_FILE = '.project-aliases.json';

/** A group of project IDs that all refer to the same physical project */
export interface AliasGroup {
  /** The best-known ID for this project (git remote > local > placeholder) */
  canonical: string;
  /** All known IDs including canonical */
  aliases: string[];
  /** All known root paths (normalized) for this project */
  rootPaths: string[];
  /** Git remote URL if known */
  gitRemote?: string;
  /** Set only when every link was established by project registration. */
  identityVerified?: boolean;
}

interface AliasRegistry {
  version: 1;
  groups: AliasGroup[];
}

/** In-memory cache of the registry */
let registryCache: AliasRegistry | null = null;
let registryDir: string | null = null;

/**
 * Normalize a root path for comparison.
 * - Forward slashes
 * - Lowercase on Windows
 * - No trailing slash
 */
function normalizePath(p: string): string {
  let normalized = p.replace(/\\/g, '/').replace(/\/+$/, '');
  if (process.platform === 'win32') {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

/**
 * Determine the priority of a project ID prefix.
 * Higher = better canonical candidate.
 */
function idPriority(id: string): number {
  if (id.startsWith('untracked/')) return 0;
  if (id.startsWith('local/')) return 1;
  // Git remote-based IDs (e.g., "user/repo") have no prefix → highest priority
  return 2;
}

/**
 * Get the alias registry file path.
 */
function getRegistryPath(baseDir?: string): string {
  return path.join(baseDir ?? registryDir ?? DEFAULT_DATA_DIR, ALIAS_FILE);
}

/**
 * Load the alias registry from disk.
 */
async function loadRegistry(baseDir?: string): Promise<AliasRegistry> {
  if (registryCache) return registryCache;
  try {
    const data = await fs.readFile(getRegistryPath(baseDir), 'utf-8');
    const parsed = JSON.parse(data);
    if (parsed.version === 1 && Array.isArray(parsed.groups)) {
      registryCache = parsed;
      return registryCache!;
    }
  } catch { /* file doesn't exist yet */ }
  registryCache = { version: 1, groups: [] };
  return registryCache;
}

/**
 * Save the alias registry to disk.
 */
async function saveRegistry(baseDir?: string): Promise<void> {
  if (!registryCache) return;
  const filePath = getRegistryPath(baseDir);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(registryCache, null, 2), 'utf-8');
}

/**
 * Find an existing alias group that matches the given project info.
 *
 * Match criteria (any one is sufficient):
 *   1. Group already contains this exact ID
 *   2. Group has a matching normalized rootPath
 *   3. Group has a matching gitRemote
 */
function findMatchingGroup(
  registry: AliasRegistry,
  projectInfo: ProjectInfo,
): AliasGroup | null {
  const normalizedRoot = normalizePath(projectInfo.rootPath);

  for (const group of registry.groups) {
    // Match by ID
    if (group.aliases.includes(projectInfo.id)) return group;

    // Match by rootPath
    if (group.rootPaths.some((rp) => rp === normalizedRoot)) return group;

    // Match by git remote
    if (projectInfo.gitRemote && group.gitRemote && group.gitRemote === projectInfo.gitRemote) {
      return group;
    }
  }

  return null;
}

/**
 * Select the best canonical ID from a list of aliases.
 * Priority: git remote-based > local > placeholder
 */
function selectCanonical(aliases: string[]): string {
  return [...aliases].sort((a, b) => idPriority(b) - idPriority(a))[0];
}

/**
 * Register a detected project in the alias registry.
 *
 * If the project matches an existing group, merges the new ID/rootPath into it.
 * If not, creates a new group.
 *
 * Returns the **canonical** project ID that should be used for storage and search.
 *
 * @param projectInfo - The detected project info from detectProject()
 * @param baseDir - Override data directory (for testing)
 * @returns The canonical project ID
 */
export async function registerAlias(projectInfo: ProjectInfo, baseDir?: string): Promise<string> {
  const registry = await loadRegistry(baseDir);
  const normalizedRoot = normalizePath(projectInfo.rootPath);

  const existingGroup = findMatchingGroup(registry, projectInfo);

  if (existingGroup) {
    // Merge into existing group
    let changed = false;

    if (!existingGroup.aliases.includes(projectInfo.id)) {
      // A new ID matched a root or remote. This proves the link to a
      // singleton, but cannot retroactively validate a legacy group.
      if (existingGroup.aliases.length === 1) existingGroup.identityVerified = true;
      existingGroup.aliases.push(projectInfo.id);
      changed = true;
    }

    if (!existingGroup.rootPaths.includes(normalizedRoot)) {
      existingGroup.rootPaths.push(normalizedRoot);
      changed = true;
    }

    if (projectInfo.gitRemote && !existingGroup.gitRemote) {
      existingGroup.gitRemote = projectInfo.gitRemote;
      changed = true;
    }

    // Re-evaluate canonical (maybe we just learned a git remote ID)
    const newCanonical = selectCanonical(existingGroup.aliases);
    if (newCanonical !== existingGroup.canonical) {
      existingGroup.canonical = newCanonical;
      changed = true;
    }

    if (changed) {
      await saveRegistry(baseDir);
    }

    return existingGroup.canonical;
  }

  // Create new group
  const newGroup: AliasGroup = {
    canonical: projectInfo.id,
    aliases: [projectInfo.id],
    rootPaths: [normalizedRoot],
    ...(projectInfo.gitRemote ? { gitRemote: projectInfo.gitRemote } : {}),
  };
  registry.groups.push(newGroup);
  await saveRegistry(baseDir);

  return newGroup.canonical;
}

/**
 * Resolve all known aliases for a project ID.
 *
 * Used in search to expand the projectId filter so that observations stored
 * under any alias are found regardless of which IDE stored them.
 *
 * @returns Array of all known IDs for the same project, or [projectId] if no aliases found.
 */
export async function resolveAliases(projectId: string, baseDir?: string): Promise<string[]> {
  const registry = await loadRegistry(baseDir);

  for (const group of registry.groups) {
    if (group.aliases.includes(projectId) || group.canonical === projectId) {
      return [...group.aliases];
    }
  }

  return [projectId];
}

/**
 * Get the canonical ID for a project ID.
 *
 * @returns The canonical ID, or the input ID if no alias group found.
 */
export async function getCanonicalId(projectId: string, baseDir?: string): Promise<string> {
  const registry = await loadRegistry(baseDir);

  for (const group of registry.groups) {
    if (group.aliases.includes(projectId) || group.canonical === projectId) {
      return group.canonical;
    }
  }

  return projectId;
}

/**
 * Get all alias groups (for dashboard/debug).
 */
export async function getAllAliasGroups(baseDir?: string): Promise<AliasGroup[]> {
  const registry = await loadRegistry(baseDir);
  return registry.groups;
}

/** Old name-only groups lack provenance. Keep their registry entries intact
 * but never rewrite their records to an owner ID on startup. */
export function canMigrateAliases(group: AliasGroup): boolean {
  return group.identityVerified === true ||
    [group.canonical, ...group.aliases].every(id => idPriority(id) < 2);
}

/** Only legacy local/foo and untracked/foo placeholders can pair by name.
 * Remote identities require registration with a matching root or remote. */
export async function autoMergeByBaseName(
  observedIds: string[],
  baseDir?: string,
): Promise<number> {
  const byBaseName = new Map<string, string[]>();
  for (const id of new Set(observedIds)) {
    const match = /^(?:local|untracked)\/([^/]+)$/.exec(id);
    if (!match) continue;
    const ids = byBaseName.get(match[1]) ?? [];
    ids.push(id);
    byBaseName.set(match[1], ids);
  }

  const registry = await loadRegistry(baseDir);
  let mergeCount = 0;
  for (const ids of byBaseName.values()) {
    if (ids.length !== 2) continue;
    const groups = registry.groups.filter(group =>
      ids.some(id => group.canonical === id || group.aliases.includes(id)),
    );
    // Do not join existing projects or absorb a remote via a local alias.
    if (groups.length > 1) continue;
    const group = groups[0];
    if (group) {
      if (group.gitRemote || !ids.includes(group.canonical) ||
          group.aliases.some(id => !ids.includes(id)) ||
          ids.every(id => group.aliases.includes(id))) continue;
      group.aliases = ids;
      group.canonical = selectCanonical(ids);
      group.identityVerified = false;
    } else {
      registry.groups.push({ canonical: selectCanonical(ids), aliases: ids, rootPaths: [] });
    }
    mergeCount++;
  }

  if (mergeCount > 0) await saveRegistry(baseDir);
  return mergeCount;
}

/**
 * Initialize the alias registry with a data directory.
 * Should be called once during server startup.
 */
export function initAliasRegistry(dataDir: string): void {
  registryDir = dataDir;
  registryCache = null; // Force reload from new location
}

/**
 * Reset the in-memory cache (for testing).
 */
export function resetAliasCache(): void {
  registryCache = null;
}
