import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import {
  MAX_HOOK_IPC_BYTES,
  consumePreReadHookStdin,
  isHookIpcEnabled,
  resolveHookIpcEndpoint,
} from '../../src/hooks/ipc-protocol.js';
import { tryRunHookViaIpc } from '../../src/hooks/ipc-client.js';
import { startHookIpcServer, type HookIpcServerHandle } from '../../src/hooks/ipc-server.js';
import { executeHookRequest } from '../../src/hooks/handler.js';

describe('Local Resident Hook IPC Channel', () => {
  const handles: HookIpcServerHandle[] = [];
  const tempDirs: string[] = [];

  async function makeTestEndpoint(): Promise<string> {
    if (process.platform === 'win32') {
      return `\\\\.\\pipe\\memorix-hook-test-${process.pid}-${randomUUID().slice(0, 8)}`;
    }
    const dir = await mkdtemp(path.join(tmpdir(), 'mx-ipc-'));
    tempDirs.push(dir);
    return path.join(dir, 'hook.sock');
  }

  afterEach(async () => {
    consumePreReadHookStdin();
    while (handles.length > 0) {
      const handle = handles.pop()!;
      await handle.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('resolves cross-platform endpoints deterministically and honors env controls', () => {
    expect(isHookIpcEnabled({})).toBe(true);
    expect(isHookIpcEnabled({ MEMORIX_HOOK_IPC: '0' })).toBe(false);
    expect(isHookIpcEnabled({ MEMORIX_HOOK_IPC: 'false' })).toBe(false);
    expect(isHookIpcEnabled({ MEMORIX_HOOK_IPC: '1' })).toBe(true);

    const winPipe = resolveHookIpcEndpoint({ MEMORIX_DATA_DIR: 'C:\\Users\\Dev\\.memorix\\data' }, 'win32');
    expect(winPipe).toMatch(/^\\\\\.\\pipe\\memorix-hook-[a-f0-9]{16}$/);

    const posixShort = resolveHookIpcEndpoint({ MEMORIX_DATA_DIR: '/tmp/mx' }, 'linux');
    expect(posixShort).toBe(path.join(path.resolve('/tmp/mx'), 'memorix-hook.sock'));

    const longDir = '/tmp/' + 'a'.repeat(110);
    const posixFallback = resolveHookIpcEndpoint({ MEMORIX_DATA_DIR: longDir }, 'linux');
    expect(Buffer.byteLength(posixFallback, 'utf8')).toBeLessThanOrEqual(104);
    expect(posixFallback).toMatch(/memorix-hook-[a-f0-9]{16}\.sock$/);

    const explicit = resolveHookIpcEndpoint({ MEMORIX_HOOK_IPC_ENDPOINT: '/custom/path.sock' }, 'linux');
    expect(explicit).toBe('/custom/path.sock');
  });

  it('bounds the fallback socket path even when the temp directory is long in UTF-8', () => {
    const temp = vi.spyOn(os, 'tmpdir').mockReturnValue('/tmp/' + '界'.repeat(36));
    try {
      const data = '/tmp/' + 'a'.repeat(110);
      const endpoint = (dir: string) => resolveHookIpcEndpoint({ MEMORIX_DATA_DIR: dir }, 'darwin');
      const first = endpoint(data);
      expect(Buffer.byteLength(first, 'utf8')).toBeLessThanOrEqual(96);
      expect(first).toMatch(/memorix-hook-[a-f0-9]{16}\.sock$/);
      expect(endpoint(data)).toBe(first);
      expect(endpoint(data + 'b')).not.toBe(first);
    } finally {
      temp.mockRestore();
    }
  });

  it('dispatches hook requests round-trip over Named Pipe / UDS with low latency', async () => {
    const endpoint = await makeTestEndpoint();
    const server = await startHookIpcServer({
      endpoint,
      handleRequest: async (req) => executeHookRequest({
        agentOverride: req.agent,
        eventOverride: req.event,
        rawInput: req.rawInput,
        cwd: req.cwd,
        env: req.env,
        runtimeMode: 'daemon',
      }),
    });
    handles.push(server);
    expect(server.started).toBe(true);

    const stdin = new PassThrough();
    stdin.end(JSON.stringify({
      hook_event_name: 'PostToolUse',
      session_id: 'ipc-session-1',
      tool_name: 'Bash',
      tool_input: { command: 'ls -la' },
      tool_response: 'README.md',
    }));

    const result = await tryRunHookViaIpc({
      endpoint,
      agent: 'claude',
      event: 'PostToolUse',
      cwd: process.cwd(),
      stdin,
    });

    expect(result.handled).toBe(true);
    if (result.handled) {
      expect(JSON.parse(result.stdout)).toMatchObject({ continue: true });
      expect(result.latencyMs).toBeLessThan(2000);
    }
    expect(server.stats().handled).toBe(1);
  });

  it('does NOT consume stdin when no daemon is listening (zero-loss fallback)', async () => {
    const missingEndpoint = await makeTestEndpoint();
    const stdin = new PassThrough();
    const expectedPayload = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Read' });
    stdin.end(expectedPayload);

    const result = await tryRunHookViaIpc({
      endpoint: missingEndpoint,
      agent: 'claude',
      stdin,
      connectTimeoutMs: 100,
    });

    expect(result).toEqual({ handled: false, reason: 'unavailable' });
    // Stream must remain completely intact for the in-process fallback to read.
    const remaining = stdin.read()?.toString('utf8');
    expect(remaining).toBe(expectedPayload);
    expect(consumePreReadHookStdin()).toBeUndefined();
  });

  it('stashes pre-read stdin for zero-loss fallback when remote handler fails mid-flight', async () => {
    const endpoint = await makeTestEndpoint();
    const server = await startHookIpcServer({
      endpoint,
      handleRequest: async () => {
        throw new Error('simulated daemon failure');
      },
    });
    handles.push(server);

    const stdin = new PassThrough();
    const expectedPayload = JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash' });
    stdin.end(expectedPayload);

    const result = await tryRunHookViaIpc({
      endpoint,
      agent: 'claude',
      stdin,
    });

    expect(result).toEqual({ handled: false, reason: 'remote_error' });
    expect(consumePreReadHookStdin()).toBe(expectedPayload);
    expect(server.stats().errors).toBe(1);
  });

  it('rejects oversized payloads above 2 MiB and bypasses cleanly when MEMORIX_HOOK_IPC=0', async () => {
    const endpoint = await makeTestEndpoint();
    const server = await startHookIpcServer({
      endpoint,
      handleRequest: async () => JSON.stringify({ continue: true }),
    });
    handles.push(server);

    const disabled = await tryRunHookViaIpc({
      endpoint,
      env: { MEMORIX_HOOK_IPC: '0' },
      rawInput: '{}',
    });
    expect(disabled).toEqual({ handled: false, reason: 'disabled' });

    const oversized = await tryRunHookViaIpc({
      endpoint,
      rawInput: 'x'.repeat(MAX_HOOK_IPC_BYTES + 128),
    });
    expect(oversized).toEqual({ handled: false, reason: 'payload_too_large' });

    // Server stays healthy after rejecting or bypassing.
    const healthy = await tryRunHookViaIpc({
      endpoint,
      rawInput: JSON.stringify({ hook_event_name: 'Stop' }),
    });
    expect(healthy.handled).toBe(true);
  });

  it('reclaims stale POSIX socket files safely before binding', async () => {
    if (process.platform === 'win32') return;
    const endpoint = await makeTestEndpoint();
    // Simulate a leftover socket file from a crashed daemon.
    await writeFile(endpoint, '', 'utf8');

    const server = await startHookIpcServer({
      endpoint,
      handleRequest: async () => JSON.stringify({ continue: true }),
    });
    handles.push(server);
    expect(server.started).toBe(true);

    const result = await tryRunHookViaIpc({
      endpoint,
      rawInput: '{}',
    });
    expect(result.handled).toBe(true);
  });
});
