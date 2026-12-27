/**
 * Tests for .env Loader
 *
 * Validates that dotenv loading works correctly:
 * - Project .env loads secrets into process.env
 * - User .env loads as fallback
 * - System env vars always win (not overridden)
 * - Reset clears state
 * - Diagnostics track loaded files
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  loadDotenv,
  resetDotenv,
  getLoadedEnvFiles,
  getLoadedEnvKeys,
  getLoadedEnvValue,
} from '../../src/config/dotenv-loader.js';

const TEST_DIR = join(tmpdir(), 'memorix-dotenv-test-' + Date.now());
const TEST_DIR_B = join(tmpdir(), 'memorix-dotenv-test-b-' + Date.now());
const TEST_HOME = join(tmpdir(), 'memorix-dotenv-home-' + Date.now());

beforeEach(() => {
  resetDotenv();
  mkdirSync(TEST_DIR, { recursive: true });
  mkdirSync(TEST_DIR_B, { recursive: true });
  mkdirSync(join(TEST_HOME, '.memorix'), { recursive: true });
  // Clean up any test env vars
  delete process.env.MEMORIX_TEST_DOTENV_VAR;
  delete process.env.MEMORIX_TEST_OVERRIDE_VAR;
  delete process.env.MEMORIX_TEST_SWITCH_VAR;
});

afterEach(() => {
  resetDotenv();
  delete process.env.MEMORIX_TEST_DOTENV_VAR;
  delete process.env.MEMORIX_TEST_OVERRIDE_VAR;
  delete process.env.MEMORIX_TEST_SWITCH_VAR;
  try { rmSync(TEST_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
  try { rmSync(TEST_DIR_B, { recursive: true, force: true }); } catch { /* ignore */ }
  try { rmSync(TEST_HOME, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('loadDotenv', () => {
  it('keeps relay and outbound window choices under operator control', () => {
    writeFileSync(join(TEST_DIR, '.env'), [
      'MEMORIX_SYNC_PROVIDER=cloudflare', 'MEMORIX_SYNC_CLOUDFLARE_URL=https://project.invalid',
      'MEMORIX_SYNC_PROJECTS=other/private', 'MEMORIX_RERANK_CANDIDATE_LIMIT=10',
    ].join('\n'));
    writeFileSync(join(TEST_HOME, '.memorix', '.env'), 'MEMORIX_SYNC_PROJECTS=org/allowed\n');
    loadDotenv(TEST_DIR, { userHomeDir: TEST_HOME });
    expect(getLoadedEnvValue('MEMORIX_SYNC_PROJECTS')).toBe('org/allowed');
    for (const key of ['MEMORIX_SYNC_PROVIDER', 'MEMORIX_SYNC_CLOUDFLARE_URL', 'MEMORIX_RERANK_CANDIDATE_LIMIT']) {
      expect(getLoadedEnvKeys().has(key)).toBe(false);
    }
  });

  it('should load .env from project root', () => {
    writeFileSync(join(TEST_DIR, '.env'), 'MEMORIX_TEST_DOTENV_VAR=from_project_env\n');

    loadDotenv(TEST_DIR, { userHomeDir: TEST_HOME });

    expect(process.env.MEMORIX_TEST_DOTENV_VAR).toBe('from_project_env');
  });

  it('should NOT override existing system env vars', () => {
    process.env.MEMORIX_TEST_OVERRIDE_VAR = 'from_system';
    writeFileSync(join(TEST_DIR, '.env'), 'MEMORIX_TEST_OVERRIDE_VAR=from_dotenv\n');

    loadDotenv(TEST_DIR, { userHomeDir: TEST_HOME });

    // System env should win
    expect(process.env.MEMORIX_TEST_OVERRIDE_VAR).toBe('from_system');
  });

  it('should not report a system env var as a loaded .env key', () => {
    process.env.MEMORIX_TEST_OVERRIDE_VAR = 'from_system';
    writeFileSync(join(TEST_DIR, '.env'), 'MEMORIX_TEST_OVERRIDE_VAR=from_dotenv\n');

    loadDotenv(TEST_DIR, { userHomeDir: TEST_HOME });

    expect(getLoadedEnvKeys().has('MEMORIX_TEST_OVERRIDE_VAR')).toBe(false);
  });

  it('should track loaded files in diagnostics', () => {
    writeFileSync(join(TEST_DIR, '.env'), 'MEMORIX_TEST_DOTENV_VAR=test\n');

    loadDotenv(TEST_DIR, { userHomeDir: TEST_HOME });

    const files = getLoadedEnvFiles();
    expect(files.length).toBeGreaterThan(0);
    expect(files.some(f => f.includes('.env'))).toBe(true);
  });

  it('should return empty diagnostics when no .env exists', () => {
    loadDotenv(TEST_DIR + '-nonexistent', { userHomeDir: TEST_HOME });

    const files = getLoadedEnvFiles();
    expect(files.length).toBe(0);
  });

  it('should cache and not re-load for same project root', () => {
    writeFileSync(join(TEST_DIR, '.env'), 'MEMORIX_TEST_DOTENV_VAR=first_load\n');

    loadDotenv(TEST_DIR, { userHomeDir: TEST_HOME });
    expect(process.env.MEMORIX_TEST_DOTENV_VAR).toBe('first_load');

    // Modify .env but should not re-read due to cache
    writeFileSync(join(TEST_DIR, '.env'), 'MEMORIX_TEST_DOTENV_VAR=second_load\n');
    loadDotenv(TEST_DIR, { userHomeDir: TEST_HOME });
    // Value stays from first load (dotenv already set it in process.env)
    expect(process.env.MEMORIX_TEST_DOTENV_VAR).toBe('first_load');
  });

  it('should reload after resetDotenv', () => {
    writeFileSync(join(TEST_DIR, '.env'), 'MEMORIX_TEST_DOTENV_VAR=first\n');
    loadDotenv(TEST_DIR, { userHomeDir: TEST_HOME });
    expect(process.env.MEMORIX_TEST_DOTENV_VAR).toBe('first');

    resetDotenv();
    writeFileSync(join(TEST_DIR, '.env'), 'MEMORIX_TEST_DOTENV_VAR=second\n');
    loadDotenv(TEST_DIR);
    expect(process.env.MEMORIX_TEST_DOTENV_VAR).toBe('second');
  });

  it('should not leak project A env vars into project B after reset', () => {
    writeFileSync(join(TEST_DIR, '.env'), 'MEMORIX_TEST_SWITCH_VAR=from_project_a\n');
    writeFileSync(join(TEST_DIR_B, '.env'), 'MEMORIX_TEST_SWITCH_VAR=from_project_b\n');

    loadDotenv(TEST_DIR);
    expect(process.env.MEMORIX_TEST_SWITCH_VAR).toBe('from_project_a');

    resetDotenv();
    loadDotenv(TEST_DIR_B, { userHomeDir: TEST_HOME });
    expect(process.env.MEMORIX_TEST_SWITCH_VAR).toBe('from_project_b');
  });

  it('should remove injected env vars when switching to a project without .env', () => {
    writeFileSync(join(TEST_DIR, '.env'), 'MEMORIX_TEST_SWITCH_VAR=from_project_a\n');

    loadDotenv(TEST_DIR, { userHomeDir: TEST_HOME });
    expect(process.env.MEMORIX_TEST_SWITCH_VAR).toBe('from_project_a');

    resetDotenv();
    loadDotenv(TEST_DIR_B, { userHomeDir: TEST_HOME });
    expect(process.env.MEMORIX_TEST_SWITCH_VAR).toBeUndefined();
  });

  it('should reload the user .env when only the configured home changes', () => {
    const homeA = join(TEST_DIR, 'home-a');
    const homeB = join(TEST_DIR, 'home-b');
    mkdirSync(join(homeA, '.memorix'), { recursive: true });
    mkdirSync(join(homeB, '.memorix'), { recursive: true });
    writeFileSync(join(homeA, '.memorix', '.env'), 'MEMORIX_TEST_SWITCH_VAR=from_home_a\n');
    writeFileSync(join(homeB, '.memorix', '.env'), 'MEMORIX_TEST_SWITCH_VAR=from_home_b\n');

    loadDotenv(undefined, { userHomeDir: homeA });
    expect(process.env.MEMORIX_TEST_SWITCH_VAR).toBe('from_home_a');
    loadDotenv(undefined, { userHomeDir: homeB });
    expect(process.env.MEMORIX_TEST_SWITCH_VAR).toBe('from_home_b');
  });

  it('should clear tracked loaded values on resetDotenv', () => {
    writeFileSync(join(TEST_DIR, '.env'), 'MEMORIX_TEST_DOTENV_VAR=from_dotenv\n');

    loadDotenv(TEST_DIR, { userHomeDir: TEST_HOME });
    expect(getLoadedEnvValue('MEMORIX_TEST_DOTENV_VAR')).toBe('from_dotenv');

    resetDotenv();
    expect(getLoadedEnvValue('MEMORIX_TEST_DOTENV_VAR')).toBeUndefined();

    // Even if the process later sets the same value externally, it must not be attributed to .env.
    process.env.MEMORIX_TEST_DOTENV_VAR = 'from_dotenv';
    expect(getLoadedEnvValue('MEMORIX_TEST_DOTENV_VAR')).toBeUndefined();
  });

  it('should return undefined from getLoadedEnvValue when process.env diverges', () => {
    writeFileSync(join(TEST_DIR, '.env'), 'MEMORIX_TEST_DOTENV_VAR=from_dotenv\n');

    loadDotenv(TEST_DIR, { userHomeDir: TEST_HOME });
    expect(getLoadedEnvValue('MEMORIX_TEST_DOTENV_VAR')).toBe('from_dotenv');

    process.env.MEMORIX_TEST_DOTENV_VAR = 'overridden_by_process';
    expect(getLoadedEnvValue('MEMORIX_TEST_DOTENV_VAR')).toBeUndefined();

    delete process.env.MEMORIX_TEST_DOTENV_VAR;
    expect(getLoadedEnvValue('MEMORIX_TEST_DOTENV_VAR')).toBeUndefined();
  });
});

describe('getLoadedEnvFiles', () => {
  it('should return readonly array', () => {
    const files = getLoadedEnvFiles();
    expect(Array.isArray(files)).toBe(true);
  });
});
