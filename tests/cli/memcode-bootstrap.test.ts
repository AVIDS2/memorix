import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  buildOfficialPiArgs,
  createOfficialPiLauncher,
  ensureMemorixPackageRoot,
  importBundledMemcode,
  resolveMemcodeEngineMode,
  resolveOfficialPiBin,
  selectPiExecutableFromCandidates,
} from '../../src/cli/memcode-bootstrap.js';

describe('memcode bootstrap helpers', () => {
  let tempRoot: string | undefined;

  afterEach(() => {
    delete process.env.MEMORIX_PACKAGE_ROOT;
    delete process.env.MEMCODE_PACKAGE_DIR;
    delete process.env.PI_PACKAGE_DIR;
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

  it('loads built-in memcode from the bundled dist entrypoint by default', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'memorix-cli-root-'));
    mkdirSync(join(tempRoot, 'dist', 'cli'), { recursive: true });
    mkdirSync(join(tempRoot, 'dist', 'memcode'), { recursive: true });
    mkdirSync(join(tempRoot, 'dist', 'memcode-runtime'), { recursive: true });
    writeFileSync(join(tempRoot, 'package.json'), JSON.stringify({ name: 'memorix' }));
    writeFileSync(join(tempRoot, 'dist', 'memcode-runtime', 'package.json'), JSON.stringify({ name: '@memorix/memcode' }));
    writeFileSync(
      join(tempRoot, 'dist', 'memcode', 'index.js'),
      "export const marker = 'bundled';\nexport function runCli() {}\n",
    );

    const mod = await importBundledMemcode(join(tempRoot, 'dist', 'cli'));

    expect(typeof mod.runCli).toBe('function');
    expect((mod as { marker?: string }).marker).toBe('bundled');
    expect(process.env.MEMORIX_PACKAGE_ROOT).toBe(tempRoot);
    expect(process.env.MEMCODE_PACKAGE_DIR).toBe(join(tempRoot, 'dist', 'memcode-runtime'));
  });

  it('does not overwrite an explicit MEMCODE_PACKAGE_DIR override', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'memorix-cli-root-'));
    const explicitPackageDir = join(tempRoot, 'custom-memcode-runtime');
    mkdirSync(join(tempRoot, 'dist', 'cli'), { recursive: true });
    mkdirSync(join(tempRoot, 'dist', 'memcode'), { recursive: true });
    mkdirSync(join(tempRoot, 'dist', 'memcode-runtime'), { recursive: true });
    mkdirSync(explicitPackageDir, { recursive: true });
    process.env.MEMCODE_PACKAGE_DIR = explicitPackageDir;
    writeFileSync(join(tempRoot, 'package.json'), JSON.stringify({ name: 'memorix' }));
    writeFileSync(join(tempRoot, 'dist', 'memcode-runtime', 'package.json'), JSON.stringify({ name: '@memorix/memcode' }));
    writeFileSync(
      join(tempRoot, 'dist', 'memcode', 'index.js'),
      "export const marker = 'bundled-explicit';\nexport function runCli() {}\n",
    );

    const mod = await importBundledMemcode(join(tempRoot, 'dist', 'cli'));

    expect((mod as { marker?: string }).marker).toBe('bundled-explicit');
    expect(process.env.MEMCODE_PACKAGE_DIR).toBe(explicitPackageDir);
  });

  it('does not overwrite an explicit MEMORIX_PACKAGE_ROOT override', () => {
    process.env.MEMORIX_PACKAGE_ROOT = 'E:\\custom\\memorix';

    const found = ensureMemorixPackageRoot('E:\\other\\dist\\cli');

    expect(found).toBe('E:\\custom\\memorix');
    expect(process.env.MEMORIX_PACKAGE_ROOT).toBe('E:\\custom\\memorix');
  });

  it('parses MEMORIX_MEMCODE_ENGINE modes cleanly with bundled default', () => {
    expect(resolveMemcodeEngineMode({})).toBe('bundled');
    expect(resolveMemcodeEngineMode({ MEMORIX_MEMCODE_ENGINE: 'pi' })).toBe('pi');
    expect(resolveMemcodeEngineMode({ MEMORIX_MEMCODE_ENGINE: 'official' })).toBe('pi');
    expect(resolveMemcodeEngineMode({ MEMORIX_MEMCODE_ENGINE: 'auto' })).toBe('auto');
    expect(resolveMemcodeEngineMode({ MEMORIX_MEMCODE_ENGINE: 'unknown' })).toBe('bundled');
  });

  it('injects the Memorix Pi extension once unless disabled or already passed', () => {
    const ext = join('/opt/memorix', 'plugins', 'pi', 'memorix', 'extensions', 'memorix.js');
    expect(buildOfficialPiArgs(['-p', 'hello'], ext)).toEqual(['-e', ext, '-p', 'hello']);
    expect(buildOfficialPiArgs(['-e', ext, '-p', 'hello'], ext)).toEqual(['-e', ext, '-p', 'hello']);
    expect(buildOfficialPiArgs(['--no-extensions', '-p', 'hello'], ext)).toEqual(['--no-extensions', '-p', 'hello']);
  });

  it('supports opt-in official Pi mode with Windows .cmd selection and cmd.exe /d /c launch', async () => {
    const existing = new Set([
      'C:\\Users\\demo\\AppData\\Roaming\\npm\\pi',
      'C:\\Users\\demo\\AppData\\Roaming\\npm\\pi.cmd',
    ]);
    expect(
      selectPiExecutableFromCandidates(
        [
          'C:\\Users\\demo\\AppData\\Roaming\\npm\\pi',
          'C:\\Users\\demo\\AppData\\Roaming\\npm\\pi.cmd',
        ],
        'win32',
        (p) => existing.has(p),
      ),
    ).toBe('C:\\Users\\demo\\AppData\\Roaming\\npm\\pi.cmd');

    expect(
      resolveOfficialPiBin(
        { MEMORIX_PI_BIN: 'C:\\Users\\demo\\AppData\\Roaming\\npm\\pi' },
        () => undefined,
        'win32',
        (p) => existing.has(p),
      ),
    ).toBe('C:\\Users\\demo\\AppData\\Roaming\\npm\\pi.cmd');

    let capturedCmd = '';
    let capturedArgs: string[] = [];
    const fakeSpawn = ((cmd: string, args: string[]) => {
      capturedCmd = cmd;
      capturedArgs = args;
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('exit', 0, null));
      return child as any;
    }) as any;

    const launcher = createOfficialPiLauncher({
      piBin: 'C:\\Users\\demo\\AppData\\Roaming\\npm\\pi.cmd',
      extensionPath: 'E:\\memorix\\plugins\\pi\\memorix\\extensions\\memorix.js',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      spawnProcess: fakeSpawn,
      platform: 'win32',
    });
    await launcher.runCli(['--version']);
    expect(capturedCmd).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(capturedArgs).toEqual([
      '/d',
      '/c',
      'C:\\Users\\demo\\AppData\\Roaming\\npm\\pi.cmd',
      '-e',
      'E:\\memorix\\plugins\\pi\\memorix\\extensions\\memorix.js',
      '--version',
    ]);
  });
});
