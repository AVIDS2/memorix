/**
 * Local Resident Hook IPC Server
 *
 * Hosted inside the Memorix HTTP control-plane daemon (`serve-http.ts`) so
 * short-lived agent hook invocations can execute in a few milliseconds without
 * loading the 7MB+ `hook-runtime.js` bundle on every tool call.
 */

import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  HOOK_IPC_PROTOCOL_VERSION,
  MAX_HOOK_IPC_BYTES,
  isHookIpcEnabled,
  isWindowsNamedPipe,
  resolveHookIpcEndpoint,
  type HookIpcRequest,
  type HookIpcResponse,
} from './ipc-protocol.js';

export type HookIpcRequestHandler = (request: HookIpcRequest) => Promise<string>;

export interface HookIpcServerHandle {
  endpoint: string;
  started: boolean;
  stats: () => { handled: number; errors: number; rejected: number };
  close: () => Promise<void>;
}

export interface StartHookIpcServerOptions {
  endpoint?: string;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  handleRequest: HookIpcRequestHandler;
  requestTimeoutMs?: number;
}

function probeLiveSocket(endpoint: string, timeoutMs = 120): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection(endpoint);
    const finish = (alive: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(alive);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function sendResponse(socket: net.Socket, response: HookIpcResponse): void {
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.end(`${JSON.stringify(response)}\n`, 'utf8');
  } catch {
    try { socket.destroy(); } catch { /* ignore */ }
  }
}

export async function startHookIpcServer(
  options: StartHookIpcServerOptions,
): Promise<HookIpcServerHandle> {
  const env = options.env ?? process.env;
  const endpoint = options.endpoint ?? resolveHookIpcEndpoint(env);
  const requestTimeoutMs = options.requestTimeoutMs ?? 10_000;

  const counters = { handled: 0, errors: 0, rejected: 0 };
  const noopHandle: HookIpcServerHandle = {
    endpoint,
    started: false,
    stats: () => ({ ...counters }),
    close: async () => {},
  };

  if (!options.endpoint && !isHookIpcEnabled(env)) {
    return noopHandle;
  }

  const isPipe = isWindowsNamedPipe(endpoint);

  // On POSIX, reclaim stale socket files safely without displacing a live daemon.
  if (!isPipe) {
    mkdirSync(path.dirname(endpoint), { recursive: true });
    if (existsSync(endpoint)) {
      const alive = await probeLiveSocket(endpoint);
      if (alive) {
        return noopHandle;
      }
      try {
        unlinkSync(endpoint);
      } catch {
        // Ignore race if removed concurrently.
      }
    }
  }

  const activeSockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    activeSockets.add(socket);
    socket.once('close', () => activeSockets.delete(socket));

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let processed = false;

    const timer = setTimeout(() => {
      if (processed) return;
      processed = true;
      counters.rejected++;
      sendResponse(socket, {
        v: HOOK_IPC_PROTOCOL_VERSION,
        ok: false,
        error: 'request_timeout',
      });
    }, requestTimeoutMs);
    timer.unref?.();

    const processLine = async (rawLine: string) => {
      if (processed) return;
      processed = true;
      clearTimeout(timer);

      const startedAt = Date.now();
      let request: HookIpcRequest;
      try {
        const parsed = JSON.parse(rawLine) as Partial<HookIpcRequest>;
        if (
          !parsed ||
          typeof parsed !== 'object' ||
          parsed.v !== HOOK_IPC_PROTOCOL_VERSION ||
          typeof parsed.cwd !== 'string' ||
          typeof parsed.rawInput !== 'string'
        ) {
          counters.rejected++;
          sendResponse(socket, {
            v: HOOK_IPC_PROTOCOL_VERSION,
            ok: false,
            error: 'invalid_request',
          });
          return;
        }
        request = {
          v: parsed.v,
          ...(typeof parsed.agent === 'string' ? { agent: parsed.agent } : {}),
          ...(typeof parsed.event === 'string' ? { event: parsed.event } : {}),
          cwd: parsed.cwd,
          rawInput: parsed.rawInput,
          ...(parsed.env && typeof parsed.env === 'object' ? { env: parsed.env } : {}),
        };
      } catch {
        counters.rejected++;
        sendResponse(socket, {
          v: HOOK_IPC_PROTOCOL_VERSION,
          ok: false,
          error: 'invalid_json',
        });
        return;
      }

      try {
        const stdout = await options.handleRequest(request);
        counters.handled++;
        sendResponse(socket, {
          v: HOOK_IPC_PROTOCOL_VERSION,
          ok: true,
          stdout,
          latencyMs: Date.now() - startedAt,
        });
      } catch (error) {
        counters.errors++;
        sendResponse(socket, {
          v: HOOK_IPC_PROTOCOL_VERSION,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          latencyMs: Date.now() - startedAt,
        });
      }
    };

    socket.on('data', (chunk: Buffer | string) => {
      if (processed) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      totalBytes += buf.length;
      if (totalBytes > MAX_HOOK_IPC_BYTES) {
        processed = true;
        clearTimeout(timer);
        counters.rejected++;
        sendResponse(socket, {
          v: HOOK_IPC_PROTOCOL_VERSION,
          ok: false,
          error: 'payload_too_large',
        });
        return;
      }
      chunks.push(buf);
      const combined = Buffer.concat(chunks).toString('utf8');
      const newlineIdx = combined.indexOf('\n');
      if (newlineIdx >= 0) {
        void processLine(combined.slice(0, newlineIdx).trim());
      }
    });

    socket.once('end', () => {
      if (processed) return;
      const combined = Buffer.concat(chunks).toString('utf8').trim();
      if (combined) {
        void processLine(combined);
      } else {
        processed = true;
        clearTimeout(timer);
        socket.end();
      }
    });

    socket.once('error', () => {
      clearTimeout(timer);
      try { socket.destroy(); } catch { /* ignore */ }
    });
  });

  const bound = await new Promise<boolean>((resolve) => {
    const onError = () => {
      server.removeListener('listening', onListening);
      resolve(false);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve(true);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(endpoint);
  });

  if (!bound) {
    try { server.close(); } catch { /* ignore */ }
    return noopHandle;
  }

  if (!isPipe) {
    try {
      chmodSync(endpoint, 0o600);
    } catch {
      // Best-effort permission lock on platforms supporting POSIX modes.
    }
  }

  // Keep the IPC server non-blocking for normal Node shutdown if HTTP closes first.
  server.unref();

  let closed = false;
  return {
    endpoint,
    started: true,
    stats: () => ({ ...counters }),
    close: async () => {
      if (closed) return;
      closed = true;
      for (const socket of activeSockets) {
        try { socket.destroy(); } catch { /* ignore */ }
      }
      activeSockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      if (!isPipe) {
        try { unlinkSync(endpoint); } catch { /* ignore */ }
      }
    },
  };
}
