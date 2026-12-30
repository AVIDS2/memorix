// Private control channel for the native relay. Never accepts user MCP input.
import { defineCommand, runMain } from 'citty';
import { normalizeCliInvocation } from './invocation.js';
import { serveOptions } from './serve-options.js';
import { bootstrapNativeRelay } from './stdio-share.js';

normalizeCliInvocation();
runMain(defineCommand({
  ...serveOptions,
  async run({ args }) {
    try { await bootstrapNativeRelay(args); }
    catch { process.exitCode = 1; }
    finally { process.stdin.destroy(); }
  },
}), { rawArgs: process.argv.slice(process.argv[2] === 'serve' ? 3 : 2) });
