import { Console } from 'node:console';
import { appendFile, lstat, rename } from 'node:fs/promises';
import { Writable } from 'node:stream';

export const LOG_LIMIT = 8 * 1024 * 1024;

// A single writer preserves ordering. Rotate by rename, never truncate a
// path that could be an alias for a database or another user's document.
export function rollingLog(file: string, limit = LOG_LIMIT) {
  return new Writable({
    write(chunk: Buffer, _encoding, done) {
      async function append() {
        const entry = await lstat(file).catch(error => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        });
        if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new Error('Unsafe log path');
        const data = chunk.subarray(Math.max(0, chunk.length - limit));
        if (entry && entry.size + data.length > limit) {
          const prev = await lstat(file + '.prev').catch(() => undefined);
          if (prev && (!prev.isFile() || prev.nlink !== 1)) throw new Error('Unsafe previous log');
          await rename(file, file + '.prev');
        }
        await appendFile(file, data, { mode: 0o600 });
      }
      append().then(() => done(), () => {
        // Diagnostics must never interrupt the memory service.
        done();
      });
    },
  });
}

export function directBackgroundLogs(file: string, limit = LOG_LIMIT) {
  const stream = rollingLog(file, limit);
  globalThis.console = new Console({ stdout: stream, stderr: stream });
}
