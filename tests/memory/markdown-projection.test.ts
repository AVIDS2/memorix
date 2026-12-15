import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { initObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { resetDb } from '../../src/store/orama-store.js';
import {
  getProjectObservations,
  initObservations,
  resetObservationRuntime,
  resolveObservations,
  storeObservation,
} from '../../src/memory/observations.js';
import {
  createManualLongTermMemory,
  promoteObservationToLongTermMemory,
} from '../../src/memory/long-term.js';
import {
  PROJECTION_MANIFEST_FILENAME,
  projectMemoryToMarkdown,
} from '../../src/memory/markdown-projection.js';
import { parseFrontmatter } from '../../src/utils/frontmatter.js';

describe('Transparent Auditable Markdown Projection', () => {
  let dataDir = '';
  let outDir = '';
  let prevEmbedding: string | undefined;
  const projectId = 'org/md-projection-test';

  beforeEach(async () => {
    prevEmbedding = process.env.MEMORIX_EMBEDDING;
    process.env.MEMORIX_EMBEDDING = 'off';
    dataDir = await mkdtemp(path.join(tmpdir(), 'memorix-md-data-'));
    outDir = await mkdtemp(path.join(tmpdir(), 'memorix-md-out-'));
    await initObservationStore(dataDir);
    await initObservations(dataDir);
  });

  afterEach(async () => {
    await resetDb();
    resetObservationRuntime();
    resetObservationStore();
    closeAllDatabases();
    if (prevEmbedding === undefined) delete process.env.MEMORIX_EMBEDDING;
    else process.env.MEMORIX_EMBEDDING = prevEmbedding;
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    if (outDir) await rm(outDir, { recursive: true, force: true });
  });

  it('projects observations, long-term memories, Bi-Temporal metadata, wikilinks, and evidence cards deterministically', async () => {
    const oldDecision = await storeObservation({
      entityName: 'Auth Gateway',
      type: 'decision',
      title: 'Use session cookies for dashboard',
      narrative: 'Initial cookie design for local dashboard.',
      facts: ['Cookies expire after 24h'],
      filesModified: ['src/auth/session.ts'],
      concepts: ['auth', 'cookies'],
      projectId,
      validFrom: '2026-01-01T00:00:00.000Z',
    });

    const newDecision = await storeObservation({
      entityName: 'Auth Gateway',
      type: 'decision',
      title: 'Use bearer tokens for dashboard',
      narrative: 'Replaced session cookies with short-lived bearer tokens.',
      facts: ['Bearer tokens rotate every 15m'],
      filesModified: ['src/auth/token.ts'],
      concepts: ['auth', 'tokens'],
      projectId,
      validFrom: '2026-06-01T00:00:00.000Z',
    });

    await resolveObservations([oldDecision.observation.id], 'resolved', {
      supersededBy: newDecision.observation.id,
      validUntil: '2026-06-01T00:00:00.000Z',
    });

    // Personal memory owned by another agent must NOT leak into projection for an unauthenticated reader.
    await storeObservation({
      entityName: 'Private Scratch',
      type: 'discovery',
      title: 'Secret personal scratchpad',
      narrative: 'Only visible to agent-alpha.',
      projectId,
      visibility: 'personal',
      createdByAgentId: 'agent-alpha',
    });

    await promoteObservationToLongTermMemory({
      dataDir,
      observation: newDecision.observation,
      scope: 'project',
      kind: 'semantic',
      tags: ['security'],
      applicability: 'Applies to all local HTTP APIs',
    });

    await createManualLongTermMemory({
      dataDir,
      projectId,
      scope: 'project',
      kind: 'procedural',
      title: 'Verify CI before tagging release',
      content: 'Always verify all 7 cross-platform CI jobs pass before cutting a release tag.',
      facts: ['Windows, Linux, and macOS suites must pass'],
      tags: ['release'],
    });

    // 1. Dry-run previews creation without writing anything to disk.
    const dry = await projectMemoryToMarkdown({
      projectId,
      dataDir,
      outDir,
      observations: getProjectObservations(projectId),
      reader: { isTeamMember: false },
      includeInactive: true,
      dryRun: true,
    });
    expect(dry.dryRun).toBe(true);
    expect(dry.created.length).toBeGreaterThanOrEqual(6);
    expect(dry.stats.observations).toBe(2); // personal observation excluded
    expect(dry.stats.longTermMemories).toBe(2);
    await expect(readFile(path.join(outDir, 'INDEX.md'), 'utf8')).rejects.toThrow();

    // 2. Real projection writes INDEX, entities, observations, long-term, and manifest.
    const first = await projectMemoryToMarkdown({
      projectId,
      dataDir,
      outDir,
      observations: getProjectObservations(projectId),
      reader: { isTeamMember: false },
      includeInactive: true,
    });
    expect(first.created.length).toBe(dry.created.length);
    expect(first.updated).toEqual([]);
    expect(first.removed).toEqual([]);

    const indexContent = await readFile(path.join(outDir, 'INDEX.md'), 'utf8');
    expect(indexContent).toContain('[[entities/auth-gateway-');
    expect(indexContent).toContain('[[observations/obs-');
    expect(indexContent).toContain('[[long-term/semantic/ltm-');
    expect(indexContent).toContain('[[long-term/procedural/ltm-');
    expect(indexContent).not.toContain('Secret personal scratchpad');

    const oldObsRel = first.created.find((p) => p.startsWith(`observations/obs-${oldDecision.observation.id}-`))!;
    const oldObsRaw = await readFile(path.join(outDir, ...oldObsRel.split('/')), 'utf8');
    const oldParsed = parseFrontmatter(oldObsRaw);
    expect(oldParsed.data.valid_from).toBe('2026-01-01T00:00:00.000Z');
    expect(oldParsed.data.valid_until).toBe('2026-06-01T00:00:00.000Z');
    expect(oldParsed.data.superseded_by).toBe(newDecision.observation.id);
    expect(oldObsRaw).toContain(`obs-#${newDecision.observation.id}`);
    expect(oldObsRaw).toContain('## Evidence Provenance');

    const newObsRel = first.created.find((p) => p.startsWith(`observations/obs-${newDecision.observation.id}-`))!;
    const newObsRaw = await readFile(path.join(outDir, ...newObsRel.split('/')), 'utf8');
    expect(newObsRaw).toContain('## Promoted Long-Term Memories');
    expect(newObsRaw).toContain('[[long-term/semantic/ltm-');

    // 3. Second run with identical state is 100% idempotent (0 writes).
    const second = await projectMemoryToMarkdown({
      projectId,
      dataDir,
      outDir,
      observations: getProjectObservations(projectId),
      reader: { isTeamMember: false },
      includeInactive: true,
    });
    expect(second.created).toEqual([]);
    expect(second.updated).toEqual([]);
    expect(second.removed).toEqual([]);
    expect(second.unchanged.length).toBe(first.created.length);

    // 4. User-authored notes in outDir are preserved while stale projected files are cleaned up.
    const userNotePath = path.join(outDir, 'MY_NOTES.md');
    await writeFile(userNotePath, '# Personal review note\nDo not delete.\n', 'utf8');

    const activeOnly = await projectMemoryToMarkdown({
      projectId,
      dataDir,
      outDir,
      observations: getProjectObservations(projectId),
      reader: { isTeamMember: false },
      includeInactive: false,
    });
    expect(activeOnly.removed).toContain(oldObsRel);
    await expect(readFile(path.join(outDir, ...oldObsRel.split('/')), 'utf8')).rejects.toThrow();
    expect(await readFile(userNotePath, 'utf8')).toContain('Do not delete.');

    const manifestRaw = await readFile(path.join(outDir, PROJECTION_MANIFEST_FILENAME), 'utf8');
    const manifest = JSON.parse(manifestRaw) as { files: Record<string, string> };
    expect(manifest.files[oldObsRel]).toBeUndefined();
    expect(manifest.files['INDEX.md']).toBeTruthy();
  });
});
