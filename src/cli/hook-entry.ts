/** Low-overhead hook executable, separate from the full interactive CLI bundle. */
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveCliHeapMb } from './heap.js';
import { readHookStdin, resolveHookStdinTimeoutMs } from '../hooks/lifecycle.js';
import { isAntigravityAllowOnlyEvent, quietPrompt } from '../hooks/fast-path.js';
import { consumePreReadHookStdin, setPreReadHookStdin } from '../hooks/ipc-protocol.js';
import { tryRunHookViaIpc } from '../hooks/ipc-client.js';

const args = process.argv.slice(2);
function option(name: string): string | undefined {
  const index = args.indexOf(name);
  const value = index >= 0 ? args[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : undefined;
}

const agent = option('--agent');
const event = option('--event') ?? '';

if (isAntigravityAllowOnlyEvent(agent, event)) {
  // Read the small host payload so exiting cannot race its pipe writer. A
  // broken/held-open stdin must not consume Antigravity's ten-second budget.
  await readHookStdin(process.stdin, Math.min(resolveHookStdinTimeoutMs(), 100));
  await new Promise<void>((resolve) => process.stdout.write(JSON.stringify({ decision: 'allow' }), () => resolve()));
  process.exit(0);
}

// Fast resident IPC channel: if the local Memorix daemon is listening on its
// Named Pipe / Unix Domain Socket, dispatch the hook payload in a few ms
// without loading the 7MB+ hook-runtime.js bundle. Falls back transparently
// with zero stdin loss when no daemon is active.
const ipcResult = await tryRunHookViaIpc({ agent, event: event || undefined });
if (ipcResult.handled) {
  await new Promise<void>((resolve) => process.stdout.write(ipcResult.stdout, () => resolve()));
  process.exit(0);
}

// On cold starts bypass the runtime for unambiguous no-ops only. Replay the
// exact payload if the full handler is needed, including after IPC timeout.
if (agent && ['codex', 'claude', 'gemini-cli', 'codebuddy', 'qwen', 'cursor'].includes(agent) &&
    (!event || event === 'UserPromptSubmit' || event === 'BeforeAgent' || event === 'beforeSubmitPrompt') && !process.env.MEMORIX_HOOK_HEAP_MB) {
  const raw = consumePreReadHookStdin() ?? await readHookStdin(process.stdin, resolveHookStdinTimeoutMs());
  const quiet = quietPrompt(agent, event, raw);
  if (quiet) {
    await new Promise<void>(resolve => process.stdout.write(quiet, () => resolve()));
    process.exit(0);
  }
  setPreReadHookStdin(raw);
}

// Execute hook-runtime in-process by default to avoid an extra Node cold start.
// Only respawn when the operator explicitly asks for a custom MEMORIX_HOOK_HEAP_MB
// and this process has not already been respawned.
const hookRuntime = fileURLToPath(new URL('./hook-runtime.js', import.meta.url));
if (process.env.MEMORIX_HOOK_HEAP_MB && !process.env.__MEMORIX_HEAP) {
  const result = spawnSync(process.execPath, [
    `--max-old-space-size=${resolveCliHeapMb(['hook'])}`,
    hookRuntime,
    ...args,
  ], {
    stdio: 'inherit',
    env: { ...process.env, __MEMORIX_HEAP: '1' },
    windowsHide: true,
  });

  if (result.error) {
    process.stderr.write(`[memorix] could not start hook handler: ${result.error.message}\n`);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}

await import(pathToFileURL(hookRuntime).href);
