/**
 * Transparent, Auditable Markdown Projection View
 *
 * Projects SQLite canonical memory records (observations, long-term memories,
 * and evidence provenance) into a deterministic, Git/Obsidian-friendly tree of
 * Markdown files with YAML frontmatter, Bi-Temporal metadata, and bidirectional
 * [[wikilinks]].
 *
 * Design invariants:
 * - SQLite remains the single canonical source of truth.
 * - Projection is strictly deterministic and idempotent: unchanged files are
 *   not rewritten on repeat runs.
 * - Cleanup only removes files tracked by `.projection-manifest.json`, so
 *   user-authored notes in the same folder are never touched.
 * - Privacy boundaries (`filterReadableObservations` + `listLongTermMemories`)
 *   are enforced before projection so personal memories never leak.
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Observation, ObservationReader } from '../types.js';
import type { EvidenceCardRecord } from '../store/evidence-store.js';
import { EvidenceCardStore } from '../store/evidence-store.js';
import { atomicWriteFile } from '../store/file-lock.js';
import { stringifyFrontmatter } from '../utils/frontmatter.js';
import { filterReadableObservations } from './visibility.js';
import { listLongTermMemories } from './long-term.js';
import { resolveLocalMemoryOwner } from './owner.js';
import type { LongTermMemory, LongTermMemoryEvidence } from './long-term-types.js';

export const PROJECTION_MANIFEST_FILENAME = '.projection-manifest.json';
const PROJECTION_SCHEMA_VERSION = 1;

export interface ProjectionLongTermItem {
  memory: LongTermMemory;
  evidence: LongTermMemoryEvidence[];
}

export interface PlannedProjectionFile {
  relativePath: string;
  content: string;
  sha256: string;
}

export interface MarkdownProjectionPlan {
  projectId: string;
  files: PlannedProjectionFile[];
  stats: {
    observations: number;
    longTermMemories: number;
    entities: number;
    evidenceCards: number;
    totalFiles: number;
  };
}

export interface ProjectionManifest {
  schemaVersion: number;
  projectId: string;
  files: Record<string, string>;
}

export interface PlanMarkdownProjectionInput {
  projectId: string;
  observations: Observation[];
  longTermMemories?: ProjectionLongTermItem[];
  evidenceCards?: EvidenceCardRecord[];
  includeInactive?: boolean;
}

export interface ProjectMemoryToMarkdownOptions {
  projectRoot?: string;
  projectId: string;
  dataDir: string;
  outDir: string;
  observations: Observation[];
  reader?: ObservationReader;
  includeInactive?: boolean;
  dryRun?: boolean;
}

export interface ProjectMemoryToMarkdownResult {
  projectId: string;
  outDir: string;
  dryRun: boolean;
  created: string[];
  updated: string[];
  unchanged: string[];
  removed: string[];
  stats: MarkdownProjectionPlan['stats'];
}

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function slugify(value: string, fallback = 'item', maxLength = 48): string {
  const normalized = value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return normalized || fallback;
}

function shortStableHash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 8);
}

function entityRelativePath(entityName: string): string {
  const base = slugify(entityName, 'entity', 40);
  const suffix = shortStableHash(entityName.trim().toLowerCase());
  return `entities/${base}-${suffix}.md`;
}

function observationRelativePath(obs: Observation): string {
  const slug = slugify(obs.title || obs.entityName || `obs-${obs.id}`, `obs-${obs.id}`, 44);
  return `observations/obs-${obs.id}-${slug}.md`;
}

function longTermRelativePath(memory: LongTermMemory): string {
  const shortId = slugify(memory.id.slice(0, 12), 'ltm', 16);
  const slug = slugify(memory.title, 'memory', 40);
  return `long-term/${memory.kind}/ltm-${shortId}-${slug}.md`;
}

function wikiTarget(relativePath: string): string {
  return relativePath.replace(/\.md$/i, '');
}

function wikilink(relativePath: string, label?: string): string {
  const target = wikiTarget(relativePath);
  if (!label || label === target) return `[[${target}]]`;
  const safeLabel = label.replace(/[|\[\]\r\n]+/g, ' ').trim();
  return safeLabel ? `[[${target}|${safeLabel}]]` : `[[${target}]]`;
}

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n+/g, ' ').trim();
}

function isObservationActiveForProjection(obs: Observation): boolean {
  const status = obs.status ?? 'active';
  if (status !== 'active') return false;
  if (obs.supersededBy !== undefined && obs.supersededBy > 0) return false;
  return true;
}

function isLongTermActiveForProjection(memory: LongTermMemory): boolean {
  return memory.state !== 'archived' && memory.state !== 'superseded';
}

function renderObservationFile(
  obs: Observation,
  entityPath: string,
  obsPathById: Map<number, string>,
  evidenceCard: EvidenceCardRecord | undefined,
  linkedLongTerm: Array<{ item: ProjectionLongTermItem; relPath: string }>,
): string {
  const validFrom = obs.validFrom ?? obs.createdAt;
  const frontmatter: Record<string, unknown> = {
    kind: 'observation',
    id: obs.id,
    project_id: obs.projectId,
    entity: obs.entityName,
    type: obs.type,
    status: obs.status ?? 'active',
    visibility: obs.visibility ?? 'project',
    created_at: obs.createdAt,
    ...(obs.updatedAt ? { updated_at: obs.updatedAt } : {}),
    valid_from: validFrom,
    ...(obs.validUntil ? { valid_until: obs.validUntil } : {}),
    ...(obs.supersededBy ? { superseded_by: obs.supersededBy } : {}),
    ...(obs.topicKey ? { topic_key: obs.topicKey } : {}),
    ...(obs.source ? { source: obs.source } : {}),
    ...(obs.concepts.length > 0 ? { tags: [...obs.concepts].sort() } : {}),
    ...(obs.filesModified.length > 0 ? { files: [...obs.filesModified].sort() } : {}),
    ...(evidenceCard
      ? {
          evidence_freshness: evidenceCard.freshness,
          evidence_verification: evidenceCard.verification,
        }
      : {}),
    ...(obs.spatialContext?.zone ? { spatial_zone: obs.spatialContext.zone } : {}),
    ...(obs.spatialContext?.frameId ? { spatial_frame: obs.spatialContext.frameId } : {}),
    ...(obs.executionOutcome?.status ? { execution_outcome: obs.executionOutcome.status } : {}),
  };

  const lines: string[] = [];
  lines.push(`# ${obs.title}`);
  lines.push('');
  lines.push(`> Entity: ${wikilink(entityPath, obs.entityName)} · Type: \`${obs.type}\` · Status: \`${obs.status ?? 'active'}\` · Visibility: \`${obs.visibility ?? 'project'}\``);
  lines.push('');

  lines.push('## Bi-Temporal Validity');
  lines.push('');
  lines.push('| Field | Value |');
  lines.push('| --- | --- |');
  lines.push(`| Valid From | \`${validFrom}\` |`);
  lines.push(`| Valid Until | ${obs.validUntil ? `\`${obs.validUntil}\`` : '_open (current)_'} |`);
  if (obs.supersededBy) {
    const replacementPath = obsPathById.get(obs.supersededBy);
    const replacementDisplay = replacementPath
      ? wikilink(replacementPath, `obs-#${obs.supersededBy}`)
      : `\`obs-#${obs.supersededBy}\``;
    lines.push(`| Superseded By | ${replacementDisplay} |`);
  } else {
    lines.push('| Superseded By | _none_ |');
  }
  lines.push(`| Recorded At | \`${obs.createdAt}\` |`);
  if (obs.updatedAt) {
    lines.push(`| Updated At | \`${obs.updatedAt}\` |`);
  }
  lines.push('');

  lines.push('## Narrative');
  lines.push('');
  lines.push(obs.narrative.trim() || '_No narrative recorded._');
  lines.push('');

  if (obs.facts.length > 0) {
    lines.push('## Key Facts');
    lines.push('');
    for (const fact of obs.facts) {
      lines.push(`- ${fact}`);
    }
    lines.push('');
  }

  if (obs.filesModified.length > 0) {
    lines.push('## Files');
    lines.push('');
    for (const file of [...obs.filesModified].sort()) {
      lines.push(`- \`${file}\``);
    }
    lines.push('');
  }

  if (obs.concepts.length > 0) {
    lines.push('## Concepts');
    lines.push('');
    lines.push([...obs.concepts].sort().map((concept) => `\`${concept}\``).join(' '));
    lines.push('');
  }

  if (obs.spatialContext || obs.executionOutcome) {
    lines.push('## Embodiment Context');
    lines.push('');
    if (obs.spatialContext) {
      const sc = obs.spatialContext;
      const parts = [
        sc.zone ? `Zone: \`${sc.zone}\`` : '',
        sc.location ? `Location: \`${sc.location}\`` : '',
        sc.frameId ? `Frame: \`${sc.frameId}\`` : '',
        sc.anchorEntity ? `Anchor: \`${sc.anchorEntity}\`` : '',
        sc.pose
          ? `Pose: \`(${sc.pose.x}, ${sc.pose.y}, ${sc.pose.z}${sc.pose.yaw !== undefined ? `, yaw=${sc.pose.yaw}` : ''})\``
          : '',
      ].filter(Boolean);
      if (parts.length > 0) lines.push(`- **Spatial**: ${parts.join(' · ')}`);
    }
    if (obs.executionOutcome) {
      const eo = obs.executionOutcome;
      const parts = [
        `Status: \`${eo.status}\``,
        eo.rewardSignal !== undefined ? `Reward: \`${eo.rewardSignal}\`` : '',
        eo.taskId ? `Task: \`${eo.taskId}\`` : '',
        eo.note ? `Note: ${eo.note}` : '',
      ].filter(Boolean);
      lines.push(`- **Outcome**: ${parts.join(' · ')}`);
    }
    lines.push('');
  }

  if (evidenceCard) {
    lines.push('## Evidence Provenance');
    lines.push('');
    lines.push(`- **Source**: \`${evidenceCard.sourceKind}\` (\`${evidenceCard.sourceRef}\`)`);
    lines.push(`- **Verification**: \`${evidenceCard.verification}\` · **Freshness**: \`${evidenceCard.freshness}\``);
    if (evidenceCard.staleReason) {
      lines.push(`- **Stale Reason**: ${evidenceCard.staleReason}`);
    }
    if (evidenceCard.locator) {
      lines.push(`- **Locator**: \`${evidenceCard.locator}\``);
    }
    lines.push('');
  }

  if (linkedLongTerm.length > 0) {
    lines.push('## Promoted Long-Term Memories');
    lines.push('');
    for (const entry of linkedLongTerm) {
      lines.push(`- ${wikilink(entry.relPath, entry.item.memory.title)} (\`${entry.item.memory.kind}\` / \`${entry.item.memory.state}\`)`);
    }
    lines.push('');
  }

  return stringifyFrontmatter(`${lines.join('\n').trimEnd()}\n`, frontmatter);
}

function parseObservationRefId(referenceId: string, projectId: string): number | undefined {
  const trimmed = referenceId.trim();
  const scoped = /^(?:observation|obs):(.+):(\d+)$/i.exec(trimmed);
  if (scoped) {
    if (scoped[1] !== projectId) return undefined;
    const id = Number.parseInt(scoped[2], 10);
    return Number.isSafeInteger(id) ? id : undefined;
  }
  const atScoped = /^(?:observation|obs):(\d+)@(.+)$/i.exec(trimmed);
  if (atScoped) {
    if (atScoped[2] !== projectId) return undefined;
    const id = Number.parseInt(atScoped[1], 10);
    return Number.isSafeInteger(id) ? id : undefined;
  }
  const plain = /^(?:(?:observation|obs)[:#-]?|#)?(\d+)$/i.exec(trimmed);
  if (plain) {
    const id = Number.parseInt(plain[1], 10);
    return Number.isSafeInteger(id) ? id : undefined;
  }
  return undefined;
}

function renderLongTermFile(
  item: ProjectionLongTermItem,
  obsPathById: Map<number, string>,
  ltmPathById: Map<string, string>,
): string {
  const { memory, evidence } = item;
  const frontmatter: Record<string, unknown> = {
    kind: 'long-term-memory',
    id: memory.id,
    project_id: memory.originProjectId,
    memory_kind: memory.kind,
    scope: memory.scope,
    state: memory.state,
    portability: memory.portability,
    created_at: memory.createdAt,
    updated_at: memory.updatedAt,
    ...(memory.archivedAt ? { archived_at: memory.archivedAt } : {}),
    ...(memory.supersededBy ? { superseded_by: memory.supersededBy } : {}),
    ...(memory.tags.length > 0 ? { tags: [...memory.tags].sort() } : {}),
  };

  const lines: string[] = [];
  lines.push(`# ${memory.title}`);
  lines.push('');
  lines.push(`> Kind: \`${memory.kind}\` · Scope: \`${memory.scope}\` · State: \`${memory.state}\` · Portability: \`${memory.portability}\``);
  lines.push('');

  if (memory.supersededBy) {
    const replacementPath = ltmPathById.get(memory.supersededBy);
    const replacementLink = replacementPath
      ? wikilink(replacementPath, memory.supersededBy)
      : `\`${memory.supersededBy}\``;
    lines.push(`> Superseded by: ${replacementLink}`);
    lines.push('');
  }

  lines.push('## Summary');
  lines.push('');
  lines.push(memory.content.trim());
  lines.push('');

  if (memory.applicability) {
    lines.push('## Applicability');
    lines.push('');
    lines.push(memory.applicability.trim());
    lines.push('');
  }

  if (memory.facts.length > 0) {
    lines.push('## Key Facts');
    lines.push('');
    for (const fact of memory.facts) {
      lines.push(`- ${fact}`);
    }
    lines.push('');
  }

  if (evidence.length > 0) {
    lines.push('## Evidence Provenance');
    lines.push('');
    for (const ref of evidence) {
      if (ref.kind === 'observation') {
        const obsId = parseObservationRefId(ref.referenceId, memory.originProjectId);
        const obsPath = obsId !== undefined ? obsPathById.get(obsId) : undefined;
        const target = obsPath ? wikilink(obsPath, `obs-#${obsId}`) : `\`${ref.referenceId}\``;
        lines.push(`- [${ref.relation}] Observation ${target}`);
      } else {
        const locator = ref.locator ? ` (${ref.locator})` : '';
        lines.push(`- [${ref.relation}] \`${ref.kind}\`: \`${ref.referenceId}\`${locator}`);
      }
    }
    lines.push('');
  }

  return stringifyFrontmatter(`${lines.join('\n').trimEnd()}\n`, frontmatter);
}

function renderEntityFile(
  projectId: string,
  entityName: string,
  entityObservations: Array<{ obs: Observation; relPath: string }>,
): string {
  const files = new Set<string>();
  const concepts = new Set<string>();
  for (const { obs } of entityObservations) {
    for (const f of obs.filesModified) files.add(f);
    for (const c of obs.concepts) concepts.add(c);
  }

  const frontmatter: Record<string, unknown> = {
    kind: 'entity',
    project_id: projectId,
    entity: entityName,
    observation_count: entityObservations.length,
    ...(concepts.size > 0 ? { tags: [...concepts].sort() } : {}),
  };

  const lines: string[] = [];
  lines.push(`# ${entityName}`);
  lines.push('');
  lines.push(`> Back to ${wikilink('INDEX.md', 'Memory Index')}`);
  lines.push('');

  lines.push('## Observations');
  lines.push('');
  lines.push('| ID | Type | Status | Valid From | Valid Until | Note |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const { obs, relPath } of entityObservations) {
    const validFrom = obs.validFrom ?? obs.createdAt;
    const validUntil = obs.validUntil ?? 'open';
    lines.push(
      `| #${obs.id} | \`${obs.type}\` | \`${obs.status ?? 'active'}\` | \`${validFrom}\` | \`${validUntil}\` | ${wikilink(relPath, escapeTableCell(obs.title))} |`,
    );
  }
  lines.push('');

  if (files.size > 0) {
    lines.push('## Referenced Files');
    lines.push('');
    for (const file of [...files].sort()) {
      lines.push(`- \`${file}\``);
    }
    lines.push('');
  }

  if (concepts.size > 0) {
    lines.push('## Concepts');
    lines.push('');
    lines.push([...concepts].sort().map((c) => `\`${c}\``).join(' '));
    lines.push('');
  }

  return stringifyFrontmatter(`${lines.join('\n').trimEnd()}\n`, frontmatter);
}

function renderIndexFile(input: {
  projectId: string;
  includeInactive: boolean;
  entities: Array<{ name: string; relPath: string; count: number }>;
  observations: Array<{ obs: Observation; relPath: string; entityPath: string }>;
  longTerm: Array<{ item: ProjectionLongTermItem; relPath: string }>;
}): string {
  const frontmatter: Record<string, unknown> = {
    kind: 'memory-index',
    project_id: input.projectId,
    include_inactive: input.includeInactive,
    observation_count: input.observations.length,
    long_term_count: input.longTerm.length,
    entity_count: input.entities.length,
  };

  const lines: string[] = [];
  lines.push(`# Memorix Memory Projection — ${input.projectId}`);
  lines.push('');
  lines.push('> Auto-generated, read-only Markdown view derived from the canonical SQLite store. Safe to inspect in Git or Obsidian; do not edit generated files directly.');
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push(`- **Project**: \`${input.projectId}\``);
  lines.push(`- **Entities**: ${input.entities.length}`);
  lines.push(`- **Observations**: ${input.observations.length}`);
  lines.push(`- **Long-Term Memories**: ${input.longTerm.length}`);
  lines.push('');

  if (input.entities.length > 0) {
    lines.push('## Entities');
    lines.push('');
    for (const entity of input.entities) {
      lines.push(`- ${wikilink(entity.relPath, entity.name)} (${entity.count})`);
    }
    lines.push('');
  }

  if (input.longTerm.length > 0) {
    lines.push('## Long-Term Memories');
    lines.push('');
    for (const kind of ['semantic', 'procedural', 'episodic'] as const) {
      const group = input.longTerm.filter((entry) => entry.item.memory.kind === kind);
      if (group.length === 0) continue;
      lines.push(`### ${kind.charAt(0).toUpperCase() + kind.slice(1)}`);
      lines.push('');
      for (const entry of group) {
        lines.push(`- ${wikilink(entry.relPath, entry.item.memory.title)} (\`${entry.item.memory.state}\` · \`${entry.item.memory.scope}\`)`);
      }
      lines.push('');
    }
  }

  if (input.observations.length > 0) {
    lines.push('## Observations');
    lines.push('');
    lines.push('| ID | Entity | Type | Status | Valid From | Valid Until | Title |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- |');
    for (const entry of input.observations) {
      const { obs, relPath, entityPath } = entry;
      lines.push(
        `| #${obs.id} | ${wikilink(entityPath, escapeTableCell(obs.entityName))} | \`${obs.type}\` | \`${obs.status ?? 'active'}\` | \`${obs.validFrom ?? obs.createdAt}\` | \`${obs.validUntil ?? 'open'}\` | ${wikilink(relPath, escapeTableCell(obs.title))} |`,
      );
    }
    lines.push('');
  }

  return stringifyFrontmatter(`${lines.join('\n').trimEnd()}\n`, frontmatter);
}

/**
 * Pure, deterministic planner that builds all projected Markdown files in memory.
 */
export function planMarkdownProjection(input: PlanMarkdownProjectionInput): MarkdownProjectionPlan {
  const includeInactive = input.includeInactive === true;
  const projectObs = input.observations
    .filter((obs) => obs.projectId === input.projectId)
    .filter((obs) => includeInactive || isObservationActiveForProjection(obs))
    .sort((a, b) => a.id - b.id);

  const projectLongTerm = (input.longTermMemories ?? [])
    .filter((item) => includeInactive || isLongTermActiveForProjection(item.memory))
    .sort((a, b) => a.memory.id.localeCompare(b.memory.id));

  const evidenceByObsId = new Map<number, EvidenceCardRecord>();
  for (const card of input.evidenceCards ?? []) {
    if (card.projectId !== input.projectId || card.candidateKind !== 'observation') continue;
    const obsId = Number.parseInt(card.candidateId, 10);
    if (Number.isSafeInteger(obsId)) {
      evidenceByObsId.set(obsId, card);
    }
  }

  const obsPathById = new Map<number, string>();
  for (const obs of projectObs) {
    obsPathById.set(obs.id, observationRelativePath(obs));
  }

  const ltmPathById = new Map<string, string>();
  const ltmBySourceObsId = new Map<number, Array<{ item: ProjectionLongTermItem; relPath: string }>>();
  for (const item of projectLongTerm) {
    const relPath = longTermRelativePath(item.memory);
    ltmPathById.set(item.memory.id, relPath);
    for (const ref of item.evidence) {
      if (ref.kind !== 'observation') continue;
      const obsId = parseObservationRefId(ref.referenceId, input.projectId);
      if (obsId === undefined) continue;
      const bucket = ltmBySourceObsId.get(obsId) ?? [];
      bucket.push({ item, relPath });
      ltmBySourceObsId.set(obsId, bucket);
    }
  }

  const files: PlannedProjectionFile[] = [];
  const entityBuckets = new Map<string, { name: string; relPath: string; items: Array<{ obs: Observation; relPath: string }> }>();

  const indexObservations: Array<{ obs: Observation; relPath: string; entityPath: string }> = [];

  for (const obs of projectObs) {
    const entityKey = obs.entityName.trim().toLowerCase() || 'general';
    const entityName = obs.entityName.trim() || 'general';
    const entityPath = entityRelativePath(entityName);
    const relPath = obsPathById.get(obs.id)!;

    let bucket = entityBuckets.get(entityKey);
    if (!bucket) {
      bucket = { name: entityName, relPath: entityPath, items: [] };
      entityBuckets.set(entityKey, bucket);
    }
    bucket.items.push({ obs, relPath });
    indexObservations.push({ obs, relPath, entityPath });

    const content = renderObservationFile(
      obs,
      entityPath,
      obsPathById,
      evidenceByObsId.get(obs.id),
      ltmBySourceObsId.get(obs.id) ?? [],
    );
    files.push({ relativePath: relPath, content, sha256: sha256(content) });
  }

  const sortedEntities = [...entityBuckets.values()].sort((a, b) => a.name.localeCompare(b.name));
  for (const entity of sortedEntities) {
    const content = renderEntityFile(input.projectId, entity.name, entity.items);
    files.push({ relativePath: entity.relPath, content, sha256: sha256(content) });
  }

  const indexLongTerm: Array<{ item: ProjectionLongTermItem; relPath: string }> = [];
  for (const item of projectLongTerm) {
    const relPath = ltmPathById.get(item.memory.id)!;
    indexLongTerm.push({ item, relPath });
    const content = renderLongTermFile(item, obsPathById, ltmPathById);
    files.push({ relativePath: relPath, content, sha256: sha256(content) });
  }

  const indexContent = renderIndexFile({
    projectId: input.projectId,
    includeInactive,
    entities: sortedEntities.map((e) => ({ name: e.name, relPath: e.relPath, count: e.items.length })),
    observations: indexObservations,
    longTerm: indexLongTerm,
  });
  files.push({ relativePath: 'INDEX.md', content: indexContent, sha256: sha256(indexContent) });

  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  return {
    projectId: input.projectId,
    files,
    stats: {
      observations: projectObs.length,
      longTermMemories: projectLongTerm.length,
      entities: sortedEntities.length,
      evidenceCards: evidenceByObsId.size,
      totalFiles: files.length,
    },
  };
}

async function readExistingManifest(outDir: string): Promise<ProjectionManifest | null> {
  const manifestPath = path.join(outDir, PROJECTION_MANIFEST_FILENAME);
  try {
    const raw = await readFile(manifestPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ProjectionManifest>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.files &&
      typeof parsed.files === 'object' &&
      !Array.isArray(parsed.files)
    ) {
      const files: Record<string, string> = {};
      for (const [rel, hash] of Object.entries(parsed.files)) {
        if (typeof rel === 'string' && typeof hash === 'string') {
          files[rel] = hash;
        }
      }
      return {
        schemaVersion: Number(parsed.schemaVersion) || PROJECTION_SCHEMA_VERSION,
        projectId: typeof parsed.projectId === 'string' ? parsed.projectId : '',
        files,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function isSafeRelativeProjectionPath(relPath: string): boolean {
  if (!relPath || path.isAbsolute(relPath)) return false;
  const normalized = path.posix.normalize(relPath.replace(/\\/g, '/'));
  return !normalized.startsWith('..') && normalized !== '.';
}

async function loadEvidenceCardsForObservations(
  dataDir: string,
  projectId: string,
  observations: Observation[],
): Promise<EvidenceCardRecord[]> {
  if (observations.length === 0) return [];
  try {
    const store = new EvidenceCardStore();
    await store.init(dataDir);
    const cards: EvidenceCardRecord[] = [];
    for (const obs of observations) {
      if (obs.projectId !== projectId) continue;
      const card = store.get(projectId, 'observation', String(obs.id));
      if (card) cards.push(card);
    }
    return cards;
  } catch {
    return [];
  }
}

/**
 * Project canonical SQLite memory into a deterministic Markdown directory.
 */
export async function projectMemoryToMarkdown(
  options: ProjectMemoryToMarkdownOptions,
): Promise<ProjectMemoryToMarkdownResult> {
  const reader: ObservationReader = options.reader ?? { isTeamMember: false };
  const readableObservations = filterReadableObservations(options.observations, reader);

  const owner = await resolveLocalMemoryOwner(options.dataDir, { create: false }).catch(() => null);
  const longTermMemories = await listLongTermMemories({
    projectRoot: options.projectRoot,
    dataDir: options.dataDir,
    reader: {
      projectId: options.projectId,
      ...(owner ? { ownerId: owner.id } : {}),
      ...(reader.agentId ? { agentId: reader.agentId } : {}),
      ...(reader.isTeamMember ? { isTeamMember: true } : {}),
    },
    includeInactive: options.includeInactive === true,
    limit: 500,
  }).catch(() => []);

  const evidenceCards = await loadEvidenceCardsForObservations(
    options.dataDir,
    options.projectId,
    readableObservations,
  );

  const plan = planMarkdownProjection({
    projectId: options.projectId,
    observations: readableObservations,
    longTermMemories,
    evidenceCards,
    includeInactive: options.includeInactive === true,
  });

  const outDir = path.resolve(options.outDir);
  const existingManifest = await readExistingManifest(outDir);
  const previousFiles = existingManifest?.files ?? {};

  const created: string[] = [];
  const updated: string[] = [];
  const unchanged: string[] = [];
  const removed: string[] = [];

  const nextManifestFiles: Record<string, string> = {};
  const plannedMap = new Map<string, PlannedProjectionFile>();

  for (const file of plan.files) {
    plannedMap.set(file.relativePath, file);
    nextManifestFiles[file.relativePath] = file.sha256;

    const absPath = path.join(outDir, ...file.relativePath.split('/'));
    const recordedHash = previousFiles[file.relativePath];

    let diskMatches = false;
    if (recordedHash === file.sha256) {
      try {
        const diskContent = await readFile(absPath, 'utf8');
        if (sha256(diskContent) === file.sha256) {
          diskMatches = true;
        }
      } catch {
        diskMatches = false;
      }
    }

    if (diskMatches) {
      unchanged.push(file.relativePath);
    } else if (recordedHash !== undefined) {
      updated.push(file.relativePath);
    } else {
      let existsOnDisk = false;
      try {
        const diskContent = await readFile(absPath, 'utf8');
        existsOnDisk = true;
        if (sha256(diskContent) === file.sha256) {
          unchanged.push(file.relativePath);
          continue;
        }
      } catch {
        existsOnDisk = false;
      }
      if (existsOnDisk) updated.push(file.relativePath);
      else created.push(file.relativePath);
    }
  }

  for (const prevPath of Object.keys(previousFiles).sort()) {
    if (!plannedMap.has(prevPath) && isSafeRelativeProjectionPath(prevPath)) {
      removed.push(prevPath);
    }
  }

  const dryRun = options.dryRun === true;
  if (!dryRun) {
    const manifestNeedsWrite =
      !existingManifest ||
      existingManifest.projectId !== options.projectId ||
      created.length > 0 ||
      updated.length > 0 ||
      removed.length > 0;

    if (manifestNeedsWrite) {
      await mkdir(outDir, { recursive: true });
      for (const relPath of [...created, ...updated]) {
        const planned = plannedMap.get(relPath);
        if (!planned) continue;
        const absPath = path.join(outDir, ...relPath.split('/'));
        await mkdir(path.dirname(absPath), { recursive: true });
        await atomicWriteFile(absPath, planned.content);
      }
      for (const relPath of removed) {
        const absPath = path.join(outDir, ...relPath.split('/'));
        await rm(absPath, { force: true }).catch(() => {});
      }
      const manifest: ProjectionManifest = {
        schemaVersion: PROJECTION_SCHEMA_VERSION,
        projectId: options.projectId,
        files: nextManifestFiles,
      };
      await atomicWriteFile(
        path.join(outDir, PROJECTION_MANIFEST_FILENAME),
        `${JSON.stringify(manifest, null, 2)}\n`,
      );
    }
  }

  return {
    projectId: options.projectId,
    outDir,
    dryRun,
    created,
    updated,
    unchanged,
    removed,
    stats: plan.stats,
  };
}
