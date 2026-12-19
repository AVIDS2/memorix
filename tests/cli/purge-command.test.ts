import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import memoryCommand from '../../src/cli/commands/memory.js';
import purgeCommand from '../../src/cli/commands/purge.js';
import { getAllObservations, resetObservationRuntime } from '../../src/memory/observations.js';
import { initObservationStore, getObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { getProjectDataDir } from '../../src/store/persistence.js';
import { LongTermMemoryStore } from '../../src/memory/long-term-store.js';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';
import { resetSessionStore } from '../../src/store/session-store.js';
import { resetTeamStore } from '../../src/team/team-store.js';
import { resetDb } from '../../src/store/orama-store.js';

/**
 * Purge exam: wiping memories must have a real CLI entry with an honest
 * confirmation gate. Project-scoped purge leaves other projects alone;
 * --all archives everything. Deterministic, offline, no LLM.
 */

async function runCommand(command: any, args: Record<string, unknown>) {
  const logs: string[] = [];
  const errors: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...parts) => logs.push(parts.map(String).join(' ')));
  const errorSpy = vi.spyOn(console, 'error').mockImplementation((...parts) => errors.push(parts.map(String).join(' ')));
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    await command.run?.({ args, rawArgs: [], cmd: command } as any);
    return { stdout: logs.join('\n'), stderr: errors.join('\n'), exitCode: process.exitCode ?? 0 };
  } finally {
    process.exitCode = previousExitCode;
    logSpy.mockRestore();
    errorSpy.mockRestore();
  }
}

describe('purge command exam', () => {
  const originalCwd = process.cwd();
  const originalDataDir = process.env.MEMORIX_DATA_DIR;
  const originalEmbedding = process.env.MEMORIX_EMBEDDING;
  const originalHydrationThreshold = process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD;
  let root = '';
  let projectA = '';
  let projectB = '';
  let dataDir = '';

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'memorix-purge-'));
    projectA = path.join(root, 'project-a');
    projectB = path.join(root, 'project-b');
    dataDir = path.join(root, 'data');
    for (const project of [projectA, projectB]) {
      mkdirSync(project, { recursive: true });
      writeFileSync(path.join(project, 'README.md'), '# test\n', 'utf8');
      execSync('git init', { cwd: project, stdio: 'ignore' });
      execSync('git config user.email test@example.com', { cwd: project, stdio: 'ignore' });
      execSync('git config user.name "Memorix Test"', { cwd: project, stdio: 'ignore' });
    }
    process.chdir(projectA);
    process.env.MEMORIX_DATA_DIR = dataDir;
    process.env.MEMORIX_EMBEDDING = 'off';
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    if (originalDataDir === undefined) delete process.env.MEMORIX_DATA_DIR;
    else process.env.MEMORIX_DATA_DIR = originalDataDir;
    if (originalEmbedding === undefined) delete process.env.MEMORIX_EMBEDDING;
    else process.env.MEMORIX_EMBEDDING = originalEmbedding;
    if (originalHydrationThreshold === undefined) delete process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD;
    else process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD = originalHydrationThreshold;
    resetObservationRuntime();
    resetObservationStore();
    resetSessionStore();
    resetTeamStore();
    await resetDb();
    closeAllDatabases();
    rmSync(root, { recursive: true, force: true });
  });

  async function simulateFreshProcess(): Promise<void> {
    resetObservationRuntime();
    resetObservationStore();
    resetSessionStore();
    resetTeamStore();
    await resetDb();
    closeAllDatabases();
  }

  async function activeObservationCount(projectRoot: string): Promise<number> {
    const { detectProject } = await import('../../src/project/detector.js');
    const project = detectProject(projectRoot)!;
    const dir = await getProjectDataDir(project.id);
    await initObservationStore(dir);
    return (await getObservationStore().loadByProject(project.id, { status: 'active' })).length;
  }

  it('refuses to purge in a non-interactive shell without --yes', async () => {
    const stored = await runCommand(memoryCommand, {
      _: ['store'],
      title: 'Purge gate observation',
      text: 'Must survive the refused purge.',
      entity: 'purge',
      type: 'decision',
      json: true,
    });
    expect(stored.exitCode).toBe(0);

    const refused = await runCommand(purgeCommand, { json: true });
    expect(refused.exitCode).not.toBe(0);
    expect(await activeObservationCount(projectA)).toBe(1);
  });

  it('purges the current project but leaves other projects intact', { timeout: 30_000 }, async () => {
    const stored = await runCommand(memoryCommand, {
      _: ['store'],
      title: 'Purge target observation',
      text: 'Belongs to project A and must be purged.',
      entity: 'purge',
      type: 'decision',
      json: true,
    });
    expect(stored.exitCode).toBe(0);
    const durable = await runCommand(memoryCommand, {
      _: ['long-term', 'add'],
      title: 'Purge target durable',
      text: 'A durable record that purge must retire.',
      json: true,
    });
    expect(durable.exitCode).toBe(0);
    expect(JSON.parse(durable.stdout).memory.state).toBe('qualified');

    process.chdir(projectB);
    const other = await runCommand(memoryCommand, {
      _: ['store'],
      title: 'Other project observation',
      text: 'Belongs to project B and must survive.',
      entity: 'purge',
      type: 'decision',
      json: true,
    });
    expect(other.exitCode).toBe(0);
    process.chdir(projectA);

    const purged = await runCommand(purgeCommand, { yes: true, json: true });
    expect(purged.exitCode).toBe(0);
    const report = JSON.parse(purged.stdout);
    expect(report.observationsArchived).toBeGreaterThanOrEqual(1);
    expect(report.longTermArchived).toBeGreaterThanOrEqual(1);

    expect(await activeObservationCount(projectA)).toBe(0);
    expect(await activeObservationCount(projectB)).toBe(1);

    const listed = await runCommand(memoryCommand, { _: ['long-term', 'list'], json: true });
    expect(JSON.parse(listed.stdout).memories).toHaveLength(0);
  });

  it('retires all matching long-term records beyond the 500-row browse cap and leaves unrelated scopes alone', async () => {
    const created = await runCommand(memoryCommand, {
      _: ['long-term', 'add'], title: 'Seed memory', text: 'Review the old policy.', json: true,
    });
    const seed = JSON.parse(created.stdout).memory;
    const dir = await getProjectDataDir(seed.originProjectId);
    const store = new LongTermMemoryStore();
    await store.init(dir);
    store.transaction(() => {
      for (let i = 0; i < 505; i++) store.insert({ ...seed, id: 'target-' + i });
      store.insert({ ...seed, id: 'foreign', originProjectId: 'other/project' });
      store.insert({ ...seed, id: 'retired', state: 'superseded' });
    });
    await simulateFreshProcess();
    const result = await runCommand(purgeCommand, { yes: true, json: true });
    expect(JSON.parse(result.stdout).longTermArchived).toBe(506);
    await store.init(dir);
    expect(store.get('foreign')?.state).toBe('qualified');
    expect(store.get('retired')?.state).toBe('superseded');
    const second = await runCommand(purgeCommand, { yes: true, json: true });
    expect(JSON.parse(second.stdout).longTermArchived).toBe(0);
    const all = await runCommand(purgeCommand, { all: true, yes: true, json: true });
    expect(JSON.parse(all.stdout).longTermArchived).toBe(1);
  });

  it('surfaces an archive error instead of claiming success and can be retried', async () => {
    const created = await runCommand(memoryCommand, {
      _: ['long-term', 'add'], title: 'Failed archive', text: 'Keep my original record.', json: true,
    });
    const memory = JSON.parse(created.stdout).memory;
    const db = getDatabase(await getProjectDataDir(memory.originProjectId));
    db.exec("CREATE TEMP TRIGGER block_archive BEFORE UPDATE ON long_term_memories BEGIN SELECT RAISE(ABORT, 'blocked for test'); END");
    await expect(runCommand(purgeCommand, { yes: true, json: true })).rejects.toThrow(/blocked for test/);
    db.exec('DROP TRIGGER block_archive');
    const retry = await runCommand(purgeCommand, { yes: true, json: true });
    expect(JSON.parse(retry.stdout).longTermArchived).toBe(1);
  });

  it('freezes membership, rechecks scope, and ignores new writes during a purge', async () => {
    const seed = JSON.parse((await runCommand(memoryCommand, {
      _: ['store'], title: 'Before snapshot', text: 'Added before confirmation.', json: true,
    })).stdout).observation;
    const db = getDatabase(await getProjectDataDir(seed.projectId));
    db.prepare(`INSERT INTO observations (id, entityName, type, title, projectId, createdAt)
      VALUES (?, 'test', 'decision', 'Moving', ?, ?)`).run(seed.id + 1, seed.projectId, seed.createdAt);
    db.exec(`CREATE TEMP TRIGGER change_after_snapshot AFTER UPDATE OF status ON observations
      WHEN NEW.title = 'Before snapshot' BEGIN
        INSERT INTO observations (entityName, type, title, projectId, createdAt)
          VALUES ('test', 'decision', 'Concurrent', NEW.projectId, NEW.createdAt);
        UPDATE observations SET projectId = 'other/scope' WHERE title = 'Moving';
      END`);
    const result = await runCommand(purgeCommand, { yes: true, json: true });
    expect(JSON.parse(result.stdout).observationsArchived).toBe(1);
    expect(db.prepare("SELECT title FROM observations WHERE status = 'active' ORDER BY title").all()
      .map((o: { title: string }) => o.title)).toEqual(['Concurrent', 'Moving']);
  });

  it('rolls back only a failed observation batch, drops its snapshot, and resumes on retry', async () => {
    const seed = JSON.parse((await runCommand(memoryCommand, {
      _: ['store'], title: 'Checkpoint', text: 'Seed a full batch.', json: true,
    })).stdout).observation;
    const db = getDatabase(await getProjectDataDir(seed.projectId));
    const insert = db.prepare(`INSERT INTO observations (entityName, type, title, projectId, createdAt)
      VALUES ('test', 'decision', 'More', ?, ?)`);
    db.transaction(() => {
      for (let i = 0; i < 139; i++) insert.run(seed.projectId, seed.createdAt);
    })();
    db.exec(`CREATE TEMP TRIGGER fail_later BEFORE UPDATE OF status ON observations
      WHEN (SELECT COUNT(*) FROM observations WHERE status = 'archived') = 130
      BEGIN SELECT RAISE(ABORT, 'archive interrupted'); END`);
    await expect(runCommand(purgeCommand, { yes: true, json: true })).rejects.toThrow(/archive interrupted/);
    expect(db.prepare("SELECT count(*) AS n FROM observations WHERE status = 'archived'").get().n).toBe(128);
    expect(db.prepare("SELECT name FROM sqlite_temp_master WHERE type='table' AND name LIKE 'purge_%'").all()).toEqual([]);
    db.exec('DROP TRIGGER fail_later');
    const retry = await runCommand(purgeCommand, { yes: true, json: true });
    expect(JSON.parse(retry.stdout).observationsArchived).toBe(12);
  });

  it('--all purges every project', async () => {
    for (const [cwd, title] of [[projectA, 'A observation'], [projectB, 'B observation']] as const) {
      process.chdir(cwd);
      const stored = await runCommand(memoryCommand, {
        _: ['store'],
        title,
        text: title + ' for the all-purge exam.',
        entity: 'purge',
        type: 'decision',
        json: true,
      });
      expect(stored.exitCode).toBe(0);
    }
    process.chdir(projectA);

    const purged = await runCommand(purgeCommand, { all: true, yes: true, json: true });
    expect(purged.exitCode).toBe(0);
    expect(JSON.parse(purged.stdout).observationsArchived).toBeGreaterThanOrEqual(2);
    expect(await activeObservationCount(projectA)).toBe(0);
    expect(await activeObservationCount(projectB)).toBe(0);
  });

  it('archives durable observations in a fresh CLI runtime and skips already-archived rows', async () => {
    const storedA = await runCommand(memoryCommand, {
      _: ['store'],
      title: 'Cold process target observation',
      text: 'Must be archived even when purge runs in a fresh CLI process.',
      entity: 'purge',
      type: 'decision',
      json: true,
    });
    expect(storedA.exitCode).toBe(0);

    const storedResolvedA = await runCommand(memoryCommand, {
      _: ['store'],
      title: 'Cold process resolved observation',
      text: 'Resolved observations should still transition to archived during purge.',
      entity: 'purge',
      type: 'decision',
      json: true,
    });
    expect(storedResolvedA.exitCode).toBe(0);
    const resolvedId = JSON.parse(storedResolvedA.stdout).observation.id;
    const resolved = await runCommand(memoryCommand, {
      _: ['resolve', String(resolvedId)],
      status: 'resolved',
      json: true,
    });
    expect(resolved.exitCode).toBe(0);

    process.chdir(projectB);
    const storedB = await runCommand(memoryCommand, {
      _: ['store'],
      title: 'Cold process other project observation',
      text: 'Must survive project A purge and be archived by --all.',
      entity: 'purge',
      type: 'decision',
      json: true,
    });
    expect(storedB.exitCode).toBe(0);
    process.chdir(projectA);

    await simulateFreshProcess();

    const firstPurge = await runCommand(purgeCommand, { yes: true, json: true });
    expect(firstPurge.exitCode).toBe(0);
    expect(JSON.parse(firstPurge.stdout).observationsArchived).toBe(2);
    expect(await activeObservationCount(projectA)).toBe(0);
    expect(await activeObservationCount(projectB)).toBe(1);

    await simulateFreshProcess();

    const secondPurge = await runCommand(purgeCommand, { yes: true, json: true });
    expect(secondPurge.exitCode).toBe(0);
    expect(JSON.parse(secondPurge.stdout).observationsArchived).toBe(0);

    await simulateFreshProcess();

    const purgeAll = await runCommand(purgeCommand, { all: true, yes: true, json: true });
    expect(purgeAll.exitCode).toBe(0);
    expect(JSON.parse(purgeAll.stdout).observationsArchived).toBe(1);
    expect(await activeObservationCount(projectB)).toBe(0);
  });

  it('archives project observations in large-corpus lazy mode without hydrating all projects', async () => {
    process.env.MEMORIX_ORAMA_HYDRATION_THRESHOLD = '2';

    for (const title of ['Lazy A observation 1', 'Lazy A observation 2']) {
      const stored = await runCommand(memoryCommand, {
        _: ['store'],
        title,
        text: `${title} stored in project A.`,
        entity: 'purge',
        type: 'decision',
        json: true,
      });
      expect(stored.exitCode).toBe(0);
    }

    process.chdir(projectB);
    const storedB = await runCommand(memoryCommand, {
      _: ['store'],
      title: 'Lazy B observation',
      text: 'Stored in project B to keep total rows above lazy hydration threshold.',
      entity: 'purge',
      type: 'decision',
      json: true,
    });
    expect(storedB.exitCode).toBe(0);
    process.chdir(projectA);

    await simulateFreshProcess();

    const purged = await runCommand(purgeCommand, { yes: true, json: true });
    expect(purged.exitCode).toBe(0);
    expect(JSON.parse(purged.stdout).observationsArchived).toBe(2);
    expect(getAllObservations()).toHaveLength(0);
    expect(await activeObservationCount(projectA)).toBe(0);
    expect(await activeObservationCount(projectB)).toBe(1);
  });
});
