// A bounded, installation-local service for compatible stdio clients.
// The SDK, database facade and loaded models reside in this process alone.
import { createServer, type Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { startStdio } from './commands/serve-stdio.js';
import { createLazyBridge, parkedRows } from './stdio-bridge.js';
import { acceptClient, sharedEndpoint } from './stdio-share.js';

export { createLazyBridge, startStdio };

function serve() {
  const endpoint = sharedEndpoint();
  if (!endpoint) throw new Error('Shared stdio key required');
  const clients = new Set<Socket>();
  let connected = 0;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let retireAt = 0;
  let stopping = false;
  function retire() {
    if (stopping || clients.size) return;
    stopping = true;
    server.close();
    // Optional model libraries may own native handles past the last transport.
    // All client close promises have settled before idle retirement.
    setTimeout(() => process.exit(0), 1000).unref();
  }
  function schedule() {
    clearTimeout(idle);
    if (connected || stopping) return;
    // Diagnostics and failed handshakes never buy another idle window.
    retireAt ||= performance.now() + 3000;
    if (!clients.size) idle = setTimeout(retire, Math.max(0, retireAt - performance.now()));
  }
  const server = createServer(async socket => {
    if (stopping || clients.size >= 64) { socket.destroy(); return; }
    clearTimeout(idle);
    clients.add(socket);
    socket.on('error', () => socket.destroy());
    const timer = setTimeout(() => socket.destroy(), 3000);
    const disconnected = new Promise<void>(resolve => socket.once('close', () => resolve()));
    let close;
    let admitted = false;
    try {
      const args = await acceptClient(socket, endpoint.key);
      clearTimeout(timer);
      if (socket.destroyed) return;
      if (args === 'stats') {
        const stats = Buffer.alloc(24);
        stats.writeUInt32BE(connected);
        const { rss, heapUsed } = process.memoryUsage();
        stats.writeDoubleBE(rss, 4);
        stats.writeDoubleBE(heapUsed, 12);
        stats.writeInt32BE(parkedRows() ?? -1, 20);
        socket.end(stats);
        return;
      }
      admitted = true;
      retireAt = 0;
      connected++;
      close = await startStdio(args, createLazyBridge, socket);
      socket.resume();
      await disconnected;
    } catch {
      socket.destroy();
    } finally {
      clearTimeout(timer);
      try { await close?.(); } finally {
        if (admitted) connected--;
        clients.delete(socket);
        schedule();
      }
    }
  });
  server.on('error', () => { process.exitCode = 1; });
  server.listen(endpoint.path, schedule);
  const shutdown = () => {
    for (const client of clients) client.destroy();
    if (!clients.size) retire();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) serve();
