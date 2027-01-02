// Keep project reads independent of the local CLI and its storage initialization.
import { parseArgs } from 'citty';
import { asStringArg, emitError, lastStringArg } from './cli-args.js';
import { normalizeCliInvocation } from './invocation.js';
import { installCliPipeErrorGuard } from './pipe-errors.js';
import { runRemoteRead } from './remote-read.js';

installCliPipeErrorGuard();
const jsonRequested = process.argv.includes('--json');
try {
  const invocation = normalizeCliInvocation();
  if (invocation.actorId) throw new Error('Remote reads use device grants. Actor overrides are unsupported.');
  const shortcut = process.argv[2] === 'search';
  const args = parseArgs(process.argv.slice(3), {
    query: { type: 'string' }, id: { type: 'string' }, ids: { type: 'string' },
    limit: { type: 'string' }, quality: { type: 'string' }, retrieval: { type: 'string' },
    status: { type: 'string' }, scope: { type: 'string' }, visibility: { type: 'string' },
    json: { type: 'boolean' },
  });
  const action = shortcut ? 'search' : args._[0] ?? '';
  const positional = shortcut ? args._ : args._.slice(1);
  // Remote search is normalized to `memory search` by the full CLI as well.
  const readArgs = shortcut ? { ...args, _: ['search', ...positional] } : args;
  const input = action === 'search'
    ? asStringArg(readArgs.query) || positional.join(' ')
    : lastStringArg(args.ids) || lastStringArg(args.id) || positional.join(',');
  try {
    await runRemoteRead(action, readArgs, input, !!args.json);
  } catch (error) {
    emitError(error instanceof Error ? error.message : 'Remote memory read failed.', !!args.json);
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(jsonRequested ? JSON.stringify({ error: message }) : `Memorix CLI invocation error: ${message}`);
  process.exitCode = 1;
}
