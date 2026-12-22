import { describe, it, expect, vi } from 'vitest';
import { runExtract } from '../../../src/memory/formation/extract.js';
import type { FormationInput } from '../../../src/memory/formation/types.js';

function makeInput(overrides: Partial<FormationInput> = {}): FormationInput {
  return {
    entityName: 'test-module',
    type: 'discovery',
    title: 'Test observation',
    narrative: 'This is a test narrative.',
    facts: [],
    projectId: 'test-project',
    source: 'explicit',
    ...overrides,
  };
}

describe('Formation Stage 1: Extract', () => {
  describe('Fact extraction', () => {
    it('filters the model input and rejects invented numeric facts before falling back to rules', async () => {
      const callLLM = vi.fn(async (_prompt: string, _input: string) => ({ content: JSON.stringify({ facts: ['Port: 9999', 'Maybe port 8000?'] }) }));
      vi.doMock('../../../src/llm/provider.js', () => ({ callLLM }));
      try {
        const result = await runExtract(makeInput({
          narrative: 'Maybe Port: 7000? Confirmed Port: 8000.',
        }), [], true);
        expect(callLLM).toHaveBeenCalledOnce();
        expect(callLLM.mock.calls[0]?.[1]).not.toContain('7000');
        expect(result.extractedFacts).toContain('Port: 8000');
        expect(result.extractedFacts.join(' ')).not.toMatch(/9999|7000|Maybe/);
      } finally {
        vi.doUnmock('../../../src/llm/provider.js');
      }
    });

    it('keeps only confirmed settings and preserves the caller narrative and facts', async () => {
      const narrative = 'Should we try Port: 6000?\nTried Port: 7000 but the tests failed.\n' +
        '不要使用 Port: 9000。建议试一下 Port: 9100。\nConfirmed Port: 8000. Tests passed.';
      const result = await runExtract(makeInput({ narrative, facts: ['Caller supplied context'] }), []);
      expect(result.narrative).toBe(narrative);
      expect(result.facts).toContain('Caller supplied context');
      expect(result.extractedFacts.join(' ')).toContain('8000');
      expect(result.extractedFacts.join(' ')).not.toMatch(/6000|7000|9000|9100/);
    });

    it('does not turn the previous version of an upgrade into a current fact', async () => {
      const result = await runExtract(makeInput({ narrative: 'Upgraded from v1.2.3 to version 2.0.0.' }), []);
      expect(result.extractedFacts).toEqual(['Version: 2.0.0']);
    });

    it('does not promote rejected versions or numeric comparisons into migration facts', async () => {
      const result = await runExtract(makeInput({
        narrative: 'Rolled back v3.1.0 after a failure. We now use v2.6.1. Latency > 20 ms.',
      }), []);
      expect(result.extractedFacts).toContain('Version: 2.6.1');
      expect(result.extractedFacts.join(' ')).not.toMatch(/3\.1\.0|Latency ->/);
    });


    it('should extract key-value pairs from narrative', async () => {
      const result = await runExtract(
        makeInput({ narrative: 'The server runs on Port: 3000 with Timeout: 60s' }),
        [],
      );
      expect(result.extractedFacts.length).toBeGreaterThan(0);
      expect(result.extractedFacts.some(f => f.includes('3000'))).toBe(true);
    });

    it('should extract version numbers', async () => {
      const result = await runExtract(
        makeInput({ narrative: 'Upgraded from v1.2.3 to version 2.0.0' }),
        [],
      );
      expect(result.extractedFacts.some(f => f.includes('1.2.3') || f.includes('2.0.0'))).toBe(true);
    });

    it('should extract error messages', async () => {
      const result = await runExtract(
        makeInput({ narrative: 'Got Error: ECONNREFUSED when connecting to database' }),
        [],
      );
      expect(result.extractedFacts.some(f => f.includes('ECONNREFUSED'))).toBe(true);
    });

    it('should extract package versions (npm format)', async () => {
      const result = await runExtract(
        makeInput({ narrative: 'Installed react@18.2.0 and typescript@5.3.2' }),
        [],
      );
      expect(result.extractedFacts.some(f => f.includes('react@18.2.0'))).toBe(true);
    });

    it('should not duplicate caller-provided facts', async () => {
      const result = await runExtract(
        makeInput({
          narrative: 'Port: 3000 is the default',
          facts: ['Port: 3000'],
        }),
        [],
      );
      // extractedFacts should not include what caller already provided
      expect(result.extractedFacts.every(f => f !== 'Port: 3000')).toBe(true);
      // But allFacts should contain it
      expect(result.facts.some(f => f === 'Port: 3000')).toBe(true);
    });

    it('should cap at 10 extracted facts', async () => {
      const narrative = Array.from({ length: 20 }, (_, i) =>
        `Config_${i}: value_${i}`
      ).join('\n');
      const result = await runExtract(makeInput({ narrative }), []);
      expect(result.extractedFacts.length).toBeLessThanOrEqual(10);
    });
  });

  describe('Title normalization', () => {
    it('should improve generic "Updated file.ts" titles', async () => {
      const result = await runExtract(
        makeInput({
          title: 'Updated config.ts',
          narrative: 'Changed the database connection string to use PostgreSQL instead of MySQL for better performance.',
        }),
        [],
      );
      expect(result.titleImproved).toBe(true);
      expect(result.title).not.toBe('Updated config.ts');
      expect(result.title.length).toBeGreaterThan(10);
    });

    it('should keep good titles unchanged', async () => {
      const result = await runExtract(
        makeInput({ title: 'JWT refresh token causes silent auth failure after 24h' }),
        [],
      );
      expect(result.titleImproved).toBe(false);
      expect(result.title).toBe('JWT refresh token causes silent auth failure after 24h');
    });

    it('should improve "Session activity" titles', async () => {
      const result = await runExtract(
        makeInput({
          title: 'Session activity',
          narrative: 'Refactored the authentication middleware to support OAuth2 in addition to JWT.',
        }),
        [],
      );
      expect(result.titleImproved).toBe(true);
    });
  });

  describe('Entity resolution', () => {
    it('should resolve to existing entity (case-insensitive)', async () => {
      const result = await runExtract(
        makeInput({ entityName: 'Auth-Module' }),
        ['auth-module', 'database', 'server'],
      );
      expect(result.entityName).toBe('auth-module');
      expect(result.entityResolved).toBe(true);
    });

    it('should resolve substring matches to the longer name', async () => {
      const result = await runExtract(
        makeInput({ entityName: 'auth' }),
        ['auth-module', 'database'],
      );
      expect(result.entityName).toBe('auth-module');
      expect(result.entityResolved).toBe(true);
    });

    it('should keep entity if no match found', async () => {
      const result = await runExtract(
        makeInput({ entityName: 'new-service' }),
        ['auth-module', 'database'],
      );
      expect(result.entityName).toBe('new-service');
      expect(result.entityResolved).toBe(false);
    });

    it('should handle empty entity list', async () => {
      const result = await runExtract(makeInput({ entityName: 'test' }), []);
      expect(result.entityResolved).toBe(false);
    });
  });

  describe('Type verification', () => {
    it('should correct type when content strongly suggests different type', async () => {
      const result = await runExtract(
        makeInput({
          type: 'discovery',
          narrative: 'Fixed the bug where the crash was caused by a broken error handler. The issue was resolved by patching the middleware.',
        }),
        [],
      );
      // Content has strong problem-solution signals
      expect(result.typeCorrected).toBe(true);
      expect(result.type).toBe('problem-solution');
    });

    it('should keep type when content matches declared type', async () => {
      const result = await runExtract(
        makeInput({
          type: 'decision',
          narrative: 'Decided to use PostgreSQL. We evaluated MongoDB but chose SQL for ACID compliance.',
        }),
        [],
      );
      expect(result.typeCorrected).toBe(false);
      expect(result.type).toBe('decision');
    });

    it('should not correct when signals are weak', async () => {
      const result = await runExtract(
        makeInput({
          type: 'discovery',
          narrative: 'Found that the API returns JSON by default.',
        }),
        [],
      );
      expect(result.typeCorrected).toBe(false);
    });
  });
});
