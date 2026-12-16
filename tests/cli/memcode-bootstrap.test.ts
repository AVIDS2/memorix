import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  buildOfficialPiArgs,
  ensureMemorixPackageRoot,
  importBundledMemcode,
  resolveMemcodeEngineMode,
  resolveOfficialPiLauncher,
} from '../../src/cli/memcode-bootstrap.js';

describe('memcode official Pi thin-wrapper bootstrap helpers', () => {
  let tempRoot: string | undefined;

  afterEach(() => {
    delete process.env.MEMORIX_PACKAGE_ROOT;
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = undefined;
    }
  });

  it('sets MEMORIX_PACKAGE_ROOT from a bundled dist/cli entrypoint', () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'memorix-cli-root-'));
    mkdirSync(join(tempRoot, 'dist', 'cli'), { recursive: true });
    writeFileSync(join(tempRoot, 'package.json'), JSON.stringify({ name: 'memorix' }));

    const found = ensureMemorixPackageRoot(join(tempRoot, 'dist', 'cli'));

    expect(found).toBe(tempRoot);
    expect(process.env.MEMORIX_PACKAGE_ROOT).toBe(tempRoot);
  });

  it('does not overwrite an explicit MEMORIX_PACKAGE_ROOT override', () => {
    process.env.MEMORIX_PACKAGE_ROOT = 'E:\\custom\\memorix';

    const found = ensureMemorixPackageRoot('E:\\other\\dist\\cli');

    expect(found).toBe('E:\\custom\\memorix');
    expect(process.env.MEMORIX_PACKAGE_ROOT).toBe('E:\\custom\\memorix');
  });

  it('defaults MEMORIX_MEMCODE_ENGINE to official pi mode in v2.0+', () => {
    expect(resolveMemcodeEngineMode({})).toBe('pi');
    expect(resolveMemcodeEngineMode({ MEMORIX_MEMCODE_ENGINE: 'pi' })).toBe('pi');
    expect(resolveMemcodeEngineMode({ MEMORIX_MEMCODE_ENGINE: 'official' })).toBe('pi');
    expect(resolveMemcodeEngineMode({ MEMORIX_MEMCODE_ENGINE: 'auto' })).toBe('auto');
    expect(resolveMemcodeEngineMode({ MEMORIX_MEMCODE_ENGINE: 'unknown' })).toBe('pi');
  });

  it('injects the Memorix Pi extension once unless disabled or already passed', () => {
    const ext = join('/opt/memorix', 'plugins', 'pi', 'memorix', 'extensions', 'memorix.js');
    expect(buildOfficialPiArgs(['-p', 'hello'], ext)).toEqual(['-e', ext, '-p', 'hello']);
    expect(buildOfficialPiArgs(['-e', ext, '-p', 'hello'], ext)).toEqual(['-e', ext, '-p', 'hello']);
    expect(buildOfficialPiArgs(['--no-extensions', '-p', 'hello'], ext)).toEqual(['--no-extensions', '-p', 'hello']);
  });

  it('launches official Pi thin wrapper by default and auto-injects the Memorix extension', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'memorix-cli-pi-'));
    mkdirSync(join(tempRoot, 'dist', 'cli'), { recursive: true });
    mkdirSync(join(tempRoot, 'plugins', 'pi', 'memorix', 'extensions'), { recursive: true });
    writeFileSync(join(tempRoot, 'package.json'), JSON.stringify({ name: 'memorix' }));
    const extPath = join(tempRoot, 'plugins', 'pi', 'memorix', 'extensions', 'memorix.js');
    writeFileSync(extPath, 'export default function() {}\n');

    let capturedCmd = '';
    let capturedArgs: string[] = [];
    const fakeSpawn = ((cmd: string, args: string[]) => {
      capturedCmd = cmd;
      capturedArgs = args;
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('exit', 0, null));
      return child as any;
    }) as any;

    const mod = await resolveOfficialPiLauncher(join(tempRoot, 'dist', 'cli'), {
      env: { MEMORIX_PI_BIN: '/usr/local/bin/pi' },
      spawnProcess: fakeSpawn,
    });

    expect(mod.engine).toBe('pi');
    await mod.runCli(['-p', 'summarize repo']);
    expect(capturedCmd).toBe('/usr/local/bin/pi');
    expect(capturedArgs).toEqual(['-e', extPath, '-p', 'summarize repo']);
    expect(importBundledMemcode).toBe(resolveOfficialPiLauncher);
  });

  it('errors with clear installation guidance when official Pi is missing or bundled mode is requested', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'memorix-cli-missing-pi-'));
    mkdirSync(join(tempRoot, 'dist', 'cli'), { recursive: true });
    writeFileSync(join(tempRoot, 'package.json'), JSON.stringify({ name: 'memorix' }));

    await expect(
      resolveOfficialPiLauncher(join(tempRoot, 'dist', 'cli'), {
        env: {},
        probePiBin: () => undefined,
      }),
    ).rejects.toThrow('@earendil-works/pi-coding-agent');

    await expect(
      resolveOfficialPiLauncher(join(tempRoot, 'dist', 'cli'), {
        env: { MEMORIX_MEMCODE_ENGINE: 'bundled' },
        probePiBin: () => '/usr/local/bin/pi',
      }),
    ).rejects.toThrow('removed in Memorix v2.0.0');
  });
});
