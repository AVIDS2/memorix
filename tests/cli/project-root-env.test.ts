import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const clack = vi.hoisted(() => ({
  confirm: vi.fn(async () => true),
  intro: vi.fn(),
  outro: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
  isCancel: (value: unknown) => typeof value === 'symbol',
}));
vi.mock('@clack/prompts', () => clack);

const readlineQuestion = vi.hoisted(() => vi.fn());
vi.mock('node:readline', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:readline')>(),
  createInterface: () => ({
    question: (text: string, reply: (answer: string) => void) => { readlineQuestion(text); reply('n'); },
    close: () => {},
  }),
}));

import memoryCommand from '../../src/cli/commands/memory.js';
import purgeCommand from '../../src/cli/commands/purge.js';
import ingestCommitCommand from '../../src/cli/commands/ingest-commit.js';
import ingestLogCommand from '../../src/cli/commands/ingest-log.js';
import { detectProject } from '../../src/project/detector.js';
import { resetObservationRuntime } from '../../src/memory/observations.js';
import type { Observation } from '../../src/types.js';
import { initObservationStore, getObservationStore, resetObservationStore } from '../../src/store/obs-store.js';
import { getProjectDataDir } from '../../src/store/persistence.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { resetSessionStore } from '../../src/store/session-store.js';
import { resetTeamStore } from '../../src/team/team-store.js';
import { resetDb } from '../../src/store/orama-store.js';

async function runCommand(command: any, args: Record<string, unknown>) {
  const logs: string[] = [];
  const errors: string[] = [];
  const exitCodes: number[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...parts) => logs.push(parts.map(String).join(' ')));
  const errorSpy = vi.spyOn(console, 'error').mockImplementation((...parts) => errors.push(parts.map(String).join(' ')));
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: number) => {
    exitCodes.push(typeof code === 'number' ? code : 0);
    return undefined as never;
  });
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    await command.run?.({ args, rawArgs: [], cmd: command } as any);
    return {
      stdout: logs.join('\n'),
      stderr: errors.join('\n'),
      exitCode: exitCodes.at(-1) ?? process.exitCode ?? 0,
    };
  } finally {
    process.exitCode = previousExitCode;
    exitSpy.mockRestore();
    logSpy.mockRestore();
    errorSpy.mockRestore();
  }
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'README.md'), '# test\n', 'utf8');
  execSync('git init', { cwd: dir, stdio: 'ignore' });
  execSync('git config user.email test@example.com', { cwd: dir, stdio: 'ignore' });
  execSync('git config user.name "Memorix Test"', { cwd: dir, stdio: 'ignore' });
  execSync('git add README.md', { cwd: dir, stdio: 'ignore' });
  execSync('git commit -m "Initial repository setup"', { cwd: dir, stdio: 'ignore' });
}

function commitFile(dir: string, name: string, subject: string): string {
  writeFileSync(path.join(dir, name), `${subject}\nline two\nline three\nline four\n`, 'utf8');
  execSync(`git add ${name}`, { cwd: dir, stdio: 'ignore' });
  execSync(`git commit -m "${subject}"`, { cwd: dir, stdio: 'ignore' });
  return execSync('git rev-parse HEAD', { cwd: dir, encoding: 'utf8' }).trim();
}

describe('CLI project root environment resolution', () => {
  const originalCwd = process.cwd();
  const originalDataDir = process.env.MEMORIX_DATA_DIR;
  const originalEmbedding = process.env.MEMORIX_EMBEDDING;
  const originalProjectRoot = process.env.MEMORIX_PROJECT_ROOT;
  const originalCliProjectRoot = process.env.MEMORIX_CLI_PROJECT_ROOT;
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;
  let root = '';
  let projectA = '';
  let projectB = '';

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'memorix-project-root-env-'));
    projectA = path.join(root, 'project-a');
    projectB = path.join(root, 'project-b');
    initRepo(projectA);
    initRepo(projectB);
    process.chdir(projectA);
    process.env.MEMORIX_DATA_DIR = path.join(root, 'data');
    process.env.MEMORIX_EMBEDDING = 'off';
    delete process.env.MEMORIX_PROJECT_ROOT;
    delete process.env.MEMORIX_CLI_PROJECT_ROOT;
    clack.confirm.mockReset();
    clack.confirm.mockResolvedValue(true);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    if (originalDataDir === undefined) delete process.env.MEMORIX_DATA_DIR;
    else process.env.MEMORIX_DATA_DIR = originalDataDir;
    if (originalEmbedding === undefined) delete process.env.MEMORIX_EMBEDDING;
    else process.env.MEMORIX_EMBEDDING = originalEmbedding;
    if (originalProjectRoot === undefined) delete process.env.MEMORIX_PROJECT_ROOT;
    else process.env.MEMORIX_PROJECT_ROOT = originalProjectRoot;
    if (originalCliProjectRoot === undefined) delete process.env.MEMORIX_CLI_PROJECT_ROOT;
    else process.env.MEMORIX_CLI_PROJECT_ROOT = originalCliProjectRoot;
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
    resetObservationRuntime();
    resetObservationStore();
    resetSessionStore();
    resetTeamStore();
    await resetDb();
    closeAllDatabases();
    rmSync(root, { recursive: true, force: true });
  });

  async function seedObservation(projectDir: string, title: string): Promise<void> {
    const previousCwd = process.cwd();
    const previousEnv = process.env.MEMORIX_PROJECT_ROOT;
    delete process.env.MEMORIX_PROJECT_ROOT;
    process.chdir(projectDir);
    try {
      const result = await runCommand(memoryCommand, {
        _: ['store'],
        title,
        text: `${title} stored for the project-root env exam.`,
        entity: 'root-env',
        type: 'decision',
        json: true,
      });
      expect(result.exitCode).toBe(0);
    } finally {
      process.chdir(previousCwd);
      if (previousEnv === undefined) delete process.env.MEMORIX_PROJECT_ROOT;
      else process.env.MEMORIX_PROJECT_ROOT = previousEnv;
    }
  }

  async function activeObservations(projectRoot: string): Promise<Observation[]> {
    const project = detectProject(projectRoot)!;
    const dir = await getProjectDataDir(project.id);
    await initObservationStore(dir);
    return getObservationStore().loadByProject(project.id, { status: 'active' });
  }

  it('purge targets MEMORIX_PROJECT_ROOT instead of the current directory', async () => {
    await seedObservation(projectA, 'Alpha purge survivor');
    await seedObservation(projectB, 'Beta purge target');
    const idA = detectProject(projectA)!.id;
    const idB = detectProject(projectB)!.id;

    process.chdir(projectA);
    process.env.MEMORIX_PROJECT_ROOT = projectB;

    const result = await runCommand(purgeCommand, { yes: true, json: true });
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.scope).toBe(idB);
    expect(report.scope).not.toBe(idA);
    expect(report.observationsArchived).toBe(1);
    expect(await activeObservations(projectA)).toHaveLength(1);
    expect(await activeObservations(projectB)).toHaveLength(0);
  });

  it('ingest commit reads the commit, config, and project from MEMORIX_PROJECT_ROOT', async () => {
    const hashA = commitFile(projectA, 'alpha.txt', 'Alpha feature stays out of memory');
    const hashB = commitFile(projectB, 'beta.txt', 'Beta feature belongs in beta memory');
    writeFileSync(path.join(projectA, 'memorix.yml'), 'git:\n  noiseKeywords:\n    - Beta\n', 'utf8');
    writeFileSync(path.join(projectB, 'memorix.yml'), 'git:\n  noiseKeywords:\n    - Alpha\n', 'utf8');

    process.chdir(projectA);
    process.env.MEMORIX_PROJECT_ROOT = projectB;

    const result = await runCommand(ingestCommitCommand, { ref: 'HEAD' });
    expect(result.exitCode).toBe(0);
    const observationsB = await activeObservations(projectB);
    const hashesB = observationsB.map((observation) => observation.commitHash);
    expect(hashesB).toContain(hashB);
    expect(hashesB).not.toContain(hashA);
    expect(await activeObservations(projectA)).toHaveLength(0);
  });

  it('purge follows a link inside another repository to the real MEMORIX_PROJECT_ROOT', async () => {
    await seedObservation(projectA, 'Alpha observation must survive');
    await seedObservation(projectB, 'Linked beta observation');
    const idB = detectProject(projectB)!.id;
    const nested = path.join(projectB, 'nested');
    mkdirSync(nested);
    // The parents of the link lead to A, the link target belongs to B.
    const link = path.join(projectA, 'linked-beta');
    symlinkSync(nested, link, process.platform === 'win32' ? 'junction' : 'dir');

    process.chdir(projectA);
    process.env.MEMORIX_PROJECT_ROOT = link;

    const result = await runCommand(purgeCommand, { yes: true, json: true });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).scope).toBe(idB);
    expect(await activeObservations(projectA)).toHaveLength(1);
    expect(await activeObservations(projectB)).toHaveLength(0);
  });

  it('still rejects the home directory when $HOME itself is a link', async () => {
    const homeRepo = path.join(root, 'real-home');
    initRepo(homeRepo);
    await seedObservation(homeRepo, 'Linked home observation');
    const homeLink = path.join(root, 'home-link');
    symlinkSync(homeRepo, homeLink, process.platform === 'win32' ? 'junction' : 'dir');
    process.env.HOME = homeLink;
    process.env.USERPROFILE = homeLink;
    mkdirSync(path.join(homeRepo, 'child'));

    const spellings = [homeLink, homeRepo, path.join(homeLink, 'child')];
    if (process.platform === 'win32') spellings.push(homeRepo.toUpperCase());
    for (const requested of spellings) {
      process.env.MEMORIX_PROJECT_ROOT = requested;
      const result = await runCommand(purgeCommand, { yes: true, json: true });
      expect(result.exitCode).toBe(1);
    }
    expect(await activeObservations(homeRepo)).toHaveLength(1);
  });

  it('rejects a MEMORIX_PROJECT_ROOT that points at the home repository without writing', async () => {
    const homeRepo = path.join(root, 'home-repo');
    initRepo(homeRepo);
    const homeHash = commitFile(homeRepo, 'home.txt', 'Home feature commit must stay untouched');
    await seedObservation(homeRepo, 'Home repository observation');

    process.env.HOME = homeRepo;
    process.env.USERPROFILE = homeRepo;
    process.chdir(projectA);
    process.env.MEMORIX_PROJECT_ROOT = homeRepo;

    const purgeResult = await runCommand(purgeCommand, { yes: true, json: true });
    expect(purgeResult.exitCode).toBe(1);
    expect(purgeResult.stderr).toContain('Refusing to bind $HOME as a project root');
    const afterPurge = await activeObservations(homeRepo);
    expect(afterPurge).toHaveLength(1);

    const commitResult = await runCommand(ingestCommitCommand, { ref: 'HEAD' });
    expect(commitResult.exitCode).toBe(1);
    expect(commitResult.stderr).toContain('Refusing to bind $HOME as a project root');
    expect((await activeObservations(homeRepo)).map((observation) => observation.commitHash))
      .not.toContain(homeHash);

    const logResult = await runCommand(ingestLogCommand, { count: '2' });
    expect(logResult.exitCode).toBe(1);
    expect(logResult.stderr).toContain('Refusing to bind $HOME as a project root');
    const afterIngest = await activeObservations(homeRepo);
    expect(afterIngest).toHaveLength(1);
    expect(afterIngest.map((observation) => observation.commitHash)).not.toContain(homeHash);
  });

  it('purge confirmation names the project that MEMORIX_PROJECT_ROOT selected', async () => {
    await seedObservation(projectB, 'Beta observation kept after cancel');
    process.chdir(projectA);
    process.env.MEMORIX_PROJECT_ROOT = projectB;
    readlineQuestion.mockClear();
    const originalIsTTY = process.stdin.isTTY;
    process.stdin.isTTY = true;
    try {
      const result = await runCommand(purgeCommand, {});
      expect(result.stdout).toContain('Cancelled.');
    } finally {
      process.stdin.isTTY = originalIsTTY;
    }
    expect(readlineQuestion).toHaveBeenCalledTimes(1);
    expect(readlineQuestion.mock.calls[0][0]).toContain(detectProject(projectB)!.id);
    expect(await activeObservations(projectB)).toHaveLength(1);
  });

  it('ingest commit --auto (post-commit hook) stays on the committed repository', async () => {
    const hashA = commitFile(projectA, 'alpha.txt', 'Alpha hook commit is recorded in alpha');
    commitFile(projectB, 'beta.txt', 'Beta commit is not touched by the alpha hook');

    process.chdir(projectA);
    process.env.MEMORIX_PROJECT_ROOT = projectB;

    const result = await runCommand(ingestCommitCommand, { auto: true });
    expect(result.exitCode).toBe(0);
    expect((await activeObservations(projectA)).map((observation) => observation.commitHash)).toEqual([hashA]);
    expect(await activeObservations(projectB)).toHaveLength(0);
  });

  it('resolves a relative MEMORIX_PROJECT_ROOT once, even when the command runs again', async () => {
    const hashB = commitFile(projectB, 'beta.txt', 'Beta relative path commit');
    process.chdir(projectA);
    process.env.MEMORIX_PROJECT_ROOT = path.join('..', 'project-b');

    for (let run = 0; run < 2; run++) {
      expect((await runCommand(ingestCommitCommand, { ref: 'HEAD' })).exitCode).toBe(0);
    }
    expect((await activeObservations(projectB)).map((observation) => observation.commitHash)).toEqual([hashB]);
    expect(await activeObservations(projectA)).toHaveLength(0);
  });

  it('treats an empty MEMORIX_PROJECT_ROOT as unset', async () => {
    const hashA = commitFile(projectA, 'alpha.txt', 'Alpha commit with an empty variable');
    process.chdir(projectA);
    process.env.MEMORIX_PROJECT_ROOT = '';

    expect((await runCommand(ingestCommitCommand, { ref: 'HEAD' })).exitCode).toBe(0);
    expect((await activeObservations(projectA)).map((observation) => observation.commitHash)).toEqual([hashA]);
  });

  it('ingest log reads commits and stores memories in MEMORIX_PROJECT_ROOT', async () => {
    const hashA = commitFile(projectA, 'alpha.txt', 'Alpha log commit must stay local');
    const hashB = commitFile(projectB, 'beta.txt', 'Beta log commit should be ingested');

    process.chdir(projectA);
    process.env.MEMORIX_PROJECT_ROOT = projectB;

    const result = await runCommand(ingestLogCommand, { count: '1' });
    expect(result.exitCode).toBe(0);
    const observationsB = await activeObservations(projectB);
    const hashesB = observationsB.map((observation) => observation.commitHash);
    expect(hashesB).toContain(hashB);
    expect(hashesB).not.toContain(hashA);
    expect(await activeObservations(projectA)).toHaveLength(0);
  });

  it('without MEMORIX_PROJECT_ROOT purge still targets the current project from a subdirectory', async () => {
    await seedObservation(projectA, 'Unset variable alpha observation');
    await seedObservation(projectB, 'Unset variable beta observation');
    const idA = detectProject(projectA)!.id;
    const subdir = path.join(projectA, 'nested', 'child');
    mkdirSync(subdir, { recursive: true });

    process.chdir(subdir);
    const result = await runCommand(purgeCommand, { yes: true, json: true });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).scope).toBe(idA);
    expect(await activeObservations(projectA)).toHaveLength(0);
    expect(await activeObservations(projectB)).toHaveLength(1);
  });

  it('without MEMORIX_PROJECT_ROOT ingest commit and ingest log still target the current project', async () => {
    const olderHash = commitFile(projectA, 'one.txt', 'Alpha first feature commit');
    const latestHash = commitFile(projectA, 'two.txt', 'Alpha second feature commit');

    process.chdir(projectA);
    const commitResult = await runCommand(ingestCommitCommand, { auto: true });
    expect(commitResult.exitCode).toBe(0);
    const logResult = await runCommand(ingestLogCommand, { count: '2' });
    expect(logResult.exitCode).toBe(0);

    const observationsA = await activeObservations(projectA);
    expect(observationsA.map((observation) => observation.commitHash).sort())
      .toEqual([olderHash, latestHash].sort());
    expect(await activeObservations(projectB)).toHaveLength(0);
  });

  it('purge keeps the existing no-git error message and exit code without MEMORIX_PROJECT_ROOT', async () => {
    const notRepo = path.join(root, 'not-a-repo');
    mkdirSync(notRepo, { recursive: true });
    process.chdir(notRepo);

    const result = await runCommand(purgeCommand, { yes: true });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('[ERROR] No .git found — run from a project directory or pass --all.');
  });

  it('purge --all does not resolve the project root and still purges every project', async () => {
    await seedObservation(projectA, 'Purge all alpha observation');
    await seedObservation(projectB, 'Purge all beta observation');
    const outside = path.join(root, 'outside');
    mkdirSync(outside, { recursive: true });
    process.chdir(outside);
    process.env.MEMORIX_PROJECT_ROOT = path.join(root, 'missing-project');

    const result = await runCommand(purgeCommand, { all: true, yes: true, json: true });
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.scope).toBe('all');
    expect(report.observationsArchived).toBe(2);
    expect(await activeObservations(projectA)).toHaveLength(0);
    expect(await activeObservations(projectB)).toHaveLength(0);
  });
});
