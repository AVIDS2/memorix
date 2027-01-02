// Avoid starting the complete local CLI just to contact the personal service.
import { normalizeCliInvocation, remoteProfileSelected } from './invocation.js';
import { installCliPipeErrorGuard } from './pipe-errors.js';
import { runPersonalCli } from './remote-personal.js';

installCliPipeErrorGuard();
const json = process.argv.some(arg => ['--briefJson', '--brief-json', '--json'].includes(arg));
try {
  normalizeCliInvocation();
  if (!remoteProfileSelected() || process.argv[2] !== 'memory' || process.argv[3] !== 'long-term') {
    throw new Error('Expected a remote personal command.');
  }
  await runPersonalCli(process.argv.slice(4), json);
} catch (error) {
  const message = error instanceof Error ? error.message : 'Personal memory unavailable.';
  console.error(json ? JSON.stringify({ error: message }, null, 2) : 'Error: ' + message);
  process.exitCode = 1;
}
