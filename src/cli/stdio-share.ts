// Local IPC only. No project data travels before both ends prove possession
// of the installation key. Each stream is permanently bound to one client.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import type { Readable, Writable } from 'node:stream';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { resolveToolProfile } from '../server/tool-profile.js';
import type { StdioArgs } from './commands/serve-stdio.js';

const heapFlags = process.execArgv.filter(arg => /^--max[-_]old[-_]space[-_]size=\d+$/.test(arg));
const profiles = ['micro', 'lite', 'team', 'full'] as const;
export type SharedEndpoint = { path: string; key: Buffer };

export function sharedEndpoint(): SharedEndpoint | undefined {
  const file = process.env.MEMORIX_SHARED_STDIO;
  if (!file || !isAbsolute(file)) return;
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size !== 32) throw new Error('Invalid shared stdio key');
  if (process.platform !== 'win32' && ((stat.mode & 0o077) || stat.uid !== process.getuid?.())) {
    throw new Error('Private key permissions required');
  }
  const secret = readFileSync(file);
  if (secret.length !== 32) throw new Error('Invalid shared stdio key');
  // A project config, data location or provider credential must never be
  // inherited from an incompatible launcher. Ignore only presentation flags.
  const env = Object.keys(process.env).filter(k =>
    /^(MEMORIX_|OPENAI_|ANTHROPIC_|GEMINI_|OPENROUTER_|OLLAMA_|AZURE_|INIT_CWD$|NODE_OPTIONS$|HTTPS?_PROXY$|ALL_PROXY$|NO_PROXY$)|(_API_KEY|_BASE_URL)$/i.test(k)
    && !/^(MEMORIX_MODE|MEMORIX_SHARED_STDIO_DEBUG)$/i.test(k)
  ).sort().map(k => [k, process.env[k]]);
  const host = new URL('./stdio-host.js', import.meta.url);
  const scope = JSON.stringify([1, homedir(), process.cwd(), process.execPath, process.version, heapFlags.filter(flag => !flag.endsWith('=4096')),
    host.href, lstatSync(host).mtimeMs, env]);
  const key = createHmac('sha256', secret).update(scope).digest();
  const id = createHmac('sha256', key).update('endpoint').digest('hex').slice(0,32);
  const name = 'memorix-stdio-' + id;
  const path = process.platform === 'win32' ? '\\\\.\\pipe\\' + name :
    process.platform === 'linux' ? '\0' + name : join(dirname(file), name);
  return { path, key };
}

function readExact(socket: Readable, n: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off('readable', read);
      socket.off('close', fail);
      socket.off('end', fail);
    };
    const fail = () => { cleanup(); reject(new Error('IPC handshake closed')); };
    const read = () => {
      const data: Buffer | null = socket.read(n);
      if (!data) return;
      cleanup();
      if (data.length === n) resolve(data);
      else reject(new Error('Incomplete IPC handshake'));
    };
    socket.on('readable', read);
    socket.once('close', fail);
    socket.once('end', fail);
    read();
  });
}

function proof(key: Buffer, side: string, frame: Buffer) {
  return createHmac('sha256', key).update(side).update(frame).digest();
}

export async function acceptClient(socket: Socket, key: Buffer): Promise<StdioArgs | 'stats'> {
  const nonce = randomBytes(32);
  socket.write(nonce);
  const message = await readExact(socket, 65);
  const request = Buffer.concat([nonce, message.subarray(0,33)]);
  if (!timingSafeEqual(proof(key, 'client', request), message.subarray(33))) throw new Error('Invalid client');
  const flags = message[32];
  if (flags > 8) throw new Error('Invalid profile');
  const pid = Buffer.alloc(4);
  pid.writeUInt32BE(process.pid);
  socket.write(Buffer.concat([pid, proof(key, 'host', Buffer.concat([request, pid]))]));
  if (flags === 8) return 'stats';
  return { mode: profiles[flags & 3], 'allow-untracked': Boolean(flags & 4) };
}

// Also used over the private control pipes of the optional native relay.
// Only the short-lived Node helper reads the key or interprets MCP settings.
async function authenticate(input: Readable, output: Writable, endpoint: SharedEndpoint, flags: number) {
  const nonce = await readExact(input, 32);
  const hello = Buffer.concat([randomBytes(32), Buffer.from([flags])]);
  const request = Buffer.concat([nonce, hello]);
  output.write(Buffer.concat([hello, proof(endpoint.key, 'client', request)]));
  const response = await readExact(input, 36);
  const expected = proof(endpoint.key, 'host', Buffer.concat([request, response.subarray(0,4)]));
  if (!timingSafeEqual(expected, response.subarray(4))) throw new Error('Invalid host');
  return response.readUInt32BE();
}

async function dial(endpoint: SharedEndpoint, flags: number) {
  const socket = createConnection(endpoint.path);
  socket.on('error', () => socket.destroy());
  const timer = setTimeout(() => socket.destroy(), 2500);
  try {
    return { socket, pid: await authenticate(socket, socket, endpoint, flags) };
  } catch {
    socket.destroy();
    return undefined;
  } finally { clearTimeout(timer); }
}

// A short-lived second IPC listener elects just one launcher during a burst.
// Nothing persists after a crash on Windows or Linux.
async function acquireLauncher(path: string) {
  const lock = createServer(s => s.destroy());
  return new Promise<boolean>(resolve => {
    lock.on('error', () => resolve(false));
    lock.listen(path + '-start', () => resolve(true));
  }).then(won => won ? lock : undefined);
}

async function attach(endpoint: SharedEndpoint, flags: number) {
  const running = await dial(endpoint, flags);
  if (running) return running;
  const lock = await acquireLauncher(endpoint.path);
  try {
    if (lock) {
      const raced = await dial(endpoint, flags);
      if (raced) return raced;
      const host = fileURLToPath(new URL('./stdio-host.js', import.meta.url));
      const child = spawn(process.execPath, [...heapFlags, host], {
        stdio: 'ignore', windowsHide: true, detached: true,
      });
      child.on('error', () => {});
      child.unref();
    }
    // Cold starts on mounted filesystems can exceed three seconds. Avoid
    // launching a second runtime while the elected host is still loading.
    for (const ms of [25,50,75,100,150,250,350,500,700,900,1000,1200,1500,1700]) {
      await delay(ms);
      const ready = await dial(endpoint, flags);
      if (ready) return ready;
    }
  } finally { lock?.close(); }
}

function clientFlags(args: StdioArgs) {
  const profile = resolveToolProfile({ explicit: args.mode, envValue: process.env.MEMORIX_MODE, fallback: 'micro' });
  return profiles.indexOf(profile) | (args['allow-untracked'] ? 4 : 0);
}

export async function bootstrapNativeRelay(args: StdioArgs) {
  const endpoint = sharedEndpoint();
  if (!endpoint || /[\r\n]/.test(endpoint.path)) throw new Error('Sharing disabled');
  // Elect a host without opening an MCP session. The relay connects directly
  // and passes only the handshake to this helper before reading client stdin.
  const probe = await attach(endpoint, 8);
  if (!probe) throw new Error('No shared host');
  probe.socket.destroy();
  process.stdout.write(endpoint.path + '\n');
  const pid = await authenticate(process.stdin, process.stdout, endpoint, clientFlags(args));
  if (process.env.MEMORIX_SHARED_STDIO_DEBUG === '1') console.error('[memorix] shared stdio pid=' + pid);
  process.stdout.write('OK');
}

/** Fallback is permitted only before consuming any client input. Never replay a write. */
export async function connectSharedStdio(args: StdioArgs): Promise<boolean> {
  const flags = clientFlags(args);
  let peer;
  try {
    const endpoint = sharedEndpoint();
    if (!endpoint) return false;
    peer = await attach(endpoint, flags);
  } catch { /* no input has been consumed */ }
  if (!peer) {
    console.error('[memorix] Shared stdio unavailable, using an isolated server');
    return false;
  }
  const { socket, pid } = peer;
  if (process.env.MEMORIX_SHARED_STDIO_DEBUG === '1') console.error('[memorix] shared stdio pid=' + pid);
  socket.once('close', () => {
    process.stdin.unpipe(socket);
    process.stdin.destroy();
  });
  process.stdin.once('error', () => socket.destroy());
  process.stdin.once('close', () => { if (!socket.writableEnded) socket.end(); });
  socket.pipe(process.stdout, {end:false});
  process.stdin.pipe(socket);
  return true;
}

// Diagnostic connections never launch a host, bind a project or send MCP.
export async function sharedHostStats() {
  try {
    const endpoint = sharedEndpoint();
    if (!endpoint) return { status: 'off' };
    const peer = await dial(endpoint, 8);
    if (!peer) return { status: 'no-matching-host' };
    const timer = setTimeout(() => peer.socket.destroy(), 1500);
    try {
      const stats = await readExact(peer.socket, 24);
      const rows = stats.readInt32BE(20);
      return { status: 'connected', pid: peer.pid, clients: stats.readUInt32BE(),
        rssBytes: stats.readDoubleBE(4), heapBytes: stats.readDoubleBE(12),
        standby: rows >= 0, parkedRows: Math.max(0, rows) };
    } finally {
      clearTimeout(timer);
      peer.socket.destroy();
    }
  } catch { return { status: 'unavailable' }; }
}
