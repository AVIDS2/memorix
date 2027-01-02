import { defineConfig } from 'tsup';
import { cliBanner, cliExternal, cliNoExternal, define, hookBanner } from './tsup.shared.js';

export default defineConfig([
  {
    entry: {
      'cli/index': 'src/cli/launcher.ts',
      'cli/memcode': 'src/cli/memcode.ts',
    },
    format: ['esm'],
    target: 'node20',
    dts: true,
    sourcemap: true,
    clean: false,
    splitting: false,
    shims: true,
    define,
    banner: { js: cliBanner },
    // Bundle dependencies into the CLI for a portable global install. Native
    // and lazily-loaded packages stay external for their runtime assets.
    noExternal: cliNoExternal,
    external: cliExternal,
    esbuildOptions(options) {
      options.jsx = 'automatic';
    },
    onSuccess: 'node scripts/copy-static.cjs && node scripts/copy-memcode-runtime.cjs',
  },
  {
    // The runtime is loaded after heap selection. Like the dedicated hooks,
    // it needs the ESM require shim but must never start another launcher.
    entry: {
      'cli/remote-read-entry': 'src/cli/remote-read-entry.ts',
      'cli/stdio-host': 'src/cli/stdio-host.ts',
      'cli/stdio-entry': 'src/cli/stdio-entry.ts',
      'cli/resources-entry': 'src/cli/resources-entry.ts',
      'cli/personal-entry': 'src/cli/personal-entry.ts',
      'cli/personal-sync-module': 'src/cli/remote-personal-sync.ts',
      'cli/stdio-bootstrap': 'src/cli/stdio-bootstrap.ts',
      'cli/stdio-runtime': 'src/server/modern-mcp-bridge.ts',
      'cli/index-runtime': 'src/cli/index.ts',
      'cli/hook': 'src/cli/hook-entry.ts',
      'cli/hook-runtime': 'src/cli/hook-runtime-entry.ts',
    },
    format: ['esm'],
    target: 'node20',
    dts: true,
    sourcemap: true,
    clean: false,
    splitting: false,
    shims: true,
    define,
    banner: { js: hookBanner },
    onSuccess: 'node scripts/build-stdio-catalog.mjs',
    noExternal: cliNoExternal,
    external: cliExternal,
    esbuildOptions(options) {
      options.jsx = 'automatic';
    },
  },
]);
