import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const exec = promisify(execFile);
const cli = path.resolve('dist/cli/index.js');

it.skipIf(!process.env.CI && !existsSync(cli))('accepts --include-details on both search entry points', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'memorix-cli-details-'));
  const cwd = path.join(root, 'project');
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    MEMORIX_DATA_DIR: path.join(root, 'data'), MEMORIX_SQLITE_DRIVER: 'node',
    MEMORIX_EMBEDDING: 'off', MEMORIX_AUTO_UPDATE: 'off', __MEMORIX_HEAP: '1',
  };
  const run = async (...args: string[]) => JSON.parse((await exec(process.execPath, [cli, ...args, '--json'], { cwd, env })).stdout);
  try {
    await mkdir(cwd);
    await exec('git', ['init', '-q'], { cwd, env });
    const { observation } = await run('memory', 'store', '--title', 'Harbor guide', '--text', 'Moor at pier seven.');
    const query = ['--query', 'Harbor', '--quality', 'fast'];
    const compact = await run('memory', 'search', ...query);
    expect(compact).not.toHaveProperty('documents');
    const detail = await run('memory', 'detail', '--id', String(observation.id));
    expect(detail.documents[0].narrative).toBe('Moor at pier seven.');
    for (const command of [['memory', 'search'], ['search']]) {
      const result = await run(...command, ...query, '--include-details');
      expect(result.entries.map((entry: { id: number }) => entry.id)).toEqual([observation.id]);
      expect(result.documents).toEqual(detail.documents);
      expect(result.retrieval.resultCount).toBe(1);
    }
    await expect(exec(process.execPath, [cli, 'search', 'Harbor', '--include-details'], { cwd, env }))
      .rejects.toMatchObject({ stderr: expect.stringContaining('--json') });
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}, 60_000);
