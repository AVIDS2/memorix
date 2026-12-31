import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { confirmOperation, reserveOperation } from '../../src/cli/remote-write-journal.js';

const dirs: string[] = [];
function directory() {
  const dir = mkdtempSync(join(tmpdir(), 'memorix-journal-test-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const a = 'a'.repeat(64);
const b = 'b'.repeat(64);
const c = 'c'.repeat(64);

describe('remote write journal', () => {
  it('reuses pending operations and creates a new one after confirmation', () => {
    const dir = directory();
    const id = reserveOperation(a, b, dir);
    expect(reserveOperation(a, b, dir)).toBe(id);
    confirmOperation(a, b, id, dir);
    expect(reserveOperation(a, b, dir)).not.toBe(id);
  });
  it('isolates scopes and digests and ignores stale confirmations', () => {
    const dir = directory();
    const id = reserveOperation(a, b, dir);
    expect(reserveOperation(c, b, dir)).not.toBe(id);
    expect(reserveOperation(a, c, dir)).not.toBe(id);
    confirmOperation(a, b, 'stale', dir);
    expect(reserveOperation(a, b, dir)).toBe(id);
  });
  it('rejects invalid inputs and symbolic link database files', () => {
    const dir = directory();
    expect(() => reserveOperation('secret', b, dir)).toThrow('Remote write journal unavailable');
    const target = join(dir, 'target');
    writeFileSync(target, '');
    try { symlinkSync(target, join(dir, 'journal.sqlite')); }
    catch (error) {
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return;
      throw error;
    }
    expect(() => reserveOperation(a, b, dir)).toThrow('Remote write journal unavailable');
  });
});
