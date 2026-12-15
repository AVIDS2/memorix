/**
 * Local Resident Hook IPC Client
 *
 * Connects to a running Memorix daemon's Named Pipe / Unix Domain Socket BEFORE
 * touching `process.stdin`. If no daemon is listening, returns immediately with
 * `{ handled: false }` so the caller falls back cleanly to in-process execution
 * with zero stdin loss.
 */

import net from 'node:net';
import {
  DEFAULT_HOOK_IPC_CONNECT_TIMEOUT_MS,
  DEFAULT_HOOK_IPC_RPC_TIMEOUT_MS,
  HOOK_IPC_PROTOCOL_VERSION,
  MAX_HOOK_IPC_BYTES,
  isHookIpcEnabled,
  pickHookIpcEnv,
  resolveHookIpcEndpoint,
  setPreReadHookStdin,
  type HookIpcRequest,
  type HookIpcResponse,
} from './ipc-protocol.js';
import { readHookStdin, resolveHookStdinTimeoutMs } from './lifecycle.js';

export interface TryHookIpcOptions {
  agent?: string;
  event?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  endpoint?: string;
  stdin?: NodeJS.ReadableStream & { pause?: () => void; unref?: () => void };
  rawInput?: string;
  connectTimeoutMs?: number;
  rpcTimeoutMs?: number;
  stdinTimeoutMs?: number;
}

export type TryHookIpcResult =
  | { handled: true; stdout: string; latencyMs: number }
  | { handled: false; reason: 'disabled' | 'unavailable' | 'timeout' | 'protocol_error' | 'remote_error' | 'payload_too_large' };

function connectWithTimeout(endpoint: string, timeoutMs: number): Promise<net.Socket | null> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection(endpoint);

    const finish = (result: net.Socket | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener('connect', onConnect);
      socket.removeListener('error', onError);
      if (!result) {
        try { socket.destroy(); } catch { /* ignore */ }
      }
      resolve(result);
    };

    const onConnect = () => finish(socket);
    const onError = () => finish(null);
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();

    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

function sendIpcRequest(
  socket: net.Socket,
  payloadLine: string,
  rpcTimeoutMs: number,
): Promise<{ ok: true; response: HookIpcResponse } | { ok: false; reason: 'timeout' | 'protocol_error' | 'remote_error' }> {
  return new Promise((resolve) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    const finish = (
      result:
        | { ok: true; response: HookIpcResponse }
        | { ok: false; reason: 'timeout' | 'protocol_error' | 'remote_error' },
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners('data');
      socket.removeAllListeners('end');
      socket.removeAllListeners('error');
      socket.removeAllListeners('close');
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(result);
    };

    const tryParse = () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const newlineIdx = raw.indexOf('\n');
      const line = (newlineIdx >= 0 ? raw.slice(0, newlineIdx) : raw).trim();
      if (!line) {
        finish({ ok: false, reason: 'protocol_error' });
        return;
      }
      try {
        const parsed = JSON.parse(line) as HookIpcResponse;
        if (!parsed || typeof parsed !== 'object' || parsed.v !== HOOK_IPC_PROTOCOL_VERSION) {
          finish({ ok: false, reason: 'protocol_error' });
          return;
        }
        if (!parsed.ok || typeof parsed.stdout !== 'string') {
          finish({ ok: false, reason: 'remote_error' });
          return;
        }
        finish({ ok: true, response: parsed });
      } catch {
        finish({ ok: false, reason: 'protocol_error' });
      }
    };

    const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), rpcTimeoutMs);
    timer.unref?.();

    socket.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      totalBytes += buf.length;
      if (totalBytes > MAX_HOOK_IPC_BYTES) {
        finish({ ok: false, reason: 'protocol_error' });
        return;
      }
      chunks.push(buf);
      if (buf.includes(0x0a)) {
        tryParse();
      }
    });

    socket.once('end', tryParse);
    socket.once('error', () => finish({ ok: false, reason: 'remote_error' }));
    socket.once('close', () => {
      if (!settled) tryParse();
    });

    socket.write(payloadLine, 'utf8', (err) => {
      if (err) finish({ ok: false, reason: 'remote_error' });
    });
  });
}

/**
 * Attempt to execute a hook invocation through a resident local daemon.
 * Never consumes stdin if the daemon endpoint cannot be reached.
 */
export async function tryRunHookViaIpc(options: TryHookIpcOptions = {}): Promise<TryHookIpcResult> {
  const env = options.env ?? process.env;
  if (!isHookIpcEnabled(env)) {
    return { handled: false, reason: 'disabled' };
  }

  const endpoint = options.endpoint ?? resolveHookIpcEndpoint(env);
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_HOOK_IPC_CONNECT_TIMEOUT_MS;
  const startedAt = Date.now();

  // Step 1: Connect BEFORE reading stdin so unavailable daemon leaves stdin untouched.
  const socket = await connectWithTimeout(endpoint, connectTimeoutMs);
  if (!socket) {
    return { handled: false, reason: 'unavailable' };
  }

  // Step 2: Connected — now read stdin (or use explicitly supplied rawInput).
  const rawInput = options.rawInput !== undefined
    ? options.rawInput
    : await readHookStdin(
        options.stdin ?? process.stdin,
        options.stdinTimeoutMs ?? resolveHookStdinTimeoutMs(env),
      );

  const request: HookIpcRequest = {
    v: HOOK_IPC_PROTOCOL_VERSION,
    ...(options.agent ? { agent: options.agent } : {}),
    ...(options.event ? { event: options.event } : {}),
    cwd: options.cwd ?? process.cwd(),
    rawInput,
    env: pickHookIpcEnv(env),
  };

  const payloadLine = `${JSON.stringify(request)}\n`;
  if (Buffer.byteLength(payloadLine, 'utf8') > MAX_HOOK_IPC_BYTES) {
    try { socket.destroy(); } catch { /* ignore */ }
    if (options.rawInput === undefined) setPreReadHookStdin(rawInput);
    return { handled: false, reason: 'payload_too_large' };
  }

  const rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_HOOK_IPC_RPC_TIMEOUT_MS;
  const result = await sendIpcRequest(socket, payloadLine, rpcTimeoutMs);
  if (!result.ok) {
    // Stash stdin so in-process fallback receives the exact payload without loss.
    if (options.rawInput === undefined) setPreReadHookStdin(rawInput);
    return { handled: false, reason: result.reason };
  }

  return {
    handled: true,
    stdout: result.response.stdout ?? JSON.stringify({ continue: true }),
    latencyMs: Date.now() - startedAt,
  };
}
