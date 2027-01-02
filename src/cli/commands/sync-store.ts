/**
 * `memorix sync store <push|pull|watch|status>` — multi-device store replication.
 *
 * Separated from `memorix sync rules|workspace` (cross-agent rules) so the two
 * meanings of "sync" never collide. Store sync is opt-in and provider-agnostic;
 * the remote is selected by `MEMORIX_SYNC_PROVIDER`.
 */

import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { defineCommand } from 'citty';

import { getCliProjectContext, emitError, emitResult } from './operator-shared.js';
import { getObservationStore, initObservationStore } from '../../store/obs-store.js';
import { getProjectDataDir } from '../../store/persistence.js';
import { acquireLock, releaseLock } from '../../store/file-lock.js';
import {
  describeBlocker, runCleanup, syncCleanupMode, SyncRefusedError, type SyncCleanupReport,
} from '../../sync/cleanup.js';
import { runSync, UnshippedLocalChangeError, type RunOptions } from '../../sync/engine.js';
import { createSqliteSyncStore, type SqliteSyncStore } from '../../sync/store-port.js';
import { resolveSyncConfig, createRemote, type SyncProvider } from '../../sync/remote-factory.js';
import { USER_SYNC_SCOPE_ID } from '../../sync/namespace.js';
import { allowedSyncProjects, captureSharing, type SyncScope } from '../../sync/policy.js';
import type { SyncReport } from '../../sync/types.js';

function parseScope(raw: unknown): SyncScope {
  const value = String(raw || 'project').toLowerCase();
  if (value === 'project' || value === 'user') return value;
  throw new Error('--scope must be one of: project, user');
}

async function openSyncStore(scope: SyncScope) {
  if (scope === 'user') {
    const dataDir = await getProjectDataDir(USER_SYNC_SCOPE_ID);
    await initObservationStore(dataDir);
    return {
      projectId: USER_SYNC_SCOPE_ID,
      dataDir,
      syncStore: createSqliteSyncStore(dataDir, getObservationStore(), USER_SYNC_SCOPE_ID, { scope: 'user' }),
    };
  }
  const { project, dataDir } = await getCliProjectContext();
  await initObservationStore(dataDir);
  return {
    projectId: project.id,
    dataDir,
    syncStore: createSqliteSyncStore(dataDir, getObservationStore(), project.id),
  };
}

type StoreSyncReport = SyncReport & { cleanup?: SyncCleanupReport };

function renderCleanup(report: SyncCleanupReport): string {
  const lines = [
    `Acknowledged cleanup${report.dryRun ? ' [dry-run]' : ''}`,
    `- Applied by every device: ${report.candidates}; deleted: ${report.deleted}`,
  ];
  for (const blocker of report.blockers) lines.push(`- Kept: ${describeBlocker(blocker)}`);
  return lines.join('\n');
}

/** One sync run, followed by an occasional cleanup when that is enabled. */
async function syncOnce(
  provider: SyncProvider,
  syncStore: SqliteSyncStore,
  options: Pick<RunOptions, 'dryRun' | 'push' | 'pull'>,
): Promise<StoreSyncReport> {
  const mode = syncCleanupMode();
  const cleanup = async () => runCleanup(await createRemote(provider, syncStore.namespace()), { dryRun: false });
  const automatic = mode === 'auto' && !options.dryRun && options.push && options.pull;
  const sync = async (push: boolean) => runSync(syncStore, await createRemote(provider, syncStore.namespace()), {
    ...options, push, deviceId: syncStore.deviceId(), acknowledge: mode !== 'off',
  });
  let report: SyncReport;
  try {
    report = await sync(options.push);
  } catch (error) {
    // A full relay rejects every push. Pulling anyway lets this device
    // acknowledge, which is what allows a cleanup to make room again.
    if (mode !== 'off' && !options.dryRun && options.push && options.pull && !(error instanceof SyncRefusedError)) {
      try {
        await sync(false);
        if (automatic) await cleanup();
      } catch { /* The first error is the one to report. */ }
    }
    throw error;
  }
  return automatic && syncStore.claimCleanup() ? { ...report, cleanup: await cleanup() } : report;
}

function renderReport(report: StoreSyncReport): string {
  const lines = [
    `Store sync (${report.remote}, scope ${report.scope}) — device ${report.deviceId}${report.dryRun ? ' [dry-run]' : ''}`,
    `- Pushed changes:   ${report.pushed}`,
    `- Pulled batches:   ${report.pulledBatches}`,
    `- Applied upserts:  ${report.applied}`,
    `- Applied deletes:  ${report.tombstoned}`,
    `- Skipped (older):  ${report.skipped}`,
    `- Excluded locally:  ${report.excluded}`,
    `- Shared redacted:   ${report.redacted}`,
    `- Withheld (project not allowed): ${report.withheld}`,
    `- Captures not stored here: ${report.capturesSkipped}`,
    `- Conflicts recorded: ${report.conflicts}`,
    `- Pending outbox:    ${report.pending}`,
  ];
  if (report.dryRun && report.decisions.length > 0) {
    lines.push('', 'Decisions:');
    for (const d of report.decisions) {
      lines.push(`  ${d.syncKey} ${d.kind} -> ${d.outcome} (${d.reason})`);
    }
  }
  if (report.cleanup) lines.push('', renderCleanup(report.cleanup));
  return lines.join('\n');
}

async function withSyncLock<T>(dataDir: string, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const lock = path.join(dataDir, '.memorix-sync.lock');
  await acquireLock(lock, signal);
  try {
    signal?.throwIfAborted();
    return await run();
  } finally {
    await releaseLock(lock);
  }
}

async function watchSync(intervalMs: number, run: (signal: AbortSignal) => Promise<void>, asJson: boolean): Promise<void> {
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  let retryMs = intervalMs;
  try {
    while (!stop.signal.aborted) {
      let waitMs = intervalMs;
      try {
        await run(stop.signal);
        retryMs = intervalMs;
      } catch (err) {
        if (stop.signal.aborted) break;
        // Network and storage errors may include credentials or paths. Keep watch logs safe.
        waitMs = retryMs;
        retryMs = Math.min(retryMs * 2, 3_600_000);
        const warning = err instanceof UnshippedLocalChangeError
          ? 'Store pull paused to protect an unshipped local change; retrying'
          : err instanceof SyncRefusedError ? err.message : 'Store sync did not complete; retrying';
        console.error(asJson ? JSON.stringify({ warning, retryInSeconds: waitMs / 1000 }) : `${warning} in ${waitMs / 1000}s.`);
      }
      if (!stop.signal.aborted) {
        try {
          await delay(waitMs, undefined, { signal: stop.signal });
        } catch (err) {
          if (!stop.signal.aborted) throw err;
        }
      }
    }
  } finally {
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
  }
}

export default defineCommand({
  meta: {
    name: 'sync-store',
    description: 'Replicate the local observation store across your devices (opt-in, provider-agnostic)',
  },
  args: {
    dry: { type: 'boolean', description: 'Preview changes without writing anything', default: false },
    json: { type: 'boolean', description: 'Emit JSON', default: false },
    'push-only': { type: 'boolean', description: 'Only push local changes', default: false },
    'pull-only': { type: 'boolean', description: 'Only pull remote changes', default: false },
    through: { type: 'string', description: 'Compaction cutoff: device=sequence,device=sequence' },
    acknowledged: { type: 'boolean', description: 'Compact only what every participating device has applied', default: false },
    yes: { type: 'boolean', description: 'Confirm destructive remote compaction', default: false },
    interval: { type: 'string', description: 'Seconds between watch runs (5–3600, default 300)' },
    scope: {
      type: 'string',
      description: 'project (default: current Git project) or user (all local projects)',
      default: 'project',
    },
  },
  run: async ({ args }) => {
    const asJson = Boolean(args.json);
    const action = (args._ as string[])?.[0] || 'status';
    if (['push', 'pull', 'watch'].includes(action) && args['push-only'] && args['pull-only']) {
      emitError('--push-only and --pull-only cannot be combined', asJson);
      process.exitCode = 2;
      return;
    }
    let scope: SyncScope;
    try {
      scope = parseScope(args.scope);
    } catch (err) {
      emitError((err as Error).message, asJson);
      process.exitCode = 2;
      return;
    }
    if (action === 'device') {
      const subaction = (args._ as string[])?.[1] || '';
      if (subaction === 'list' || subaction === 'retire') {
        const retired = (args._ as string[])?.[2] || '';
        if (subaction === 'retire' && !retired) {
          emitError('expected "memorix sync store device retire <device-id>"', asJson);
          process.exitCode = 2;
          return;
        }
        try {
          const { provider } = resolveSyncConfig();
          if (!provider) throw new Error('[memorix] store sync is disabled; set MEMORIX_SYNC_PROVIDER first');
          const { projectId, syncStore } = await openSyncStore(scope);
          const remote = await createRemote(provider, syncStore.namespace());
          if (!remote.devices || !remote.retire) {
            throw new Error(`[memorix] the ${remote.kind} relay does not support acknowledged cleanup`);
          }
          await remote.init({ create: false });
          if (retired) await remote.retire(retired);
          const { devices } = await remote.devices();
          const self = syncStore.deviceId();
          emitResult({ project: projectId, scope, deviceId: self, devices }, devices.length === 0
            ? 'No device has acknowledged anything on this relay.'
            : devices.map((device) => `${device.deviceId}${device.deviceId === self ? ' (this device)' : ''}: `
              + `${device.retired ? 'retired' : 'active'}, last seen ${device.seenAt || 'never'}`).join('\n'), asJson);
        } catch (err) {
          emitError((err as Error).message, asJson);
          process.exitCode = 1;
        }
        return;
      }
      if (subaction !== 'rotate') {
        emitError('expected "memorix sync store device rotate|list|retire <device-id>"', asJson);
        process.exitCode = 2;
        return;
      }
      // Device identity is per data directory, not per Git project.
      const { projectId, dataDir, syncStore } = await openSyncStore('user');
      const deviceId = await withSyncLock(dataDir, async () => syncStore.rotateDevice());
      emitResult({ project: projectId, scope: 'user', deviceId, rotated: true }, `Sync device identity rotated: ${deviceId}`, asJson);
      return;
    }
    if (action !== 'push' && action !== 'pull' && action !== 'status' && action !== 'compact' && action !== 'watch') {
      emitError(`unknown action "${action}" (expected push|pull|watch|status|compact|device rotate|list|retire)`, asJson);
      process.exitCode = 2;
      return;
    }

    const interval = String(args.interval ?? '300');
    const intervalSeconds = Number(interval);
    if (action === 'watch' && (!/^\d+$/.test(interval) || intervalSeconds < 5 || intervalSeconds > 3600)) {
      emitError('--interval must be a whole number between 5 and 3600 seconds', asJson);
      process.exitCode = 2;
      return;
    }

    let config;
    try {
      syncCleanupMode();
      config = resolveSyncConfig();
      allowedSyncProjects();
      captureSharing();
    } catch (err) {
      emitError((err as Error).message, asJson);
      process.exitCode = 2;
      return;
    }

    if (!config.enabled || !config.provider) {
      emitResult(
        { enabled: false },
        'Store sync is disabled. Set MEMORIX_SYNC_PROVIDER=fs|github|s3|postgres|cloudflare to enable it.',
        asJson,
      );
      return;
    }

    const provider = config.provider;
    if (action === 'watch') {
      await watchSync(intervalSeconds * 1000, async (signal) => {
        const { projectId, dataDir, syncStore } = await openSyncStore(scope);
        const report = await withSyncLock(dataDir, () => syncOnce(provider, syncStore, {
          dryRun: Boolean(args.dry),
          push: !args['pull-only'],
          pull: !args['push-only'],
        }), signal);
        if (asJson) console.log(JSON.stringify({ project: projectId, ...report }));
        else emitResult(report, renderReport(report));
      }, asJson);
      return;
    }

    const { projectId, dataDir, syncStore } = await openSyncStore(scope);

    if (action === 'compact') {
      if (!args.yes && !args.dry) {
        emitError('remote compaction deletes relay events; repeat with --yes after specifying --through device=sequence', asJson);
        process.exitCode = 2;
        return;
      }
      if (args.acknowledged) {
        if (args.through) {
          emitError('--acknowledged and --through cannot be combined', asJson);
          process.exitCode = 2;
          return;
        }
        try {
          const report = await withSyncLock(dataDir, async () => {
            const remote = await createRemote(provider, syncStore.namespace());
            await remote.init({ create: false });
            return runCleanup(remote, { dryRun: Boolean(args.dry) });
          });
          emitResult({ project: projectId, scope, ...report }, renderCleanup(report), asJson);
        } catch (err) {
          emitError((err as Error).message, asJson);
          process.exitCode = 1;
        }
        return;
      }
      const raw = String(args.through ?? '');
      const through: Record<string, number> = {};
      for (const item of raw.split(',').map((value) => value.trim()).filter(Boolean)) {
        const [device, sequence] = item.split('=', 2);
        const parsed = Number(sequence);
        if (!device || !Number.isSafeInteger(parsed) || parsed < 0) {
          emitError('invalid --through; expected device=sequence[,device=sequence]', asJson);
          process.exitCode = 2;
          return;
        }
        through[device] = parsed;
      }
      if (Object.keys(through).length === 0) {
        emitError('--through is required for compaction', asJson);
        process.exitCode = 2;
        return;
      }
      let remote;
      try {
        remote = await createRemote(config.provider, syncStore.namespace());
      } catch (err) {
        emitError((err as Error).message, asJson);
        process.exitCode = 1;
        return;
      }
      try {
        const result = await withSyncLock(dataDir, async () => {
          await remote.init({ create: false });
          return remote.compact(through, { dryRun: Boolean(args.dry) });
        });
        emitResult({ project: projectId, scope, through, ...result, dryRun: Boolean(args.dry) }, `Compaction candidates: ${result.candidates}; deleted: ${result.deleted}`, asJson);
      } catch (err) {
        emitError((err as Error).message, asJson);
        process.exitCode = 1;
      } finally {
        await remote.close();
      }
      return;
    }

    if (action === 'status') {
      let remote;
      try {
        remote = await createRemote(config.provider, syncStore.namespace());
      } catch (err) {
        emitError((err as Error).message, asJson);
        process.exitCode = 1;
        return;
      }
      try {
        const report = await runSync(syncStore, remote, {
          deviceId: syncStore.deviceId(),
          dryRun: true,
          push: true,
          pull: true,
          acknowledge: syncCleanupMode() !== 'off',
        });
        emitResult({ project: projectId, ...report }, renderReport(report), asJson);
      } catch (err) {
        emitError((err as Error).message, asJson);
        process.exitCode = 1;
      }
      return;
    }

    const doPush = !args['pull-only'];
    const doPull = !args['push-only'];

    try {
      const report = await withSyncLock(dataDir, () => syncOnce(provider, syncStore, {
        dryRun: Boolean(args.dry), push: doPush, pull: doPull,
      }));
      emitResult({ project: projectId, ...report }, renderReport(report), asJson);
    } catch (err) {
      emitError((err as Error).message, asJson);
      process.exitCode = 1;
    }
  },
});
