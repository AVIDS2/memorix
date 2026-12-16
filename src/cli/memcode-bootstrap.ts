import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

export type MemcodeEngineMode = 'bundled' | 'pi' | 'auto';

export interface MemcodeCliModule {
  engine?: 'bundled' | 'pi';
  runCli: (args: string[]) => Promise<void> | void;
}

export interface OfficialPiBootstrapOptions {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  probePiBin?: () => string | undefined;
  spawnProcess?: typeof spawn;
  exitProcess?: (code: number) => void;
}

const WIN32_EXEC_EXTS = ['.cmd', '.exe', '.bat', '.com'] as const;

function isMemorixPackageRoot(dir: string): boolean {
  const packageJsonPath = join(dir, 'package.json');
  if (!existsSync(packageJsonPath)) return false;

  try {
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as { name?: unknown };
    return pkg.name === 'memorix';
  } catch {
    return false;
  }
}

export function findMemorixPackageRoot(startDir: string): string | undefined {
  let dir = resolve(startDir);

  for (let i = 0; i < 10; i++) {
    if (isMemorixPackageRoot(dir)) return dir;

    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return undefined;
}

export function ensureMemorixPackageRoot(
  startDir: string = dirname(fileURLToPath(import.meta.url)),
): string | undefined {
  if (process.env.MEMORIX_PACKAGE_ROOT) {
    return process.env.MEMORIX_PACKAGE_ROOT;
  }

  const packageRoot = findMemorixPackageRoot(startDir);
  if (packageRoot) {
    process.env.MEMORIX_PACKAGE_ROOT = packageRoot;
  }

  return packageRoot;
}

function ensureBundledMemcodePackageDir(packageRoot: string): void {
  if (process.env.MEMCODE_PACKAGE_DIR || process.env.PI_PACKAGE_DIR) {
    return;
  }

  const bundledRuntimeDir = join(packageRoot, 'dist', 'memcode-runtime');
  if (existsSync(join(bundledRuntimeDir, 'package.json'))) {
    process.env.MEMCODE_PACKAGE_DIR = bundledRuntimeDir;
  }
}

/**
 * Resolve which terminal coding agent engine backs `memorix` / `memcode`:
 * - `bundled` (default): uses Memorix's built-in customized `memcode` coding agent
 * - `pi`: optional thin wrapper around an external official Pi CLI (`pi`)
 * - `auto`: prefers external official Pi when installed, falls back to built-in `memcode`
 */
export function resolveMemcodeEngineMode(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): MemcodeEngineMode {
  const raw = env.MEMORIX_MEMCODE_ENGINE?.trim().toLowerCase();
  if (!raw || raw === 'bundled' || raw === 'legacy') return 'bundled';
  if (raw === 'pi' || raw === 'official' || raw === 'upstream') return 'pi';
  if (raw === 'auto') return 'auto';
  return 'bundled';
}

export function resolveOfficialPiExtensionPath(packageRoot?: string): string | undefined {
  if (!packageRoot) return undefined;
  const extPath = join(packageRoot, 'plugins', 'pi', 'memorix', 'extensions', 'memorix.js');
  return existsSync(extPath) ? extPath : undefined;
}

/**
 * Pick an executable candidate from `where.exe` / `which` stdout.
 * On Windows, `where.exe pi` prints the extensionless POSIX shim first and
 * `pi.cmd` second; spawning the POSIX shim directly fails with ENOENT.
 */
export function selectPiExecutableFromCandidates(
  candidates: string[],
  platform: NodeJS.Platform = process.platform,
  fileExists: (candidate: string) => boolean = existsSync,
): string | undefined {
  const existing = candidates
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && fileExists(line));

  if (existing.length === 0) return undefined;
  if (platform !== 'win32') return existing[0];

  for (const ext of WIN32_EXEC_EXTS) {
    const matched = existing.find((line) => line.toLowerCase().endsWith(ext));
    if (matched) return matched;
  }

  for (const line of existing) {
    for (const ext of WIN32_EXEC_EXTS) {
      if (fileExists(`${line}${ext}`)) return `${line}${ext}`;
    }
  }

  return existing[0];
}

function probeOfficialPiOnPath(): string | undefined {
  const locator = process.platform === 'win32' ? 'where.exe' : 'which';
  const result = spawnSync(locator, ['pi'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 2_000,
  });
  if (result.status !== 0 || !result.stdout) return undefined;
  return selectPiExecutableFromCandidates(result.stdout.split(/\r?\n/));
}

export function resolveOfficialPiBin(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  probePiBin: () => string | undefined = probeOfficialPiOnPath,
  platform: NodeJS.Platform = process.platform,
  fileExists: (candidate: string) => boolean = existsSync,
): string | undefined {
  const explicit = env.MEMORIX_PI_BIN?.trim();
  if (explicit) {
    if (platform === 'win32' && !/\.(cmd|exe|bat|com)$/i.test(explicit)) {
      for (const ext of WIN32_EXEC_EXTS) {
        if (fileExists(`${explicit}${ext}`)) return `${explicit}${ext}`;
      }
    }
    return explicit;
  }
  return probePiBin();
}

export function buildOfficialPiArgs(userArgs: string[], extensionPath?: string): string[] {
  if (!extensionPath) return [...userArgs];
  if (userArgs.includes('--no-extensions')) return [...userArgs];

  const normalizedExt = resolve(extensionPath).toLowerCase();
  for (let i = 0; i < userArgs.length; i++) {
    const token = userArgs[i];
    if ((token === '-e' || token === '--extension') && userArgs[i + 1]) {
      if (resolve(userArgs[i + 1]).toLowerCase() === normalizedExt) {
        return [...userArgs];
      }
    }
  }
  return ['-e', extensionPath, ...userArgs];
}

export function createOfficialPiLauncher(options: {
  piBin: string;
  extensionPath?: string;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  spawnProcess?: typeof spawn;
  exitProcess?: (code: number) => void;
  platform?: NodeJS.Platform;
}): MemcodeCliModule {
  const spawnImpl = options.spawnProcess ?? spawn;
  const exitImpl = options.exitProcess ?? ((code: number) => { process.exitCode = code; });
  const platform = options.platform ?? process.platform;

  return {
    engine: 'pi',
    runCli: async (userArgs: string[]) => {
      const piArgs = buildOfficialPiArgs(userArgs, options.extensionPath);
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...(options.env as NodeJS.ProcessEnv | undefined),
        MEMORIX_PI_WRAPPER: '1',
      };

      await new Promise<void>((resolveRun, rejectRun) => {
        const isWinCmd = platform === 'win32' && /\.(cmd|bat)$/i.test(options.piBin);
        const command = isWinCmd ? (childEnv.ComSpec || 'cmd.exe') : options.piBin;
        const spawnArgs = isWinCmd ? ['/d', '/c', options.piBin, ...piArgs] : piArgs;
        const child = spawnImpl(command, spawnArgs, {
          stdio: 'inherit',
          env: childEnv,
        });
        child.once('error', (err) => rejectRun(err));
        child.once('exit', (code, signal) => {
          if (signal) {
            exitImpl(1);
          } else if (typeof code === 'number' && code !== 0) {
            exitImpl(code);
          }
          resolveRun();
        });
      });
    },
  };
}

export async function importBundledMemcode(
  startDir: string = dirname(fileURLToPath(import.meta.url)),
  options: OfficialPiBootstrapOptions = {},
): Promise<MemcodeCliModule> {
  const env = options.env ?? process.env;
  const packageRoot = ensureMemorixPackageRoot(startDir);
  const mode = resolveMemcodeEngineMode(env);

  if (mode === 'pi' || mode === 'auto') {
    const piBin = resolveOfficialPiBin(env, options.probePiBin);
    if (piBin) {
      return createOfficialPiLauncher({
        piBin,
        extensionPath: resolveOfficialPiExtensionPath(packageRoot),
        env,
        spawnProcess: options.spawnProcess,
        exitProcess: options.exitProcess,
      });
    }
    if (mode === 'pi') {
      throw new Error(
        'MEMORIX_MEMCODE_ENGINE=pi requested, but the official Pi coding agent (`pi`) was not found on PATH. ' +
        'Install it with `npm install -g @earendil-works/pi-coding-agent` or set MEMORIX_PI_BIN.',
      );
    }
  }

  if (packageRoot) {
    const bundledEntry = join(packageRoot, 'dist', 'memcode', 'index.js');
    if (existsSync(bundledEntry)) {
      ensureBundledMemcodePackageDir(packageRoot);
      return import(pathToFileURL(bundledEntry).href);
    }
  }

  // Source-checkout fallback for local development before the root dist exists.
  return import('@memorix/memcode');
}

export const resolveOfficialPiLauncher = importBundledMemcode;
