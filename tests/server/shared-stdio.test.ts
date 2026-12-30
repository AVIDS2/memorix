import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createServer, createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { acceptClient } from '../../src/cli/stdio-share.js';

describe('shared stdio admission', () => {
  it.each([false, true])('rejects an unauthenticated client before MCP starts (short frame: %s)', async short => {
    const name = 'mx-handshake-' + randomBytes(10).toString('hex');
    const address = process.platform === 'win32' ? '\\\\.\\pipe\\' + name : join(tmpdir(), name);
    const server = createServer();
    server.listen(address);
    await once(server, 'listening');
    const connected = once(server, 'connection');
    const client = createConnection(address);
    const [socket] = await connected;
    try {
      const result = acceptClient(socket, randomBytes(32));
      const [challenge] = await once(client, 'data');
      expect(challenge).toHaveLength(32);
      client.end(Buffer.alloc(short ? 8 : 65));
      await expect(result).rejects.toThrow(/Invalid client|handshake/);
    } finally {
      client.destroy();
      socket.destroy();
      server.close();
    }
  });
});
