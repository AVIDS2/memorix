import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

export interface MemcodeCliModule {
  runCli: (args: string[]) => Promise<void> | void;
}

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

export class MemcodeNotInstalled extends Error {
  constructor() {
    super('Install the matching @memorix/memcode package to use the coding agent. Memory commands work independently.');
  }
}

export async function importBundledMemcode(
  startDir: string = dirname(fileURLToPath(import.meta.url)),
): Promise<MemcodeCliModule> {
  const packageRoot = ensureMemorixPackageRoot(startDir);
  const legacy = process.env.MEMORIX_MEMCODE_ENGINE?.trim().toLowerCase();
  if (legacy && ['pi', 'official', 'auto'].includes(legacy)) {
    throw new Error('Memcode runs its own Pi fork. Unset MEMORIX_MEMCODE_ENGINE to continue or launch pi separately.');
  }

  if (packageRoot) {
    const bundledEntry = join(packageRoot, 'dist', 'memcode', 'index.js');
    if (existsSync(bundledEntry)) {
      ensureBundledMemcodePackageDir(packageRoot);
      return import(pathToFileURL(bundledEntry).href);
    }
  }

  // A split installation can omit the agent. Never mask a broken installed agent.
  try {
    import.meta.resolve('@memorix/memcode');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND') throw new MemcodeNotInstalled();
    throw error;
  }
  return import('@memorix/memcode');
}
