/**
 * One relay operation in its own process. The test bundles this file, starts
 * it with a JSON job and can hold it at the moment before a file is replaced.
 */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

import { runCleanup } from '../../src/sync/cleanup.js';
import { FsRemote } from '../../src/sync/adapters/fs.js';

const job = JSON.parse(process.argv[2]);
const say = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);
const released = new Promise<void>((resolve) => process.stdin.once('data', () => resolve()));

const holdAt = (name: 'rename' | 'rm', pattern: string) => {
  const original = fs.promises[name] as (...args: unknown[]) => Promise<void>;
  let held = false;
  (fs.promises as any)[name] = async (...args: unknown[]) => {
    if (!held && new RegExp(pattern).test(String(name === 'rename' ? args[1] : args[0]).replaceAll('\\', '/'))) {
      held = true;
      say({ state: 'held' });
      await released;
    }
    return original(...args);
  };
  syncBuiltinESMExports();
};
if (job.hold) holdAt(job.hold.call, job.hold.path);

const remote = new FsRemote({ root: job.root, namespace: job.namespace });
say({ state: 'started' });
try {
  const result = job.action === 'cleanup' ? await runCleanup(remote, { dryRun: false })
    : job.action === 'push' ? await remote.push(job.batch)
      : await remote.join(job.member);
  say({ state: 'done', result });
} catch (error) {
  say({ state: 'done', error: (error as Error).name, message: (error as Error).message });
}
process.exit(0);
