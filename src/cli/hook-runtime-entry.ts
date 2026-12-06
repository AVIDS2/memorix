/** Full-memory runtime for hook events that need capture or lifecycle work. */
import { runHook } from '../hooks/handler.js';
import { resolveHookTimeoutMs, runHookWithDeadline } from '../hooks/lifecycle.js';

const args = process.argv.slice(2);
function option(name: string): string | undefined {
  const index = args.indexOf(name);
  const value = index >= 0 ? args[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : undefined;
}

await runHookWithDeadline({
  timeoutMs: resolveHookTimeoutMs(),
  run: () => runHook(option('--agent'), option('--event')),
});
