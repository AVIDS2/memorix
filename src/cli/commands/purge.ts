/**
 * CLI Command: memorix purge
 *
 * Retire memories from retrieval. Project-scoped by default; --all covers
 * every project. Observations and long-term records are archived (never
 * hard-deleted) so the audit trail survives. Refuses to run outside a
 * terminal without --yes.
 */

import { defineCommand } from 'citty';
import { detectProject } from '../../project/detector.js';
import { getProjectDataDir } from '../../store/persistence.js';
import { enterEnvProjectRoot } from './operator-shared.js';

export default defineCommand({
  meta: {
    name: 'purge',
    description: 'Retire memories from retrieval (current project by default, --all for every project)',
  },
  args: {
    all: {
      type: 'boolean',
      description: 'Purge every project instead of the current one',
      default: false,
    },
    yes: {
      type: 'boolean',
      description: 'Skip the interactive confirmation',
      default: false,
    },
    json: {
      type: 'boolean',
      description: 'Emit a machine-readable result',
      default: false,
    },
  },
  async run({ args }) {
    const purgeAll = Boolean(args.all);
    const yes = Boolean(args.yes);
    const asJson = Boolean(args.json);

    // Confirmation gate first: a destructive wipe never proceeds in a
    // non-interactive shell without an explicit --yes.
    if (!yes && !process.stdin.isTTY) {
      console.error('[ERROR] Non-interactive environment. Add --yes to confirm.');
      console.error('[ERROR] Refusing to purge memories without confirmation.');
      process.exitCode = 1;
      return;
    }

    let projectId: string | null = null;
    let projectRoot: string | undefined;
    if (!purgeAll) {
      try {
        enterEnvProjectRoot();
      } catch (err) {
        console.error(`[ERROR] ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = 1;
        return;
      }
      const project = detectProject();
      if (!project) {
        console.error('[ERROR] No .git found — run from a project directory or pass --all.');
        process.exitCode = 1;
        return;
      }
      projectId = project.id;
      projectRoot = project.rootPath;
    }

    if (!yes) {
      const readline = await import('node:readline');
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const question = purgeAll
        ? 'Retire ALL memories from every project? (y/N) '
        : `Retire all memories for project ${projectId} (${projectRoot})? (y/N) `;
      const answer = await new Promise<string>((resolve) => rl.question(question, resolve));
      rl.close();
      if (answer.trim().toLowerCase() !== 'y') {
        console.log('Cancelled.');
        return;
      }
    }

    const dataDir = await getProjectDataDir(projectId ?? '');
    const { purgeTargets } = await import('../../store/purge-targets.js');
    const { initObservations, resolveObservations } = await import('../../memory/observations.js');
    const { LongTermMemoryStore } = await import('../../memory/long-term-store.js');
    const { archiveLongTermBatch } = await import('../../memory/long-term.js');
    await initObservations(dataDir, {
      skipCorpusLoad: true,
      embeddingWriteMode: 'deferred',
      ...(projectRoot ? { projectRoot } : {}),
    });

    const longTermStore = new LongTermMemoryStore();
    await longTermStore.init(dataDir);
    let archived = 0;
    let longTermArchived = 0;
    const reason = purgeAll ? 'purge --all' : 'purge (project) ' + projectId;
    for (const page of purgeTargets(dataDir, projectId)) {
      const targets = new Map(page.flatMap(row =>
        row.observationId === null ? [] : [[row.observationId, row] as const]));
      if (targets.size) {
        const batch = await resolveObservations([...targets.keys()], 'archived', { purgeTargets: targets });
        archived += batch.resolved.length;
      }
      if (targets.size !== page.length) longTermArchived += archiveLongTermBatch(longTermStore, page, reason);
    }

    const result = {
      scope: purgeAll ? 'all' : projectId,
      observationsArchived: archived,
      longTermArchived,
    };
    if (asJson) {
      console.log(JSON.stringify(result));
    } else {
      console.log(
        `[OK] Purged ${purgeAll ? 'all projects' : result.scope}: archived ${archived} observations and ${longTermArchived} long-term memories.`,
      );
    }
  },
});
