import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Pi, OMP and OpenClaw load these hooks into their own process. A hook that cannot
// start must never take the host down: macOS throws ENOEXEC synchronously from
// spawn() for a `memorix-hook` without an interpreter line (Memorix 1.11.1 to
// 2.0.x), and E2BIG or an invalid env value throws synchronously everywhere.

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn: spawnMock }));

function syncSpawnError(code: string): Error {
  return Object.assign(new Error(`spawn ${code}`), { code });
}

function childThatPrints(stdout: string) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    stdin: PassThrough;
    kill: () => void;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.kill = () => {};
  setImmediate(() => {
    child.stdout.end(stdout);
    child.stderr.end();
    setImmediate(() => child.emit('close', 0));
  });
  return child;
}

type Handler = (event: unknown, ctx: unknown) => unknown;

async function loadExtension(relPath: string) {
  vi.resetModules();
  const mod = await import(relPath);
  const handlers = new Map<string, Handler>();
  mod.default({
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    registerCommand: () => {},
  });
  return handlers;
}

const extensions = [
  { name: 'pi', path: '../../plugins/pi/memorix/extensions/memorix.js' },
  { name: 'omp', path: '../../plugins/omp/memorix/extensions/memorix.js' },
];

describe.each(extensions)('$name extension', ({ name, path }) => {
  const ctx = { cwd: '/tmp/project' };
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);

  beforeEach(() => {
    spawnMock.mockReset();
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    vi.restoreAllMocks();
  });

  it('uses startup context once and never carries it into a different directory', async () => {
    spawnMock.mockImplementation(() => childThatPrints(JSON.stringify({ memoryAllowed: true })));
    const handlers = await loadExtension(path);
    const start = () => {
      spawnMock.mockImplementationOnce(() => childThatPrints(JSON.stringify({ systemMessage: 'context' })));
      return handlers.get('session_start')!({}, ctx);
    };
    const turn = (dir = ctx) => handlers.get('before_agent_start')!({ prompt: 'continue' }, dir);
    await start();
    expect(await turn()).toMatchObject({ message: { content: 'context' } });
    expect(await turn()).toBeUndefined();
    await start();
    expect(await turn({ cwd: '/tmp/other' })).toBeUndefined();
  });

  it('discards startup context and skips capture for a private turn', async () => {
    spawnMock.mockImplementationOnce(() => childThatPrints(JSON.stringify({ systemMessage: 'context' })))
      .mockImplementationOnce(() => childThatPrints(JSON.stringify({ memoryAllowed: false })))
      .mockImplementation(() => childThatPrints(JSON.stringify({ memoryAllowed: true })));
    const handlers = await loadExtension(path);
    await handlers.get('session_start')!({}, ctx);
    expect(await handlers.get('before_agent_start')!({ prompt: '这次别用记忆' }, ctx)).toBeUndefined();
    handlers.get('tool_result')!({ toolName: 'read' }, ctx);
    handlers.get('agent_end')!({ messages: [{ role: 'assistant', content: 'private' }] }, ctx);
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(await handlers.get('before_agent_start')!({ prompt: 'continue' }, ctx)).toBeUndefined();
  });

  it.each(['ENOEXEC', 'EACCES'])(
    'falls back to `memorix hook` when memorix-hook exists but cannot run (%s)',
    async (code) => {
      spawnMock.mockImplementation((command: string) => {
        if (command.startsWith('memorix-hook')) throw syncSpawnError(code);
        return childThatPrints(JSON.stringify({ systemMessage: 'remembered context' }));
      });
      const handlers = await loadExtension(path);

      await handlers.get('session_start')!({ reason: 'startup' }, ctx);
      const injected = await handlers.get('before_agent_start')!({ prompt: 'hi' }, ctx);

      expect(spawnMock.mock.calls.map(([command, args]) => [command, args[0]])).toContainEqual([
        process.platform === 'win32' ? 'memorix.cmd' : 'memorix',
        'hook',
      ]);
      expect(injected).toMatchObject({ message: { content: expect.stringContaining('remembered context') } });
    },
  );

  it('resolves context hooks when no hook command can start', async () => {
    spawnMock.mockImplementation(() => {
      throw syncSpawnError('E2BIG');
    });
    const handlers = await loadExtension(path);

    await expect(handlers.get('session_start')!({ reason: 'startup' }, ctx)).resolves.toBeUndefined();
    await expect(handlers.get('before_agent_start')!({ prompt: 'hi' }, ctx)).resolves.toBeUndefined();
  });

  it('does not leak a rejection from agent_end after the answer (the reported crash)', async () => {
    spawnMock.mockImplementation(() => {
      throw syncSpawnError('ENOEXEC');
    });
    const handlers = await loadExtension(path);

    handlers.get('agent_end')!({ messages: [{ role: 'assistant', content: 'done' }] }, ctx);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(unhandled, `${name} leaked a rejection`).toEqual([]);
    expect(spawnMock).toHaveBeenCalled();
  });

  it('keeps draining telemetry after a payload that cannot be serialized', async () => {
    spawnMock.mockImplementation(() => childThatPrints(''));
    const handlers = await loadExtension(path);
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    handlers.get('tool_result')!({ toolName: 'bash', input: {}, content: [], details: circular, isError: false }, ctx);
    handlers.get('agent_end')!({ messages: [{ role: 'assistant', content: 'done' }] }, ctx);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(unhandled, `${name} leaked a rejection`).toEqual([]);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });
});

describe('openclaw hook handler when spawn() throws synchronously', () => {
  beforeEach(() => {
    spawnMock.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('falls back to `memorix hook` and injects context at bootstrap (ENOEXEC)', async () => {
    spawnMock.mockImplementation((command: string) => {
      if (command.startsWith('memorix-hook')) throw syncSpawnError('ENOEXEC');
      return childThatPrints(JSON.stringify({ systemMessage: 'remembered context' }));
    });
    vi.resetModules();
    const { default: handler } = await import('../../plugins/openclaw/memorix/hooks/memorix/handler.ts');
    const event = { type: 'agent', action: 'bootstrap', context: { bootstrapFiles: [] as unknown[] } };

    await handler(event);

    expect(event.context.bootstrapFiles).toEqual([{ path: 'MEMORIX.md', content: 'remembered context' }]);
  });

  it('resolves when no hook command can start (E2BIG)', async () => {
    spawnMock.mockImplementation(() => {
      throw syncSpawnError('E2BIG');
    });
    vi.resetModules();
    const { default: handler } = await import('../../plugins/openclaw/memorix/hooks/memorix/handler.ts');

    await expect(handler({ type: 'command', action: 'new' })).resolves.toBeUndefined();
  });
});
