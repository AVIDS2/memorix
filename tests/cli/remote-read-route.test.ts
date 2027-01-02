import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

describe('CLI launcher selection', () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), 'memorix-launcher-'));
    const source = readFileSync(new URL('../../src/cli/launcher.ts', import.meta.url), 'utf8');
    writeFileSync(path.join(root, 'launcher.mjs'), `globalThis.__MEMORIX_VERSION__ = 'fixture-version';\n${source}`);
    for (const [file, label] of [
      ['remote-read-entry.js', 'remote'], ['index-runtime.js', 'runtime'],
      ['stdio-entry.js', 'stdio'], ['resources-entry.js', 'resources'],
    ]) writeFileSync(path.join(root, file), `console.log('${label}');`);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  function launch(args: string[], env: NodeJS.ProcessEnv = {}) {
    return execFileSync(process.execPath, [path.join(root, 'launcher.mjs'), ...args], {
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env }, windowsHide: true,
    }).toString().trim();
  }

  it('selects project reads with global options in either position', () => {
    const env = { MEMORIX_REMOTE_URL: 'http://127.0.0.1:1234' };
    expect(launch(['--cwd', 'C:/project', 'memory', 'detail', '--id', '2'], env)).toBe('remote');
    expect(launch(['memory', '--project-root=C:/project', 'search', 'query'], env)).toBe('remote');
    expect(launch(['search', 'query', '--cwd', 'C:/project'], env)).toBe('remote');
    expect(launch(['--as', 'actor', 'memory', 'detail', '--id', '2'], env)).toBe('remote');
  });

  it('keeps local, help, personal and other commands on their existing routes', () => {
    const env = { MEMORIX_REMOTE_URL: 'http://127.0.0.1:1234', MEMORIX_REMOTE_PERSONAL_URL: 'personal' };
    expect(launch(['memory', 'search', 'query'])).toBe('runtime');
    expect(launch(['memory', 'detail', '--help'], env)).toBe('runtime');
    expect(launch(['memory', 'long-term', 'list'], env)).toBe('runtime');
    expect(launch(['context'], env)).toBe('runtime');
    expect(launch(['memory', 'store', '--text', 'note'], env)).toBe('runtime');
    expect(launch(['memory', 'long-term', 'list'], {
      MEMORIX_REMOTE_PERSONAL_URL: 'personal', MEMORIX_REMOTE_DEVICE_TOKEN: 'shared',
    })).toBe('runtime');
  });

  it('routes partial read profiles to validation and keeps version independent', () => {
    expect(launch(['memory', 'detail', '--id', '2'], { MEMORIX_REMOTE_DEVICE_TOKEN: 'shared' })).toBe('remote');
    expect(launch(['search', 'query'], { MEMORIX_REMOTE_URL: '' })).toBe('remote');
    expect(launch(['--version'])).toBe('fixture-version');
  });
});
