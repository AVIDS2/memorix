import { spawn } from 'node:child_process';

const SESSION_ID = `omp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const HOOK_TIMEOUT_MS = 30_000;
const MAX_TELEMETRY_QUEUE = 32;

function asText(value) {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && typeof item.text === 'string') return item.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function latestAssistantText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || typeof message !== 'object') continue;
    if (message.role && message.role !== 'assistant') continue;
    const content = message.content ?? message.message?.content;
    const text = asText(content).trim();
    if (text) return text;
  }
  return '';
}

function compactionEntryPayload(entry) {
  if (!entry || typeof entry !== 'object') return undefined;
  const payload = {
    id: typeof entry.id === 'string' ? entry.id : undefined,
    summary: typeof entry.summary === 'string' ? entry.summary : undefined,
    tokensBefore: typeof entry.tokensBefore === 'number' ? entry.tokensBefore : undefined,
    firstKeptEntryId: typeof entry.firstKeptEntryId === 'string' ? entry.firstKeptEntryId : undefined,
  };
  if (entry.details && typeof entry.details === 'object') {
    payload.details = entry.details;
  }
  return payload;
}

function spawnCommandAsync(command, args, input, timeoutMs = HOOK_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    // Declared before finish(): spawn() can throw synchronously (E2BIG, or
    // ENOEXEC on macOS for a script without an interpreter line), and the catch
    // below settles before any timer exists.
    let timer;
    const finish = (outcome) => {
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
      finish({ status: null, stdout: '', stderr: '', error });
      return;
    }

    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore kill failure
      }
      finish({ status: null, stdout, stderr, error: new Error(`Command timed out after ${timeoutMs}ms`) });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout?.setEncoding('utf-8');
    child.stderr?.setEncoding('utf-8');
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => finish({ status: null, stdout, stderr, error }));
    child.on('close', (status) => finish({ status, stdout, stderr, error: null }));

    try {
      child.stdin?.on('error', () => {});
      if (typeof input === 'string') {
        child.stdin?.end(input);
      } else {
        child.stdin?.end();
      }
    } catch {
      // ignore EPIPE
    }
  });
}

let preferLegacyCli = false;

async function runHookAsync(payload) {
  const data = JSON.stringify({
    agent: 'omp',
    session_id: SESSION_ID,
    timestamp: new Date().toISOString(),
    ...payload,
  });

  const hookBin = process.platform === 'win32' ? 'memorix-hook.cmd' : 'memorix-hook';
  const cliBin = process.platform === 'win32' ? 'memorix.cmd' : 'memorix';

  let result;
  if (!preferLegacyCli) {
    result = await spawnCommandAsync(hookBin, ['--agent', 'omp'], data);
    const missingBin =
      // ENOEXEC/EACCES: present but not runnable, e.g. a memorix-hook shipped
      // without its interpreter line. `memorix hook` still works there.
      ['ENOENT', 'ENOEXEC', 'EACCES'].includes(result.error?.code) ||
      (result.status === 127) ||
      (process.platform === 'win32' && result.status === 1 && /is not recognized/i.test(result.stderr));
    if (missingBin) {
      preferLegacyCli = true;
      result = await spawnCommandAsync(cliBin, ['hook', '--agent', 'omp'], data);
    }
  } else {
    result = await spawnCommandAsync(cliBin, ['hook', '--agent', 'omp'], data);
  }

  if (result.error || result.status !== 0) {
    const detail = result.error?.message || (result.stderr || result.stdout || '').slice(0, 240);
    console.error('[memorix-omp] hook failed:', payload.hook_event_name, detail);
    return undefined;
  }

  try {
    return result.stdout ? JSON.parse(result.stdout) : undefined;
  } catch (error) {
    console.error('[memorix-omp] hook delivery failed:', payload.hook_event_name, error?.message ?? error);
    return undefined;
  }
}

async function runCliAsync(args) {
  const cliBin = process.platform === 'win32' ? 'memorix.cmd' : 'memorix';
  const result = await spawnCommandAsync(cliBin, args);
  if (result.error || result.status !== 0) {
    const detail = result.error?.message || (result.stderr || result.stdout || '').slice(0, 500);
    return `Memorix command failed: ${detail}`;
  }
  return result.stdout.trim() || 'Memorix command completed.';
}

function createTelemetryQueue() {
  const pending = [];
  let running = false;

  const drain = async () => {
    if (running) return;
    running = true;
    try {
      while (pending.length > 0) {
        const next = pending.shift();
        if (!next) continue;
        // Telemetry is best effort: one bad payload (a circular or BigInt value
        // in tool details) must not reject drain() and end the host.
        try {
          await runHookAsync(next);
        } catch (error) {
          if (process.env.MEMORIX_DEBUG === '1') {
            console.error('[memorix] telemetry hook failed:', next.hook_event_name, error?.message ?? error);
          }
        }
      }
    } finally {
      running = false;
    }
  };

  return {
    enqueue(payload) {
      if (pending.length >= MAX_TELEMETRY_QUEUE) {
        pending.shift();
      }
      pending.push(payload);
      void drain();
    },
  };
}

export default function memorixOmpExtension(pi) {
  let session = {};
  const telemetry = createTelemetryQueue();

  pi.on('session_start', async (event, ctx) => {
    const current = session = { cwd: ctx.cwd };
    const output = await runHookAsync({
      hook_event_name: 'omp.session_start',
      cwd: ctx.cwd,
      reason: event.reason,
    });
    current.pending = output?.systemMessage;
  });

  pi.on('before_agent_start', async (event, ctx) => {
    const current = session;
    const pending = current.cwd === ctx.cwd ? current.pending : undefined;
    current.pending = undefined;
    const output = await runHookAsync({
      hook_event_name: 'omp.before_agent_start',
      cwd: ctx.cwd,
      prompt: event.prompt,
    });
    if (current !== session) return;
    current.privateTurn = output?.memoryAllowed === false;
    if (current.privateTurn) return;
    const content = output?.systemMessage || (output?.memoryAllowed === true && pending);
    if (!content) return undefined;
    return {
      message: {
        customType: 'memorix',
        content,
        display: false,
      },
    };
  });

  // Subscribe only to `tool_result` to avoid duplicate `post_tool` hook spawns.
  pi.on('tool_result', (event, ctx) => {
    if (session.privateTurn) return;
    telemetry.enqueue({
      hook_event_name: 'omp.tool_result',
      cwd: ctx.cwd,
      tool_name: event.toolName,
      tool_input: event.input,
      tool_result: {
        content: event.content,
        details: event.details,
        isError: event.isError,
      },
    });
  });

  pi.on('agent_end', (event, ctx) => {
    if (session.privateTurn) return;
    const text = latestAssistantText(event.messages);
    if (!text) return;
    telemetry.enqueue({
      hook_event_name: 'omp.agent_end',
      cwd: ctx.cwd,
      ai_response: text,
    });
  });

  pi.on('session_before_compact', (_event, ctx) => {
    if (session.privateTurn) return;
    telemetry.enqueue({
      hook_event_name: 'omp.session_before_compact',
      cwd: ctx.cwd,
      compaction_reason: 'unknown',
    });
  });

  pi.on('session_compact', (event, ctx) => {
    if (session.privateTurn) return;
    telemetry.enqueue({
      hook_event_name: 'omp.session_compact',
      cwd: ctx.cwd,
      compaction_entry: compactionEntryPayload(event.compactionEntry),
      from_extension: event.fromExtension === true,
    });
  });

  pi.on('session_shutdown', (event, ctx) => {
    telemetry.enqueue({
      hook_event_name: 'omp.session_shutdown',
      cwd: ctx.cwd,
      reason: event.reason,
    });
  });

  pi.registerCommand('memorix', {
    description: 'Search Memorix project memory',
    handler: async (rawArgs) => {
      const query = Array.isArray(rawArgs) ? rawArgs.join(' ') : asText(rawArgs);
      return query.trim()
        ? runCliAsync(['search', query])
        : runCliAsync(['recent', '--limit', '5']);
    },
  });
}
