/**
 * Domain-Agnostic Memory Anchor Abstraction
 *
 * Coding agents anchor memory to a Git repository (`git`), while embodied
 * robotics, edge hardware, and non-Git workspaces anchor memory to a stable
 * device/environment identity (`device`) or explicit workspace (`workspace`).
 *
 * Anchor IDs use disjoint prefixes (`device/...`, `workspace/...`) so they
 * never collide with Git `owner/repo` project IDs inside a shared SQLite store.
 */

import path from 'node:path';

export type MemoryAnchorKind = 'git' | 'device' | 'workspace';

export interface MemoryAnchor {
  kind: MemoryAnchorKind;
  /** Canonical scope ID stored in SQLite `projectId` column */
  id: string;
  /** Human-readable display label */
  label: string;
  /** Optional local filesystem root (Git worktree or edge workspace directory) */
  rootPath?: string;
  /** Embodied/edge device identifier (for kind === 'device') */
  deviceId?: string;
  /** Physical environment / deployment site identifier (e.g. 'lab-floor-2', 'kitchen') */
  environmentId?: string;
  /** Optional key-value metadata (hardware model, firmware, ROS domain, etc.) */
  metadata?: Record<string, string>;
}

const MAX_SEGMENT_LEN = 64;

function normalizeAnchorSegment(raw: string, fieldName: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`${fieldName} must be a non-empty string`);
  }
  const slug = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, MAX_SEGMENT_LEN);
  if (!slug) {
    throw new Error(`${fieldName} must contain at least one alphanumeric character`);
  }
  return slug;
}

export function createGitMemoryAnchor(project: {
  id: string;
  name?: string;
  rootPath: string;
}): MemoryAnchor {
  const id = project.id.trim();
  if (!id) throw new Error('Git anchor requires a non-empty project id');
  return {
    kind: 'git',
    id,
    label: project.name?.trim() || id,
    rootPath: path.resolve(project.rootPath),
  };
}

export interface CreateDeviceAnchorInput {
  deviceId: string;
  environmentId?: string;
  rootPath?: string;
  label?: string;
  metadata?: Record<string, string>;
}

/**
 * Create a non-Git memory anchor for embodied robots, edge devices, or
 * hardware agents (e.g. Jetson, Raspberry Pi, ROS2 nodes, smart hardware).
 */
export function createDeviceMemoryAnchor(input: CreateDeviceAnchorInput): MemoryAnchor {
  const deviceSlug = normalizeAnchorSegment(input.deviceId, 'deviceId');
  const envSlug = input.environmentId?.trim()
    ? normalizeAnchorSegment(input.environmentId, 'environmentId')
    : undefined;

  const id = envSlug ? `device/${deviceSlug}/${envSlug}` : `device/${deviceSlug}`;
  const label = input.label?.trim() || (envSlug ? `${deviceSlug}@${envSlug}` : deviceSlug);

  return {
    kind: 'device',
    id,
    label,
    deviceId: deviceSlug,
    ...(envSlug ? { environmentId: envSlug } : {}),
    ...(input.rootPath ? { rootPath: path.resolve(input.rootPath) } : {}),
    ...(input.metadata ? { metadata: { ...input.metadata } } : {}),
  };
}

export interface CreateWorkspaceAnchorInput {
  workspaceId: string;
  rootPath: string;
  label?: string;
  metadata?: Record<string, string>;
}

/** Create a non-Git local directory workspace anchor. */
export function createWorkspaceMemoryAnchor(input: CreateWorkspaceAnchorInput): MemoryAnchor {
  const slug = normalizeAnchorSegment(input.workspaceId, 'workspaceId');
  return {
    kind: 'workspace',
    id: `workspace/${slug}`,
    label: input.label?.trim() || slug,
    rootPath: path.resolve(input.rootPath),
    ...(input.metadata ? { metadata: { ...input.metadata } } : {}),
  };
}

export function isDeviceMemoryAnchor(anchor: Pick<MemoryAnchor, 'kind' | 'id'>): boolean {
  return anchor.kind === 'device' || anchor.id.startsWith('device/');
}
