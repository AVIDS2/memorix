import { spawn } from 'node:child_process';

const SESSION_ID = `openclaw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const COMMAND_LABEL = 'memorix-hook --agent openclaw';
const HOOK_TIMEOUT_MS = 30_000;

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify({ unserializable: true });
  }
}

interface SpawnOutcome {
  status: number | null;
  stdout: string;
  stderr: string;
  error: NodeJS.ErrnoException | null;
}

function spawnCommandAsync(command: string, args: string[], input: string): Promise<SpawnOutcome> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    // Declared before finish(): spawn() can throw synchronously (E2BIG, or
    // ENOEXEC on macOS for a script without an interpreter line), and the catch
    // below settles before any timer exists.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (outcome: SpawnOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    let child;
    try {
      child = spawn(command, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: process.platform === 'win32',
        windowsHide: true,
        env: { ...process.env, __MEMORIX_HEAP: '1' },
      });
    } catch (error) {
      finish({ status: null, stdout: '', stderr: '', error: error as NodeJS.ErrnoException });
      return;
    }

    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore kill failure
      }
      finish({ status: null, stdout, stderr, error: new Error(`Hook timed out after ${HOOK_TIMEOUT_MS}ms`) });
    }, HOOK_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout?.setEncoding('utf-8');
    child.stderr?.setEncoding('utf-8');
    child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', (error: NodeJS.ErrnoException) => finish({ status: null, stdout, stderr, error }));
    child.on('close', (status: number | null) => finish({ status, stdout, stderr, error: null }));

    try {
      child.stdin?.on('error', () => {});
      child.stdin?.end(input);
    } catch {
      // ignore EPIPE
    }
  });
}

let preferLegacyCli = false;

async function runMemorixHook(payload: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
  const input = safeJson({
    agent: 'openclaw',
    session_id: SESSION_ID,
    timestamp: new Date().toISOString(),
    ...payload,
  });

  const hookBin = process.platform === 'win32' ? 'memorix-hook.cmd' : 'memorix-hook';
  const cliBin = process.platform === 'win32' ? 'memorix.cmd' : 'memorix';

  let result: SpawnOutcome;
  if (!preferLegacyCli) {
    result = await spawnCommandAsync(hookBin, ['--agent', 'openclaw'], input);
    const missingBin =
      // ENOEXEC/EACCES: present but not runnable, e.g. a memorix-hook shipped
      // without its interpreter line. `memorix hook` still works there.
      ['ENOENT', 'ENOEXEC', 'EACCES'].includes(result.error?.code ?? '') ||
      result.status === 127 ||
      (process.platform === 'win32' && result.status === 1 && /is not recognized/i.test(result.stderr));
    if (missingBin) {
      preferLegacyCli = true;
      result = await spawnCommandAsync(cliBin, ['hook', '--agent', 'openclaw'], input);
    }
  } else {
    result = await spawnCommandAsync(cliBin, ['hook', '--agent', 'openclaw'], input);
  }

  if (result.error || result.status !== 0) {
    const detail = result.error?.message || (result.stderr || result.stdout || '').slice(0, 240);
    console.error('[memorix-openclaw] hook failed:', COMMAND_LABEL, detail);
    return undefined;
  }

  try {
    return result.stdout ? (JSON.parse(result.stdout) as Record<string, unknown>) : undefined;
  } catch (error) {
    console.error('[memorix-openclaw] hook delivery failed:', COMMAND_LABEL, error instanceof Error ? error.message : error);
    return undefined;
  }
}

export default async function handler(event: Record<string, unknown>): Promise<void> {
  const type = typeof event.type === 'string' ? event.type : 'event';
  const action = typeof event.action === 'string' ? event.action : 'unknown';
  const hookEventName = `${type}:${action}`;
  const output = await runMemorixHook({
    hook_event_name: `openclaw.${hookEventName}`,
    openclaw_event: event,
  });

  const systemMessage = typeof output?.systemMessage === 'string' ? output.systemMessage : '';
  const context = event.context as { bootstrapFiles?: unknown[] } | undefined;
  if (hookEventName === 'agent:bootstrap' && systemMessage && Array.isArray(context?.bootstrapFiles)) {
    context.bootstrapFiles.push({
      path: 'MEMORIX.md',
      content: systemMessage,
    });
  }
}
