import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../..');
const srcRoot = path.join(repoRoot, 'src');

/**
 * Since Memorix v2.0, the legacy 200k-line bundled Pi fork (`packages/*`) has
 * been completely removed. Zero modules under `src/` may reference legacy
 * `@memorix/{ai,agent-core,tui,memcode}` workspaces.
 */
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

describe('Core Memory Kernel zero-coupling architecture guard', () => {
  it('ensures zero src/ modules reference legacy @memorix/{ai,agent-core,tui,memcode} packages', () => {
    const violations: string[] = [];
    for (const file of walkTsFiles(srcRoot)) {
      const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
      const content = readFileSync(file, 'utf8');
      if (FORBIDDEN_IMPORT_RE.test(content)) {
        violations.push(rel);
      }
    }
    expect(violations).toEqual([]);
  });

  it('keeps the legacy packages/* directory and npm workspaces removed from the root repository', () => {
    expect(existsSync(path.join(repoRoot, 'packages'))).toBe(false);
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      workspaces?: unknown;
    };
    expect(pkg.workspaces).toBeUndefined();
  });
});
