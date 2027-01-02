import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

import {
  launchDetachedVectorBackfill,
  parseVectorBackfillRequest,
  resolveVectorBackfillRunnerPath,
} from '../../src/runtime/vector-backfill-runner.js';

type SpawnOptions = {
  cwd?: string;
  detached?: boolean;
  stdio?: unknown;
  windowsHide?: boolean;
  env?: NodeJS.ProcessEnv;
};

describe('detached vector backfill runner', () => {
  const request = {
    projectId: 'AVIDS2/memorix',
    projectRoot: path.resolve('work', 'memorix'),
    dataDir: path.resolve('data', 'memorix'),
  };

  it('resolves the compiled worker beside both library and CLI bundles', () => {
    const distDir = path.resolve('pkg', 'dist');
    const expected = path.join(distDir, 'vector-backfill-runner.js');

    expect(resolveVectorBackfillRunnerPath(pathToFileURL(path.join(distDir, 'index.js')).href)).toBe(expected);
    expect(resolveVectorBackfillRunnerPath(pathToFileURL(path.join(distDir, 'cli', 'index.js')).href)).toBe(expected);
  });

  it('accepts only complete local worker requests', () => {
    expect(parseVectorBackfillRequest(JSON.stringify(request))).toEqual(request);
    expect(() => parseVectorBackfillRequest('{"projectId":"missing-paths"}')).toThrow(/invalid/i);
    expect(() => parseVectorBackfillRequest('not json')).toThrow(/invalid json/i);
  });

  it('detaches the worker so a short-lived CLI never waits on an embedding request', () => {
    const unref = vi.fn();
    const spawn = vi.fn(() => ({ pid: 12345, unref }));

    const started = launchDetachedVectorBackfill(request, {
      runnerPath: 'E:/pkg/dist/vector-backfill-runner.js',
      exists: () => true,
      spawn: spawn as never,
    });

    expect(started).toBe(true);
    expect(spawn).toHaveBeenCalledOnce();
    const [command, args, rawOptions] = spawn.mock.calls[0]!;
    const options = rawOptions as SpawnOptions;
    expect(command).toBe(process.execPath);
    expect(args).toEqual(['E:/pkg/dist/vector-backfill-runner.js']);
    expect(options.cwd).toBe(request.projectRoot);
    expect(options.detached).toBe(true);
    expect(options.stdio).toBe('ignore');
    expect(options.windowsHide).toBe(true);
    expect(options.env?.MEMORIX_VECTOR_BACKFILL_REQUEST).toBe(JSON.stringify(request));
    expect(unref).toHaveBeenCalledOnce();
  });

  // CI builds the standalone runner before testing. A spawn mock cannot
  // reproduce Windows terminating a child when the launcher's job closes.
  const bundle = resolveVectorBackfillRunnerPath();
  it.runIf(process.platform === 'win32' && existsSync(bundle))(
    'lets the backfill worker finish after the Windows CLI exits',
    async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'memorix-backfill-'));
      try {
        const runnerPath = path.join(dir, 'worker.cjs');
        writeFileSync(runnerPath, `
          const fs = require('node:fs');
          const poll = setInterval(() => {
            if (!fs.existsSync('go')) return;
            clearInterval(poll);
            fs.writeFileSync('done', String(process.pid));
          }, 25);
          setTimeout(() => clearInterval(poll), 5000).unref();
        `);
        execFileSync(process.execPath, ['--input-type=module', '-e', `
          import { launchDetachedVectorBackfill } from ${JSON.stringify(pathToFileURL(bundle).href)};
          const dir = process.cwd();
          const started = launchDetachedVectorBackfill(
            { projectId: 'test/project', projectRoot: dir, dataDir: dir },
            { runnerPath: ${JSON.stringify(runnerPath)} },
          );
          if (!started) process.exitCode = 1;
        `], { cwd: dir, windowsHide: true, timeout: 10_000 });

        // Only grant permission to finish once the parent has actually exited.
        writeFileSync(path.join(dir, 'go'), '');
        await vi.waitFor(() => {
          const pid = Number(readFileSync(path.join(dir, 'done'), 'utf8'));
          // Windows keeps the working directory locked until the worker exits.
          expect(pid).toBeGreaterThan(0);
          expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
        }, { timeout: 5000 });
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
      }
    },
    20_000,
  );

  it('coalesces concurrent launch attempts through one cross-process lock', () => {
    const closeHandlers: Array<() => void> = [];
    const unref = vi.fn();
    const spawn = vi.fn(() => ({
      pid: 12345,
      unref,
      once(event: string, handler: () => void) {
        if (event === 'close') closeHandlers.push(handler);
        return this;
      },
    }));
    const lockPath = path.join(os.tmpdir(), `memorix-vector-backfill-test-${process.pid}.lock`);

    const first = launchDetachedVectorBackfill(request, {
      runnerPath: 'E:/pkg/dist/vector-backfill-runner.js',
      exists: () => true,
      spawn: spawn as never,
      lockPath,
    });
    expect(first).toBe(true);
    expect(launchDetachedVectorBackfill(request, {
      runnerPath: 'E:/pkg/dist/vector-backfill-runner.js',
      exists: () => true,
      spawn: spawn as never,
      lockPath,
    })).toBe(false);
    expect(spawn).toHaveBeenCalledOnce();

    closeHandlers[0]?.();
    try { unlinkSync(lockPath); } catch { /* released by close handler */ }
  });

  it.each([
    { enabled: true, available: true, required: true },
    { enabled: false, available: true, required: false },
    { enabled: true, available: false, required: false },
  ])('awaits detection with persistent index state $enabled/$available', async ({ enabled, available, required }) => {
    const events: string[] = [];
    const prepareSearchIndex = vi.fn(async (options?: { awaitMissingVectors?: boolean }) => {
      events.push(`prepareSearchIndex:${String(options?.awaitMissingVectors)}`);
      return 1;
    });
    const runOnce = vi.fn(async () => {
      events.push('worker.runOnce');
      return { state: 'idle' as const };
    });

    vi.resetModules();
    vi.doMock('../../src/config/yaml-loader.js', () => ({
      initProjectRoot: vi.fn(),
    }));
    vi.doMock('../../src/config/dotenv-loader.js', () => ({
      loadDotenv: vi.fn(),
    }));
    vi.doMock('../../src/store/obs-store.js', () => ({
      initObservationStore: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock('../../src/memory/observations.js', () => ({
      initObservations: vi.fn().mockResolvedValue(undefined),
      prepareSearchIndex,
    }));
    vi.doMock('../../src/search/semantic-index.js', () => ({
      semanticIndexEnabled: () => enabled,
      isSemanticIndexAvailable: vi.fn().mockResolvedValue(available),
    }));
    vi.doMock('../../src/runtime/maintenance-jobs.js', () => ({
      MaintenanceJobStore: vi.fn(function MaintenanceJobStoreMock() { return {}; }),
      MaintenanceJobWorker: vi.fn(function MaintenanceJobWorkerMock() { return { runOnce }; }),
    }));
    vi.doMock('../../src/runtime/maintenance-targets.js', () => ({
      MaintenanceTargetStore: vi.fn(function MaintenanceTargetStoreMock() { return { get: vi.fn() }; }),
    }));
    vi.doMock('../../src/runtime/project-maintenance.js', () => ({
      createProjectMaintenanceHandler: vi.fn(() => vi.fn()),
    }));

    try {
      const { executeVectorBackfill } = await import('../../src/runtime/vector-backfill-runner.js');
      const result = await executeVectorBackfill(request);
      expect(result).toEqual({ state: 'idle' });
      const { MaintenanceJobWorker } = await import('../../src/runtime/maintenance-jobs.js');
      expect(MaintenanceJobWorker).toHaveBeenCalledWith(expect.anything(), expect.any(Function), {
        projectId: request.projectId, kinds: ['vector-backfill'],
      });
      const { initObservations } = await import('../../src/memory/observations.js');
      expect(initObservations).toHaveBeenCalledWith(request.dataDir, { forceCorpusLoad: !required, backfillProjectId: request.projectId });
      expect(prepareSearchIndex).toHaveBeenCalledWith({
        awaitMissingVectors: true,
        requirePersistentVectors: required,
        backfillProjectId: request.projectId,
      });
      expect(events).toEqual(['prepareSearchIndex:true', 'worker.runOnce']);
    } finally {
      vi.doUnmock('../../src/config/yaml-loader.js');
      vi.doUnmock('../../src/config/dotenv-loader.js');
      vi.doUnmock('../../src/store/obs-store.js');
      vi.doUnmock('../../src/memory/observations.js');
      vi.doUnmock('../../src/search/semantic-index.js');
      vi.doUnmock('../../src/runtime/maintenance-jobs.js');
      vi.doUnmock('../../src/runtime/maintenance-targets.js');
      vi.doUnmock('../../src/runtime/project-maintenance.js');
      vi.resetModules();
    }
  });
});
