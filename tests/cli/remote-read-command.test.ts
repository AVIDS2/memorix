import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('remote read CLI entry', () => {
  const originalArgv = process.argv;
  const originalCwd = process.cwd();
  const originalExitCode = process.exitCode;
  let root: string;
  let calls: Array<{ name: string; args: unknown }>;
  let output: ReturnType<typeof vi.spyOn>;
  let errors: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'memorix-remote-entry-'));
    execFileSync('git', ['init', '-q', root], { windowsHide: true });
    execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'git@example.org:Team/books.git'], { windowsHide: true });
    vi.stubEnv('MEMORIX_REMOTE_URL', 'http://127.0.0.1:1234');
    vi.stubEnv('MEMORIX_REMOTE_DEVICE_TOKEN', 'a'.repeat(43));
    vi.stubEnv('MEMORIX_DATA_DIR', path.join(root, 'unused-data'));
    vi.stubEnv('MEMORIX_CLI_PROJECT_ROOT', '');
    vi.stubEnv('MEMORIX_CLI_ACTOR_ID', '');
    calls = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/health')) return Response.json({ mode: 'remote-read-only' });
      const request = JSON.parse(String(init?.body));
      calls.push({ name: request.params.name, args: request.params.arguments });
      const binding = {
        origin: 'https://example.org/Team/books', projectId: 'legacy/books', mode: 'read-only',
        capabilities: { search: 'literal', detail: true, global: false, write: false },
      };
      const data = request.params.name === 'memorix_session_start' ? []
        : [{ id: 2, title: 'Fixture', narrative: 'Fixture v2', revision: 2 }];
      return Response.json({ jsonrpc: '2.0', id: request.id, result: { structuredContent: { binding, data } } });
    }));
    output = vi.spyOn(console, 'log').mockImplementation(() => {});
    errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.argv = originalArgv;
    process.chdir(originalCwd);
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetModules();
    rmSync(root, { recursive: true, force: true });
  });

  async function run(...args: string[]) {
    process.argv = ['node', 'memorix', ...args, '--cwd', root, '--json'];
    await import('../../src/cli/remote-read-entry.js');
  }

  it('reads a detail with the selected project and emits JSON without local storage', async () => {
    await run('memory', 'detail', '--id', '2');
    expect(process.exitCode).toBe(originalExitCode);
    expect(JSON.parse(String(output.mock.calls[0][0]))).toMatchObject({
      project: { id: 'legacy/books' }, documents: [{ id: 2, revision: 2, narrative: 'Fixture v2' }],
    });
    expect(calls).toEqual([
      { name: 'memorix_session_start', args: {} }, { name: 'memorix_detail', args: { ids: [2] } },
    ]);
    expect(existsSync(path.join(root, 'unused-data'))).toBe(false);
    expect(errors).not.toHaveBeenCalled();
  });

  it('supports the search shortcut and rejects actor overrides before contacting the service', async () => {
    await run('search', 'Fixture', '--quality', 'fast', '--as', 'another-actor');
    expect(process.exitCode).toBe(1);
    // A combined build can reject the override during shared invocation normalization.
    expect([
      'Remote reads use device grants. Actor overrides are unsupported.',
      'Remote commands use device grants, not actor overrides.',
    ]).toContain(JSON.parse(String(errors.mock.calls[0][0])).error);
    expect(calls).toEqual([]);
  });

  it('joins positional words for the remote search shortcut', async () => {
    await run('search', 'Fixture', 'additional words', '--quality', 'fast');
    expect(calls).toEqual([
      { name: 'memorix_session_start', args: {} },
      { name: 'memorix_search', args: { query: 'Fixture additional words', limit: 10, scope: 'project' } },
    ]);
    expect(JSON.parse(String(output.mock.calls[0][0])).retrieval.quality).toBe('fast');
  });

  it('joins positional words for a memory search', async () => {
    await run('memory', 'search', 'Fixture', 'additional words', '--quality', 'fast');
    expect(calls[1]).toEqual({
      name: 'memorix_search', args: { query: 'Fixture additional words', limit: 10, scope: 'project' },
    });
  });

  it('rejects non-project detail options before contacting the service', async () => {
    await run('memory', 'detail', '--id', '2', '--scope', 'global');
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(errors.mock.calls[0][0])).error).toContain('Unsupported remote option');
    expect(calls).toEqual([]);
  });

  it('validates shortcut filters and retrieval options', async () => {
    await run('search', 'Fixture', '--scope', 'global');
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(errors.mock.calls[0][0])).error).toContain('Unsupported remote option');
    expect(calls).toEqual([]);
  });

  it('validates the retrieval mode on the search shortcut', async () => {
    await run('search', 'Fixture', '--retrieval', 'invalid');
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(errors.mock.calls[0][0])).error).toContain('--retrieval must be');
    expect(calls).toEqual([]);
  });

  it('accepts positional detail IDs', async () => {
    await run('memory', 'detail', '2');
    expect(calls[1]).toEqual({ name: 'memorix_detail', args: { ids: [2] } });
    expect(JSON.parse(String(output.mock.calls[0][0])).documents[0].id).toBe(2);
  });

  it('fails closed for a partial profile without touching local storage', async () => {
    vi.stubEnv('MEMORIX_REMOTE_URL', '');
    await run('memory', 'detail', '--id', '2');
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(errors.mock.calls[0][0])).error).toContain('MEMORIX_REMOTE_URL');
    expect(calls).toEqual([]);
    expect(existsSync(path.join(root, 'unused-data'))).toBe(false);
  });
});
