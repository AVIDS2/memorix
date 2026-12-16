import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../..');
const srcRoot = path.join(repoRoot, 'src');

/**
 * Only the isolated memcode bootstrap bridge (and its ambient type declaration)
 * may reference the bundled workspace package while v2.0 extraction is staged.
 * All core Memory Kernel modules must stay 100% decoupled from `packages/*`.
 */
const ALLOWED_FILES = new Set([
  'src/cli/memcode-bootstrap.ts',
  'src/types/memcode.d.ts',
]);

const FORBIDDEN_IMPORT_RE = /(?:from\s+|import\s*\(\s*|declare\s+module\s+)['"]@memorix\/(?:ai|agent-core|tui|memcode)['"]/;

function walkTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTsFiles(full));
    } else if (entry.isFile() && /\.tsx?$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

describe('Core Memory Kernel decoupling from packages/*', () => {
  it('ensures no src/ module couples directly to @memorix/{ai,agent-core,tui,memcode} outside memcode-bootstrap', () => {
    const violations: string[] = [];
    for (const file of walkTsFiles(srcRoot)) {
      const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
      if (ALLOWED_FILES.has(rel)) continue;
      const content = readFileSync(file, 'utf8');
      if (FORBIDDEN_IMPORT_RE.test(content)) {
        violations.push(rel);
      }
    }
    expect(violations).toEqual([]);
  });
});
