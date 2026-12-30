import { ownTestRun, staleRuns } from './src/runtime/resource-files.js';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

// Some suites create SQLite sandboxes per test. Reclaim them after workers
// have closed their handles, including when assertions fail. Never sweep TEMP.
const systemTemp = resolve(tmpdir());
const repo = process.cwd();
const drive = (name: string) => parse(name).root.toLowerCase();
const useWorkspaceDrive = process.platform === 'win32'
  && drive(systemTemp) === drive(process.env.SystemRoot ?? systemTemp)
  && drive(systemTemp) !== drive(repo);
const tempParent = realpathSync(process.env.MEMORIX_TEST_TMPDIR
  || (useWorkspaceDrive ? dirname(repo) : systemTemp));
if (process.env.MEMORIX_TEST_TMPDIR) staleRuns(tempParent, true);
const runTemp = mkdtempSync(join(tempParent, 'mx-test-'));
ownTestRun(runTemp);
Object.assign(process.env, { TMPDIR: runTemp, TEMP: runTemp, TMP: runTemp });
process.once('exit', () => {
  try {
    if (dirname(runTemp) !== tempParent || realpathSync(runTemp) !== runTemp) {
      throw new Error('Temporary directory identity changed');
    }
    rmSync(runTemp, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  } catch (error) {
    console.warn('Could not clean Vitest directory', runTemp, error);
    process.exitCode = 1;
  }
});

export default defineConfig({
  test: {
    // Split into two projects:
    // 1. "main" — default parallel pool for unit/store/memory/orchestrate tests
    // 2. "sequential" — single-worker pool for heavy integration tests that
    //    spawn real HTTP servers / CLI subprocesses, and TUI tests with
    //    Ink async rendering timing sensitivity. These flake under parallel
    //    load because they compete for CPU, ports, and temp directories.
    projects: [
      {
        test: {
          name: 'main',
          globals: true,
          environment: 'node',
          // Windows hosted runners are materially slower under parallel I/O and
          // NTFS SQLite teardown; give both tests and hooks ample headroom so
          // parallel main workers never flake on cleanup.
          testTimeout: process.platform === 'win32' ? 30_000 : 10_000,
          hookTimeout: process.platform === 'win32' ? 30_000 : 15_000,
          include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
          exclude: [
            'tests/e2e/**',
            // Heavy multi-thousand-record stress suites run via `npm run test:stress`
            // so standard PR CI stays fast and avoids macOS runner timeouts.
            'tests/stress/**',
            // Fixture repositories intentionally contain files such as
            // tests/auth.test.ts; they are indexed as source, not executed.
            'tests/fixtures/**',
            'tests/integration/formation-llm-quality.test.ts',
            // Heavy tests run in the "sequential" project instead
            'tests/integration/release-blockers.test.ts',
            'tests/integration/serve-http.test.ts',
            'tests/integration/http-embedding-fallback.test.ts',
            'tests/tui/interaction.test.tsx',
            // Hooks tests share global ~/.memorix/audit.json — must run sequentially
            'tests/hooks/install-uninstall.test.ts',
            'tests/hooks/opencode-compaction.test.ts',
            'tests/hooks/copilot-paths.test.ts',
            'tests/hooks/copilot-windows-compat.test.ts',
            // CLI command tests mutate process.cwd/env and spy on console globally.
            'tests/cli/operator-parity.test.ts',
            'tests/cli/receipt.test.ts',
            'tests/cli/operator-surface.test.ts',
            'tests/cli/uninstall.test.ts',
            // Mutates process.cwd/env and tears down git+sqlite sandboxes.
            'tests/cli/codegraph-command.test.ts',
            // SDK tests mutate process-wide stores/config and SQLite handles.
            'tests/sdk/memory-client.test.ts',
          ],
        },
      },
      {
        test: {
          name: 'sequential',
          globals: true,
          environment: 'node',
          include: [
            'tests/integration/release-blockers.test.ts',
            'tests/integration/serve-http.test.ts',
            'tests/integration/http-embedding-fallback.test.ts',
            'tests/tui/interaction.test.tsx',
            // Hooks tests share global ~/.memorix/audit.json
            'tests/hooks/install-uninstall.test.ts',
            'tests/hooks/opencode-compaction.test.ts',
            'tests/hooks/copilot-paths.test.ts',
            'tests/hooks/copilot-windows-compat.test.ts',
            // CLI command tests mutate process.cwd/env and spy on console globally.
            'tests/cli/operator-parity.test.ts',
            'tests/cli/receipt.test.ts',
            'tests/cli/operator-surface.test.ts',
            'tests/cli/uninstall.test.ts',
            'tests/cli/codegraph-command.test.ts',
            // SDK tests mutate process-wide stores/config and SQLite handles.
            'tests/sdk/memory-client.test.ts',
          ],
          testTimeout: 15_000,
          hookTimeout: 30_000,
          // Run one file at a time — no parallelism, no port/CPU races
          // @ts-expect-error — fileParallelism is valid at project level per vitest docs
          fileParallelism: false,
        },
      },
    ],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
    },
  },
});
