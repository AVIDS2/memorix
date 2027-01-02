import { describe, expect, it } from 'vitest';
import { isHookCapture } from '../../src/memory/hook-captures.js';
import type { Observation } from '../../src/types.js';

const capture: Observation = {
  id: 1, entityName: 'auth', type: 'discovery', title: 'Prompt', narrative: 'Prompt', facts: [], filesModified: [],
  concepts: [], tokens: 5, createdAt: '2026-01-01T00:00:00.000Z', projectId: 'test/project',
  visibility: 'personal', sourceDetail: 'hook', createdByAgentId: `hook:${'0a'.repeat(12)}`, admissionState: 'candidate',
};

describe('isHookCapture', () => {
  it.each<Partial<Observation>>([{}, { admissionState: 'ephemeral' }, { sharedWithAgentIds: [], topicKey: '' }])(
    'accepts %o', (change) => expect(isHookCapture({ ...capture, ...change })).toBe(true));

  it.each<Partial<Observation>>([
    { visibility: 'project' }, { visibility: 'team' }, { visibility: undefined },
    { sourceDetail: 'explicit' }, { sourceDetail: undefined },
    { createdByAgentId: undefined }, { createdByAgentId: 'agent-1' },
    { createdByAgentId: `hook:${'a'.repeat(23)}` }, { createdByAgentId: `hook:${'a'.repeat(25)}` },
    { createdByAgentId: `hook:${'A'.repeat(24)}` }, { createdByAgentId: `hook:${'a'.repeat(24)}\n` },
    { createdByAgentId: `x-hook:${'a'.repeat(24)}` },
    { admissionState: 'qualified' }, { admissionState: undefined },
    { topicKey: 'auth/session' }, { sharedWithAgentIds: ['agent-2'] },
  ])('rejects %o', (change) => expect(isHookCapture({ ...capture, ...change })).toBe(false));
});
