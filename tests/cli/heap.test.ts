import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CLI_HEAP_MB,
  DEFAULT_HOOK_HEAP_MB,
  buildCliHeapBannerPrelude,
  isHookCliInvocation,
  resolveCliHeapMb,
} from '../../src/cli/heap.js';

describe('CLI heap selection', () => {
  it('uses a small heap for memorix hook and keeps the large heap for serve', () => {
    expect(isHookCliInvocation(['hook'])).toBe(true);
    expect(isHookCliInvocation(['hook', '--agent', 'claude'])).toBe(true);
    expect(isHookCliInvocation(['--cwd', '/tmp/project', 'hook'])).toBe(true);
    expect(isHookCliInvocation(['hooks'])).toBe(false);
    expect(isHookCliInvocation(['hooks', 'install'])).toBe(false);
    expect(isHookCliInvocation(['serve'])).toBe(false);
    expect(isHookCliInvocation(['serve-http'])).toBe(false);

    expect(resolveCliHeapMb(['hook'])).toBe(DEFAULT_HOOK_HEAP_MB);
    expect(resolveCliHeapMb(['serve'])).toBe(DEFAULT_CLI_HEAP_MB);
    expect(resolveCliHeapMb(['hooks', 'install'])).toBe(DEFAULT_CLI_HEAP_MB);
    expect(DEFAULT_HOOK_HEAP_MB).toBeLessThanOrEqual(512);
    expect(DEFAULT_CLI_HEAP_MB).toBe(4096);
  });

  it('lets MEMORIX_HOOK_HEAP_MB override only the hook command', () => {
    expect(resolveCliHeapMb(['hook'], { MEMORIX_HOOK_HEAP_MB: '256' })).toBe(256);
    expect(resolveCliHeapMb(['serve'], { MEMORIX_HOOK_HEAP_MB: '256' })).toBe(DEFAULT_CLI_HEAP_MB);
    expect(resolveCliHeapMb(['hook'], { MEMORIX_HOOK_HEAP_MB: 'nope' })).toBe(DEFAULT_HOOK_HEAP_MB);
    expect(resolveCliHeapMb(['serve'], { MEMORIX_HEAP_MB: '2048' })).toBe(2048);
  });

  it.skipIf(process.platform === 'win32')('lets the packaged sync watcher receive SIGTERM directly', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'memorix-cli-watch-'));
    try {
      const entry = path.join(dir, 'index.mjs');
      await writeFile(entry, `${buildCliHeapBannerPrelude()}
process.once('SIGTERM', () => process.exit(0));
console.log(process.pid);
setTimeout(() => process.exit(2), 3000);
`);
      const env = { ...process.env };
      delete env.__MEMORIX_HEAP;
      const child = execFile(process.execPath, [entry, 'sync', '--json', 'store', '--scope', 'user', 'watch'], { env }, () => {});
      const exited = once(child, 'exit');
      const [data] = await once(child.stdout!, 'data');
      child.kill('SIGTERM');
      expect(Number(data.toString().trim())).toBe(child.pid);
      expect(await exited).toEqual([0, null]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('loads the runtime once after heap selection and preserves the public entry and exit code', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'memorix cli #'));
    const entry = path.join(dir, 'index.mjs');
    try {
      const launcher = await readFile(new URL('../../src/cli/launcher.ts', import.meta.url), 'utf8');
      await writeFile(entry, `${buildCliHeapBannerPrelude()}\n${launcher}`);
      await writeFile(path.join(dir, 'index-runtime.js'), `
        console.log(JSON.stringify({ argv: process.argv.slice(1), flags: process.execArgv, pid: process.pid }));
        process.exitCode = 23;
      `);
      for (const [args, inherited, heap] of [
        [['search', '--query', 'two words'], false, 2048],
        [['--cwd', dir, 'hook'], false, 256],
        [['serve'], true, null],
        [['sync', '--json', 'store', '--scope', 'user', 'watch'], false, null],
      ] as const) {
        const env: NodeJS.ProcessEnv = { ...process.env, MEMORIX_HEAP_MB: '2048', MEMORIX_HOOK_HEAP_MB: '256' };
        if (inherited) env.__MEMORIX_HEAP = '1';
        else delete env.__MEMORIX_HEAP;
        const run = spawnSync(process.execPath, [entry, ...args], {
          env, encoding: 'utf8', timeout: 5000, windowsHide: true,
        });
        expect(run.status, run.stderr).toBe(23);
        const result = JSON.parse(run.stdout);
        expect(result.argv).toEqual([entry, ...args]);
        expect(result.pid === run.pid).toBe(heap === null);
        if (heap) expect(result.flags).toContain(`--max-old-space-size=${heap}`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('starts a sufficiently provisioned MCP server directly and honors explicit heap overrides', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'memorix-cli-serve-'));
    try {
      const entry = path.join(dir, 'index.mjs');
      await writeFile(entry, buildCliHeapBannerPrelude() + '\nconsole.log(process.pid);');
      for (const custom of ['', '512']) {
        const env = { ...process.env, MEMORIX_HEAP_MB: custom };
        delete (env as NodeJS.ProcessEnv).__MEMORIX_HEAP;
        await new Promise<void>((resolve, reject) => {
          const server = execFile(process.execPath, ['--max-old-space-size=4096', entry, 'serve'], { env }, (error, stdout) => {
            if (error) return reject(error);
            if ((Number(stdout.trim()) === server.pid) !== !custom) return reject(new Error('unexpected server respawn'));
            resolve();
          });
        });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('bakes hook-aware heap selection into the CLI respawn banner', () => {
    const banner = buildCliHeapBannerPrelude();
    expect(banner).toContain('--max-old-space-size=');
    expect(banner).toContain('__cmd==="hook"');
    expect(banner).toContain('__hookEntry');
    expect(banner).toContain(String(DEFAULT_HOOK_HEAP_MB));
    expect(banner).toContain(String(DEFAULT_CLI_HEAP_MB));
    expect(banner).toContain('MEMORIX_HOOK_HEAP_MB');
  });
});
