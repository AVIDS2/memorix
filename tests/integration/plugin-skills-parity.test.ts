import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../..');
const SKILL_PLUGIN_TARGETS = ['claude', 'codebuddy', 'codex', 'copilot', 'cursor'] as const;
const IDENTICAL_SKILLS = [
  'memorix-git-memory',
  'memorix-mini-skills',
  'memorix-orchestrate',
  'memorix-reasoning',
  'memorix-sessions',
  'memorix-troubleshooting',
] as const;

describe('plugin skills parity guard', () => {
  it('keeps the 6 shared skills byte-identical across all 5 plugin packages', () => {
    for (const skill of IDENTICAL_SKILLS) {
      const canonical = readFileSync(
        path.join(repoRoot, 'plugins', 'codex', 'memorix', 'skills', skill, 'SKILL.md'),
        'utf-8',
      );
      for (const agent of SKILL_PLUGIN_TARGETS) {
        const actual = readFileSync(
          path.join(repoRoot, 'plugins', agent, 'memorix', 'skills', skill, 'SKILL.md'),
          'utf-8',
        );
        expect(actual, `${agent}/${skill} drifted from codex canonical copy`).toBe(canonical);
      }
    }
  });

  it('keeps memorix-memory tool router synchronized and prevents Claude-only wording leaking into other plugins', () => {
    for (const agent of SKILL_PLUGIN_TARGETS) {
      const content = readFileSync(
        path.join(repoRoot, 'plugins', agent, 'memorix', 'skills', 'memorix-memory', 'SKILL.md'),
        'utf-8',
      );
      expect(content, `${agent}/memorix-memory missing memorix_graph_context`).toContain('memorix_graph_context');
      expect(content, `${agent}/memorix-memory missing memorix_project_context`).toContain('memorix_project_context');
      if (agent !== 'claude') {
        expect(content, `${agent}/memorix-memory leaked Claude-specific print-mode wording`).not.toContain('Claude Code print-mode');
      }
    }
  });
});
