import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// vitest.config.ts owns the run directory and removes it once workers release
// their SQLite handles. Never use a drive root or a shared checkout as a fixture.
export function createTestDir(): string {
  return mkdtempSync(join(tmpdir(), 'mx-fixture-'));
}
