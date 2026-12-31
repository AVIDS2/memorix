import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { checkLegacyPending } from '../../src/cli/remote-write-journal.js';

it('creates no state and refuses to replace a pending legacy ID', () => {
  const home = mkdtempSync(join(tmpdir(), 'memorix-upgrade-'));
  try {
    const dir = join(home, '.memorix', 'remote-write-journal');
    checkLegacyPending('s', 'a', home);
    expect(existsSync(join(home, '.memorix'))).toBe(false);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'journal.sqlite');
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE pending(scope TEXT, digest TEXT, operation_id TEXT); INSERT INTO pending VALUES('s','a','old')");
    db.close();
    const before = readFileSync(file);
    expect(() => checkLegacyPending('s', 'a', home)).toThrow(/previous CLI/);
    checkLegacyPending('s', 'b', home);
    checkLegacyPending('t', 'a', home);
    expect(readFileSync(file)).toEqual(before);
    rmSync(file);
    expect(() => checkLegacyPending('s', 'a', home)).toThrow(/Cannot verify/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
