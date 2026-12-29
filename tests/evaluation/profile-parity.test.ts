import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { buildMemorixServer, installPiPackage } from '../../src/cli/commands/setup.js';
import { installAgentGuidance } from '../../src/hooks/installers/index.js';
import { TOOL_PROFILES, isToolInProfile, countToolsInProfile, describeProfile } from '../../src/server/tool-profile.js';
import { OFFICIAL_MEMORIX_SKILLS } from '../../src/hooks/official-skills.js';

/**
 * Profile-parity exam: the tools an agent is taught must exist in the profile
 * the installed MCP server actually exposes. A taught-but-missing tool is a
 * broken promise that degrades the memory-native experience. Deterministic,
 * offline.
 */

const CLAUDE_MD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../CLAUDE.md');

const MICRO_TOOLS = [
  'memorix_store',
  'memorix_search',
  'memorix_detail',
  'memorix_project_context',
  'memorix_context_pack',
  'memorix_codegraph_status',
  'memorix_resolve',
  'memorix_session_start',
];

describe('profile parity exam', () => {
  let sandbox = '';

  afterEach(() => {
    if (sandbox) rmSync(sandbox, { recursive: true, force: true });
    sandbox = '';
  });

  it('installed stdio server exposes lite, so taught tools are reachable', () => {
    const stdio = buildMemorixServer('stdio');
    expect(stdio.args).toEqual(['serve', '--mode', 'lite']);
    expect(stdio.command).toBe('memorix');
  });

  it('micro stays the documented 8-tool default surface', () => {
    expect(countToolsInProfile('micro')).toBe(8);
    for (const name of MICRO_TOOLS) {
      expect(isToolInProfile(name, 'micro'), name).toBe(true);
    }
    expect(isToolInProfile('memorix_media', 'micro')).toBe(false);
    expect(isToolInProfile('memorix_media', 'lite')).toBe(true);
  });

  it('keeps profile descriptions tied to the actual profile map', () => {
    expect(describeProfile('micro')).toContain('8 tools');
    expect(describeProfile('lite')).toContain('21 tools');
    expect(describeProfile('team')).toContain('29 tools');
    expect(describeProfile('full')).toContain('48 tools');
  });

  it('keeps packaged memory skills aware of the reachable lite surface', () => {
    for (const agent of ['claude', 'codebuddy', 'codex', 'copilot', 'cursor']) {
      const content = readFileSync(
        path.resolve(path.dirname(fileURLToPath(import.meta.url)), `../../plugins/${agent}/memorix/skills/memorix-memory/SKILL.md`),
        'utf8',
      );
      expect(content, `${agent} memory skill`).toContain('memorix_evidence');
      expect(content, `${agent} memory skill`).toContain('memorix_feedback');
      expect(content, `${agent} memory skill`).toContain('memorix_media');
      expect(content.replace(/\r\n/g, '\n'), `${agent} setup must preserve the bundled instructions`)
        .toBe(OFFICIAL_MEMORIX_SKILLS.find(skill => skill.name === 'memorix-memory')?.content);
    }
  });

  it('keeps all seven install-time and bundled skills equal, narrowly scoped and safe', () => {
    expect(OFFICIAL_MEMORIX_SKILLS).toHaveLength(7);
    for (const skill of OFFICIAL_MEMORIX_SKILLS) {
      expect(skill.content).toContain('Respect memory opt-outs');
      expect(skill.content).toContain('Never store secrets');
      expect(skill.content.match(/^description: (.+)$/m)?.[1].length).toBeLessThan(100);
      for (const host of ['claude', 'codebuddy', 'codex', 'copilot', 'cursor']) {
        const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), `../../plugins/${host}/memorix/skills/${skill.name}/SKILL.md`);
        expect(readFileSync(file, 'utf8').replace(/\r\n/g, '\n')).toBe(skill.content);
      }
    }
  });

  it('Pi installs shared memory guidance for the reachable lite surface', async () => {
    sandbox = mkdtempSync(path.join(tmpdir(), 'memorix-profile-parity-'));
    const { packagePath } = await installPiPackage({ packageDir: path.join(sandbox, 'memorix') });
    const content = readFileSync(path.join(packagePath, 'skills', 'memorix-memory', 'SKILL.md'), 'utf-8');
    expect(content).toBe(OFFICIAL_MEMORIX_SKILLS.find(skill => skill.name === 'memorix-memory')?.content);
    for (const tool of ['memorix_evidence', 'memorix_feedback', 'memorix_media']) {
      expect(content).toContain(tool);
      expect(isToolInProfile(tool, 'lite'), `${tool} must be reachable`).toBe(true);
    }
  });

  it('every MCP tool taught in generated guidance is visible under lite', async () => {
    sandbox = mkdtempSync(path.join(tmpdir(), 'memorix-profile-parity-'));
    const rulesPath = await installAgentGuidance('codex', sandbox, false);
    const content = readFileSync(rulesPath, 'utf-8');
    const taught = [...content.matchAll(/memorix_([a-z_]+)/g)].map((match) => `memorix_${match[1]}`);
    const toolNames = taught.filter((name) => name in TOOL_PROFILES);
    expect(toolNames.length, 'guidance should teach MCP tools').toBeGreaterThan(0);
    for (const name of toolNames) {
      expect(isToolInProfile(name, 'lite'), `${name} must be in the lite profile`).toBe(true);
    }
  });

  it('full-only tools in the repo CLAUDE.md are marked with the MEMORIX_MODE=full hint', () => {
    const content = readFileSync(CLAUDE_MD, 'utf-8');
    for (const name of ['memorix_promote', 'memorix_rules_sync', 'memorix_workspace_sync']) {
      expect(isToolInProfile(name, 'lite'), name).toBe(false);
      const row = content.split('\n').find((line) => line.includes(name));
      expect(row, `${name} should be documented`).toBeTruthy();
      expect(row, `${name} must carry the full-mode hint`).toContain('MEMORIX_MODE=full');
    }
  });
});
