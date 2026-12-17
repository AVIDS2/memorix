import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { hookBanner } from '../../tsup.shared.js';

const repoRoot = path.resolve(__dirname, '../..');

describe('non-blocking plugin hooks & single-process memorix-hook', () => {
  it('uses async spawn + memorix-hook without duplicate tool_execution_end in Pi and OMP extensions', () => {
    for (const relPath of [
      'plugins/pi/memorix/extensions/memorix.js',
      'plugins/omp/memorix/extensions/memorix.js',
    ]) {
      const content = readFileSync(path.join(repoRoot, relPath), 'utf-8');
      expect(content, relPath).not.toContain('spawnSync');
      expect(content, relPath).toContain("from 'node:child_process'");
      expect(content, relPath).toContain('memorix-hook');
      expect(content, relPath).toContain('__MEMORIX_HEAP');
      expect(content, relPath).toContain("pi.on('tool_result'");
      expect(content, relPath).not.toContain("pi.on('tool_execution_end'");
    }
  });

  it('uses async spawn instead of spawnSync in OpenClaw async hook handler', () => {
    const content = readFileSync(
      path.join(repoRoot, 'plugins/openclaw/memorix/hooks/memorix/handler.ts'),
      'utf-8',
    );
    expect(content).not.toContain('spawnSync');
    expect(content).toContain('memorix-hook');
    expect(content).toContain('__MEMORIX_HEAP');
  });

  it('keeps heap-respawn prelude out of hookBanner so memorix-hook never double-forks', () => {
    expect(hookBanner.startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect(hookBanner).not.toContain('__MEMORIX_HEAP');
    expect(hookBanner).not.toContain('--max-old-space-size');
    const cliConfig = readFileSync(path.join(repoRoot, 'tsup.cli.config.ts'), 'utf-8');
    expect(cliConfig).toContain('banner: { js: hookBanner }');
  });
});
