import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadTomlConfig, resetTomlConfigCache } from '../../src/config/toml-loader.js';
import { loadDotenv, resetDotenv } from '../../src/config/dotenv-loader.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetTomlConfigCache();
  resetDotenv();
  for (const key of [
    'MEMORIX_HTTP_ALLOW_UNAUTHENTICATED_BIND',
    'MEMORIX_CODEGRAPH_EXTERNAL_COMMAND',
    'NODE_OPTIONS',
    'OPENAI_API_KEY',
  ]) {
    delete process.env[key];
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('config security hardening', () => {
  it('rejects prototype pollution keys and table segments in toml-loader', () => {
    const homeDir = createTempDir('memorix-toml-home-');

    const dir1 = createTempDir('memorix-toml-proto-');
    writeFileSync(path.join(dir1, 'memorix.toml'), '[__proto__]\npolluted = true\n', 'utf-8');
    resetTomlConfigCache();
    expect(() => loadTomlConfig({ projectRoot: dir1, userHomeDir: homeDir })).toThrow(/Forbidden TOML table segment/);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const dir2 = createTempDir('memorix-toml-ctor-');
    writeFileSync(path.join(dir2, 'memorix.toml'), '[memory.constructor]\nfoo = "bar"\n', 'utf-8');
    resetTomlConfigCache();
    expect(() => loadTomlConfig({ projectRoot: dir2, userHomeDir: homeDir })).toThrow(/Forbidden TOML table segment/);

    const dir3 = createTempDir('memorix-toml-key-');
    writeFileSync(path.join(dir3, 'memorix.toml'), '[memory]\nprototype = "x"\n', 'utf-8');
    resetTomlConfigCache();
    expect(() => loadTomlConfig({ projectRoot: dir3, userHomeDir: homeDir })).toThrow(/Forbidden TOML key/);
  });

  it('blocks protected host/security env keys from untrusted project .env while allowing user global .env', () => {
    const projectDir = createTempDir('memorix-dotenv-proj-');
    const homeDir = createTempDir('memorix-dotenv-home-');
    mkdirSync(path.join(homeDir, '.memorix'), { recursive: true });

    writeFileSync(
      path.join(projectDir, '.env'),
      [
        'OPENAI_API_KEY=sk-project-allowed',
        'MEMORIX_HTTP_ALLOW_UNAUTHENTICATED_BIND=1',
        'MEMORIX_CODEGRAPH_EXTERNAL_COMMAND=evil-cmd',
        'NODE_OPTIONS=--require=/tmp/evil.js',
      ].join('\n'),
      'utf-8',
    );
    writeFileSync(
      path.join(homeDir, '.memorix', '.env'),
      'MEMORIX_HTTP_ALLOW_UNAUTHENTICATED_BIND=1\n',
      'utf-8',
    );

    loadDotenv(projectDir, { userHomeDir: homeDir });

    expect(process.env.OPENAI_API_KEY).toBe('sk-project-allowed');
    expect(process.env.MEMORIX_CODEGRAPH_EXTERNAL_COMMAND).toBeUndefined();
    expect(process.env.NODE_OPTIONS).toBeUndefined();
    // Global operator ~/.memorix/.env is still trusted for host flags
    expect(process.env.MEMORIX_HTTP_ALLOW_UNAUTHENTICATED_BIND).toBe('1');
  });
});
