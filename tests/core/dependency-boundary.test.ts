import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

async function violations(directory: string, blocked: (target: string, importer: string) => boolean) {
  const invalid: string[] = [];
  const files = await readdir(directory, { recursive: true });
  for (const name of files.filter(file => /\.tsx?$/.test(file))) {
    const file = path.join(directory, name);
    const source = await readFile(file, 'utf8');
    for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
      const target = fileName.startsWith('.')
        ? path.relative(process.cwd(), path.resolve(path.dirname(file), fileName)).split(path.sep).join('/')
        : fileName;
      if (blocked(target, file.split(path.sep).join('/'))) invalid.push(file + ' -> ' + fileName);
    }
  }
  return invalid;
}

describe('memory kernel dependency boundary', () => {
  it('keeps persistence, search, hosts and runtime jobs outside the kernel', async () => {
    expect(await violations('src/core', target =>
      /^src\/(server|store|search|runtime|memory|cli|dashboard|codegraph|hooks)\//.test(target)
    )).toEqual([]);
  });

  it('keeps optional clients, experiment code and agent implementation outside memory services', async () => {
    expect(await violations('src', (target, importer) => {
      if (importer === 'src/cli/memcode-bootstrap.ts' && target === '@memorix/memcode') return false;
      return /^(?:clients|packages|@memorix\/(?:edge|robot-replay|memcode))(?:\/|$)/.test(target)
        || /(?:^|\/)memorix-lab(?:\/|$)/.test(target);
    })).toEqual([]);
  });
});
