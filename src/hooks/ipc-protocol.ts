/**
 * Local Resident Hook IPC Protocol
 *
 * Zero third-party dependencies so `hook-entry.ts` can probe the local
 * Memorix daemon over a Windows Named Pipe or POSIX Unix Domain Socket
 * before ever loading the heavy `hook-runtime.js` bundle.
 */

import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export const HOOK_IPC_PROTOCOL_VERSION = 1;
export const MAX_HOOK_IPC_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_HOOK_IPC_CONNECT_TIMEOUT_MS = 150;
export const DEFAULT_HOOK_IPC_RPC_TIMEOUT_MS = 5_000;
const MAX_POSIX_SOCKET_PATH_BYTES = 96;

/** Minimal env allowlist forwarded from short-lived hook process to daemon. */
export const HOOK_IPC_ENV_ALLOWLIST = [
  'GROK_SESSION_ID',
  'GROK_WORKSPACE_ROOT',
  'MEMORIX_DATA_DIR',
  'MEMORIX_SESSION_INJECT',
  'MEMORIX_EMBEDDING',
  'MEMORIX_DEBUG',
] as const;

export interface HookIpcRequest {
  v: number;
  agent?: string;
  event?: string;
  cwd: string;
  rawInput: string;
  env?: Record<string, string>;
}

export interface HookIpcResponse {
  v: number;
  ok: boolean;
  stdout?: string;
  error?: string;
  latencyMs?: number;
}

type EnvMap = NodeJS.ProcessEnv | Record<string, string | undefined>;

export function isHookIpcEnabled(env: EnvMap = process.env): boolean {
  const raw = env.MEMORIX_HOOK_IPC?.trim().toLowerCase();
  if (!raw) return true;
  return raw !== '0' && raw !== 'false' && raw !== 'off' && raw !== 'no';
}

export function pickHookIpcEnv(env: EnvMap = process.env): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const key of HOOK_IPC_ENV_ALLOWLIST) {
    const value = env[key];
    if (typeof value === 'string' && value.length > 0) {
      picked[key] = value;
    }
  }
  return picked;
}

export function resolveHookIpcEndpoint(
  env: EnvMap = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const explicit = env.MEMORIX_HOOK_IPC_ENDPOINT?.trim();
  if (explicit) return explicit;

  const home = env.HOME || env.USERPROFILE || os.homedir();
  const rawDataDir = env.MEMORIX_DATA_DIR?.trim() || path.join(home, '.memorix', 'data');
  const normalizedDataDir = path.resolve(rawDataDir);
  const hashInput = platform === 'win32' ? normalizedDataDir.toLowerCase() : normalizedDataDir;
  const hash = createHash('sha256').update(hashInput, 'utf8').digest('hex').slice(0, 16);

  if (platform === 'win32') {
    return `\\\\.\\pipe\\memorix-hook-${hash}`;
  }

  const preferred = env.MEMORIX_DATA_DIR?.trim()
    ? path.join(normalizedDataDir, 'memorix-hook.sock')
    : path.join(home, '.memorix', 'memorix-hook.sock');

  if (Buffer.byteLength(preferred, 'utf8') <= MAX_POSIX_SOCKET_PATH_BYTES) {
    return preferred;
  }
  const filename = `memorix-hook-${hash}.sock`;
  const fallback = path.join(os.tmpdir(), filename);
  // macOS can supply a per-user temp path longer than the socket budget.
  return Buffer.byteLength(fallback, 'utf8') <= MAX_POSIX_SOCKET_PATH_BYTES
    ? fallback
    : path.posix.join('/tmp', filename);
}

export function isWindowsNamedPipe(endpoint: string): boolean {
  return /^\\\\\.\\pipe\\/i.test(endpoint);
}

const PRE_READ_STDIN_SYMBOL = Symbol.for('memorix.hook.preReadStdin');

type HookGlobal = typeof globalThis & {
  [PRE_READ_STDIN_SYMBOL]?: string;
};

/**
 * Stash already-read stdin when an IPC call fails mid-flight after connect,
 * so the in-process fallback `runHook()` consumes it without losing input.
 */
export function setPreReadHookStdin(rawInput: string): void {
  (globalThis as HookGlobal)[PRE_READ_STDIN_SYMBOL] = rawInput;
}

export function consumePreReadHookStdin(): string | undefined {
  const holder = globalThis as HookGlobal;
  const value = holder[PRE_READ_STDIN_SYMBOL];
  if (value !== undefined) {
    delete holder[PRE_READ_STDIN_SYMBOL];
  }
  return value;
}
