import { describe, expect, it } from 'vitest';
import { isAntigravityAllowOnlyEvent } from '../../src/hooks/fast-path.js';

describe('Antigravity fast hook path', () => {
  it('recognizes PreToolUse as an allow-only event', () => {
    expect(isAntigravityAllowOnlyEvent('antigravity', 'PreToolUse')).toBe(true);
  });

  it('keeps memory lifecycle events on the full handler', () => {
    expect(isAntigravityAllowOnlyEvent('antigravity', 'PostToolUse')).toBe(false);
    expect(isAntigravityAllowOnlyEvent('antigravity', 'PreInvocation')).toBe(false);
    expect(isAntigravityAllowOnlyEvent('claude', 'PreToolUse')).toBe(false);
  });
});
