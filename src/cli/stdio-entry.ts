import { defineCommand, runMain } from 'citty';
import { installCliPipeErrorGuard } from './pipe-errors.js';
import { normalizeCliInvocation } from './invocation.js';
import { connectSharedStdio } from './stdio-share.js';
import { serveOptions } from './serve-options.js';

installCliPipeErrorGuard();
normalizeCliInvocation();
const command = defineCommand({
  ...serveOptions,
  async run({ args }) {
    if (await connectSharedStdio(args)) return;
    const host = await import(new URL('./stdio-host.js', import.meta.url).href) as typeof import('./stdio-host.js');
    await host.startStdio(args, host.createLazyBridge);
  },
});
runMain(command, {rawArgs: process.argv.slice(process.argv[2] === 'serve' ? 3 : 2)});
