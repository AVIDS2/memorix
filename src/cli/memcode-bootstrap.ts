import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type MemcodeEngineMode = 'pi' | 'auto';

export interface MemcodeCliModule {
  engine: 'pi';
  runCli: (args: string[]) => Promise<void> | void;
}

export interface OfficialPiBootstrapOptions {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  probePiBin?: () => string | undefined;
  spawnProcess?: typeof spawn;
  exitProcess?: (code: number) => void;
}

const OFFICIAL_PI_INSTALL_HINT =
  'Install the official Pi coding agent with `npm install -g @earendil-works/pi-coding-agent` ' +
  '(or set MEMORIX_PI_BIN to an existing `pi` binary). ' +
  'To integrate Memorix with Pi permanently, run `memorix setup --agent pi --global`.';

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

/**
 * Resolve which terminal coding agent engine backs `memorix memcode` / `memcode`:
 * - `pi` (default since v2.0): thin wrapper around the official
 *   `@earendil-works/pi-coding-agent` CLI with the Memorix extension auto-injected
 * - `auto`: alias for `pi` (kept for backward compatibility with v1.13 configs)
 */
export function resolveMemcodeEngineMode(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): MemcodeEngineMode {
  const raw = env.MEMORIX_MEMCODE_ENGINE?.trim().toLowerCase();
  if (raw === 'auto') return 'auto';
  return 'pi';
}

export function resolveOfficialPiExtensionPath(packageRoot?: string): string | undefined {
  if (!packageRoot) return undefined;
  const extPath = join(packageRoot, 'plugins', 'pi', 'memorix', 'extensions', 'memorix.js');
  return existsSync(extPath) ? extPath : undefined;
}

function probeOfficialPiOnPath(): string | undefined {
  const locator = process.platform === 'win32' ? 'where.exe' : 'which';
  const result = spawnSync(locator, ['pi'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 2_000,
  });
  if (result.status !== 0 || !result.stdout) return undefined;
  const firstLine = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && existsSync(line));
  return firstLine;
}

export function resolveOfficialPiBin(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  probePiBin: () => string | undefined = probeOfficialPiOnPath,
): string | undefined {
  const explicit = env.MEMORIX_PI_BIN?.trim();
  if (explicit) return explicit;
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
}): MemcodeCliModule {
  const spawnImpl = options.spawnProcess ?? spawn;
  const exitImpl = options.exitProcess ?? ((code: number) => { process.exitCode = code; });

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
        const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(options.piBin);
        const child = spawnImpl(options.piBin, piArgs, {
          stdio: 'inherit',
          env: childEnv,
          shell: useShell,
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

/**
 * Resolve the official Pi thin-wrapper launcher with Memorix extension
 * injection. In Memorix v2.0+, the legacy bundled Pi fork (`packages/*`) has
 * been removed from the core repository so Memorix stays focused as a
 * lightweight, zero-coupling cross-agent and embodied memory kernel.
 */
export async function resolveOfficialPiLauncher(
  startDir: string = dirname(fileURLToPath(import.meta.url)),
  options: OfficialPiBootstrapOptions = {},
): Promise<MemcodeCliModule> {
  const env = options.env ?? process.env;
  const rawEngine = env.MEMORIX_MEMCODE_ENGINE?.trim().toLowerCase();
  if (rawEngine === 'bundled' || rawEngine === 'legacy') {
    throw new Error(
      `MEMORIX_MEMCODE_ENGINE=${rawEngine} is no longer available: the legacy bundled Pi fork was removed in Memorix v2.0.0. ` +
      OFFICIAL_PI_INSTALL_HINT,
    );
  }

  const packageRoot = ensureMemorixPackageRoot(startDir);
  const piBin = resolveOfficialPiBin(env, options.probePiBin);
  if (!piBin) {
    throw new Error(
      'Official Pi coding agent (`pi`) was not found on PATH. ' +
      OFFICIAL_PI_INSTALL_HINT,
    );
  }

  return createOfficialPiLauncher({
    piBin,
    extensionPath: resolveOfficialPiExtensionPath(packageRoot),
    env,
    spawnProcess: options.spawnProcess,
    exitProcess: options.exitProcess,
  });
}

/**
 * @deprecated Use `resolveOfficialPiLauncher`. Kept as an export alias for
 * callers migrated from 1.x.
 */
export const importBundledMemcode = resolveOfficialPiLauncher;
