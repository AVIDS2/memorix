import { describe, expect, it } from 'vitest';
import {
  getAgentIntegrationEntries,
  getSetupAgentTargets,
  MEMORIX_INTEGRATIONS,
  validateIntegrationRegistry,
} from '../../src/integrations/registry.js';

describe('integration capability registry', () => {
  it('covers every supported agent exactly once', () => {
    const entries = getAgentIntegrationEntries();
    expect(entries).toHaveLength(21);
    expect(new Set(entries.map(entry => entry.agent)).size).toBe(21);
    expect(entries.map(entry => entry.agent)).toContain('qwen');
    expect(getSetupAgentTargets()).toEqual(expect.arrayContaining(['workbuddy', 'qwen', 'cline', 'devin']));
  });

  it('gives every agent a complete capability manifest', () => {
    for (const entry of getAgentIntegrationEntries()) {
      const manifest = entry.capabilities;
      expect(manifest).toMatchObject({
        schemaVersion: '1',
        agent: entry.agent,
        name: entry.name,
        artifacts: expect.any(Object),
        hooks: expect.any(Object),
        lifecycle: {
          install: true,
          uninstall: true,
        },
        hostCompatibility: expect.any(Object),
        requirements: expect.any(Object),
        source: {
          registry: 'src/integrations/registry.ts',
        },
      });
      expect(manifest.source.generatedBy.length).toBeGreaterThan(0);
      expect(manifest.source.documentation.length).toBeGreaterThan(0);
      if (manifest.hooks.supported) expect(manifest.hooks.events.length).toBeGreaterThan(0);
    }
    expect(getAgentIntegrationEntries().find(entry => entry.agent === 'qwen')?.capabilities.lifecycle).toMatchObject({
      install: true,
      repair: true,
      doctor: true,
      uninstall: true,
    });
  });

  it('limits automatic prompt delivery to implemented hook contracts', () => {
    const hosts = getAgentIntegrationEntries().filter(entry => entry.capabilities.hooks.promptRecall);
    expect(hosts.map(entry => entry.agent).sort()).toEqual(['claude', 'codebuddy', 'codex', 'gemini-cli', 'qwen']);
    for (const entry of hosts) {
      expect(entry.capabilities.hooks.supported).toBe(true);
      expect(entry.capabilities.hooks.events).toContain('user_prompt');
    }
  });

  it('passes registry validation and keeps setup rows derived from it', () => {
    expect(validateIntegrationRegistry()).toEqual([]);
    const setupRows = MEMORIX_INTEGRATIONS.filter(entry => entry.setup !== false && entry.agent !== 'memcode' && entry.agent !== 'any-mcp');
    expect(setupRows.map(entry => entry.agent)).toEqual(getSetupAgentTargets());
  });
});
