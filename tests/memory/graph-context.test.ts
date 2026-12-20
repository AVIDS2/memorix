import { describe, expect, it } from 'vitest';
import { buildGraphContextPacket, buildPagedGraphContextPacket, formatGraphContextPrompt } from '../../src/memory/graph-context.js';
import { normalizeMemoryBrowseQuery } from '../../src/compact/engine.js';
import type { Observation } from '../../src/types.js';

function obs(overrides: Partial<Observation>): Observation {
  return {
    id: 1,
    entityName: 'memcode-runtime',
    type: 'decision',
    title: 'Default memory',
    narrative: 'A useful project memory.',
    facts: ['Useful fact'],
    filesModified: ['src/example.ts'],
    concepts: ['runtime'],
    tokens: 50,
    createdAt: new Date('2026-06-01T00:00:00.000Z').toISOString(),
    projectId: 'AVIDS2/memorix',
    status: 'active',
    source: 'manual',
    sourceDetail: 'explicit',
    valueCategory: 'contextual',
    ...overrides,
  };
}

describe('buildGraphContextPacket', () => {
  it.each(['我们有哪些记忆', '所有记忆', '全部记忆', '记忆概览', 'show memories'])(
    'normalizes broad memory browse query %s',
    (query) => {
      expect(normalizeMemoryBrowseQuery(query)).toBe('');
    },
  );

  it('keeps the lexical limit even when the next observation shares an entity', () => {
    const packet = buildGraphContextPacket([obs({ id: 1 }), obs({ id: 2 })], {
      projectId: 'AVIDS2/memorix', query: 'runtime', limit: 1,
    });
    expect(packet.memories.map(item => item.id)).toEqual([1]);
  });

  it.each([true, false])('matches the full graph across page boundaries including noise fallback (%s)', allNoise => {
    const options = { projectId: 'AVIDS2/memorix', query: 'orchardcache', limit: 2,
      referenceTime: new Date('2026-06-02T00:00:00Z') };
    const rows = Array.from({ length: 789 }, (_, i) => obs({
      id: i + 1, entityName: 'node' + i,
      title: [0, 321].includes(i) ? 'orchardcache' : 'item ' + i,
      relatedEntities: i === 788 ? ['node0'] : undefined,
      relatedCommits: i === 321 || i === 701 ? ['abcdef0123'] : undefined,
      sourceDetail: allNoise || (i > 0 && i < 300) ? 'hook' : 'explicit',
    }));
    const full = buildGraphContextPacket(rows, options);
    const split = buildPagedGraphContextPacket(function* () {
      for (let i = 0; i < rows.length; i += 91) yield rows.slice(i, i + 91);
    }, options);
    expect(split.memories).toEqual(full.memories);
    expect(split.evidence).toEqual(full.evidence);
    expect(split.governance).toEqual(full.governance);
    expect(split.audit.summary.total).toBeLessThanOrEqual(259);
  });

  it('turns flat memories into an entity-centered context packet', () => {
    const packet = buildGraphContextPacket([
      obs({ id: 1, entityName: 'memcode-runtime', title: 'Use native memory status', narrative: 'memcode should expose native Memorix memory runtime status.', type: 'decision', valueCategory: 'core', relatedEntities: ['memory-injection'], relatedCommits: ['abc123456789'] }),
      obs({ id: 2, entityName: 'memory-injection', title: 'Inject only relevant memory', narrative: 'Memory injection should stay intent gated and avoid greetings.', type: 'gotcha', facts: ['Skip greetings'], concepts: ['injection', 'intent'] }),
      obs({ id: 3, entityName: 'ui-noise', title: 'Thinking', narrative: 'Thinking...', type: 'discovery', facts: [], filesModified: [], concepts: [], source: 'agent', sourceDetail: 'hook', valueCategory: 'ephemeral' }),
      obs({ id: 4, entityName: 'memcode-runtime', title: 'Different project copy', narrative: 'Should be ignored by project scoping.', projectId: 'other/project' }),
    ], {
      projectId: 'AVIDS2/memorix',
      query: 'memcode memory status injection',
      limit: 4,
      referenceTime: new Date('2026-06-02T00:00:00.000Z'),
    });

    expect(packet.projectId).toBe('AVIDS2/memorix');
    expect(packet.query).toBe('memcode memory status injection');
    expect(packet.memories.map((memory) => memory.id)).toEqual([1, 2]);
    expect(packet.entities.map((entity) => entity.name)).toEqual(['memcode-runtime', 'memory-injection']);
    expect(packet.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ from: 'memcode-runtime', to: 'memory-injection', type: 'related_entity' }),
      expect.objectContaining({ from: 'memcode-runtime', to: 'commit:abc1234', type: 'cites_commit' }),
    ]));
    expect(packet.edges.filter((edge) => edge.to === 'commit:abc1234')).toHaveLength(1);
    expect(packet.risks.map((risk) => risk.id)).not.toContain(3);
    expect(packet.summary).toContain('2 high-signal memories');
    expect(packet.summary).toContain('2 entity');
  });

  it('falls back to core recent memories when the query has no lexical hit', () => {
    const packet = buildGraphContextPacket([
      obs({ id: 1, entityName: 'release-flow', title: 'Release is user controlled', narrative: 'The user performs publish and release operations manually.', type: 'decision', valueCategory: 'core' }),
    ], { projectId: 'AVIDS2/memorix', query: 'unmatched phrase', limit: 3 });

    expect(packet.memories.map((memory) => memory.id)).toEqual([1]);
    expect(packet.entities[0].name).toBe('release-flow');
  });

  it('does not inject an unqualified automatic candidate into a graph context packet', () => {
    const packet = buildGraphContextPacket([
      obs({
        id: 1,
        entityName: 'auth',
        title: 'Qualified auth decision',
        narrative: 'Use signed sessions for the auth flow.',
        type: 'decision',
        valueCategory: 'core',
      }),
      obs({
        id: 2,
        entityName: 'auth',
        title: 'Automatic auth edit',
        narrative: 'Hook observed a change in src/auth.ts.',
        source: 'agent',
        sourceDetail: 'hook',
        admissionState: 'candidate',
        valueCategory: 'contextual',
      }),
    ], { projectId: 'AVIDS2/memorix', query: 'auth session', limit: 5 });

    expect(packet.memories.map((memory) => memory.id)).toEqual([1]);
  });

  it('keeps prompt risks scoped to selected context instead of global noise', () => {
    const packet = buildGraphContextPacket([
      obs({ id: 1, entityName: 'memcode-memory', title: 'Graph context injection', narrative: 'Use GraphContext Packet for memory injection.', type: 'decision', valueCategory: 'core' }),
      obs({ id: 2, entityName: 'memcode-memory', title: 'Thinking', narrative: 'Thinking...', facts: [], filesModified: [], concepts: [], source: 'agent', sourceDetail: 'hook', valueCategory: 'ephemeral' }),
      obs({ id: 3, entityName: 'unrelated-shell-noise', title: 'Ran: Select-String memory-game noisy command', narrative: 'Shell command output.', facts: [], filesModified: [], concepts: [], source: 'agent', sourceDetail: 'hook', valueCategory: 'ephemeral' }),
    ], { projectId: 'AVIDS2/memorix', query: 'memcode memory injection', limit: 3 });

    expect(packet.risks.map((risk) => risk.id)).toContain(2);
    expect(packet.risks.map((risk) => risk.id)).not.toContain(3);
    expect(packet.summary).toContain('1 risk signal');
  });

  it('keeps related risk evidence while rejecting generic keyword noise', () => {
    const packet = buildGraphContextPacket([
      obs({ id: 1, entityName: 'memcode-memory', title: 'Graph context injection', narrative: 'Use GraphContext Packet for memory injection.', type: 'decision', valueCategory: 'core' }),
      obs({ id: 2, entityName: 'diagnostics-noise', title: 'Thinking', narrative: 'Thinking about diagnostics.', facts: [], filesModified: [], concepts: [], relatedEntities: ['memcode-memory'], source: 'agent', sourceDetail: 'hook', valueCategory: 'ephemeral' }),
      obs({ id: 3, entityName: 'old-memory-game', title: 'Memory game test output', narrative: 'Old unrelated output that only shares the generic word memory.', facts: [], filesModified: [], concepts: [], source: 'agent', sourceDetail: 'hook', valueCategory: 'ephemeral' }),
    ], { projectId: 'AVIDS2/memorix', query: 'memcode memory injection', limit: 3 });

    expect(packet.risks.map((risk) => risk.id)).toContain(2);
    expect(packet.risks.map((risk) => risk.id)).not.toContain(3);
  });

  it('does not let memory-game handoff memories dominate broad memory overviews', () => {
    const packet = buildGraphContextPacket([
      obs({
        id: 1,
        entityName: 'team-handoff',
        title: 'Memory Card Matching Game approved',
        narrative: 'Memory game implementation at e2e-test/memory-game/index.html was approved.',
        type: 'what-changed',
        valueCategory: 'core',
        createdAt: new Date('2026-06-17T23:00:00.000Z').toISOString(),
      }),
      obs({
        id: 2,
        entityName: 'memorix-memory-graph-context',
        title: 'Graph context promoted to core Memorix',
        narrative: 'Implemented memorix_graph_context as a core Memorix memory graph capability for agents.',
        type: 'what-changed',
        valueCategory: 'core',
        concepts: ['memorix_graph_context', 'memory graph', 'memcode native memory'],
        createdAt: new Date('2026-06-17T22:00:00.000Z').toISOString(),
      }),
      obs({
        id: 3,
        entityName: 'memcode-runtime-status',
        title: 'Memcode exposes semantic memory readiness',
        narrative: 'memcode reports Memorix embedding readiness and search mode in the footer/status surface.',
        type: 'decision',
        valueCategory: 'core',
        concepts: ['memcode', 'memorix', 'embedding'],
        createdAt: new Date('2026-06-17T21:00:00.000Z').toISOString(),
      }),
    ], { projectId: 'AVIDS2/memorix', query: '搜索一下记忆', limit: 2 });

    expect(packet.memories.map((memory) => memory.id)).toEqual([2, 3]);
    expect(packet.entities.map((entity) => entity.name)).not.toContain('team-handoff');
  });

  it('admits only bounded one-hop graph evidence with provenance and a receipt reason', () => {
    const packet = buildGraphContextPacket([
      obs({ id: 1, entityName: 'release-flow', title: 'Release verification', narrative: 'Run focused checks before publishing.', type: 'decision', valueCategory: 'core', relatedEntities: ['npm-token'] }),
      obs({ id: 2, entityName: 'npm-token', title: 'Token only reaches publish', narrative: 'The npm credential is used only after the gates pass.', type: 'why-it-exists', source: 'manual', sourceDetail: 'explicit', valueCategory: 'core' }),
      obs({ id: 3, entityName: 'unrelated', title: 'Unrelated result', narrative: 'This must not be graph-expanded.', type: 'discovery' }),
    ], {
      projectId: 'AVIDS2/memorix', query: 'release verification', limit: 1, graphEvidenceLimit: 2, graphEvidenceTokenBudget: 48,
      referenceTime: new Date('2026-06-02T00:00:00.000Z'),
    });

    expect(packet.memories.map(memory => memory.id)).toEqual([1, 2]);
    expect(packet.evidence).toEqual([expect.objectContaining({
      id: 2, sourceObservationIds: [1], edgeTypes: ['related_entity'], disposition: 'include',
    })]);
    expect(packet.governance.decisions).toEqual(expect.arrayContaining([
      expect.objectContaining({ candidate: expect.objectContaining({ kind: 'graph-evidence', id: 'observation:2' }) }),
    ]));
    expect(formatGraphContextPrompt(packet)).toContain('Graph evidence');
    expect(formatGraphContextPrompt(packet)).toContain('via related_entity from #1');
  });

  it('defers stale graph evidence and leaves the lexical baseline intact when its graph budget is exhausted', () => {
    const packet = buildGraphContextPacket([
      obs({ id: 1, entityName: 'release-flow', title: 'Release verification', narrative: 'Run focused checks before publishing.', type: 'decision', valueCategory: 'core', relatedEntities: ['old-token'] }),
      obs({ id: 2, entityName: 'old-token', title: 'Old credential route', narrative: 'Historical setup.', type: 'why-it-exists', status: 'resolved' }),
    ], {
      projectId: 'AVIDS2/memorix', query: 'release verification', limit: 1, graphEvidenceTokenBudget: 0,
      referenceTime: new Date('2026-06-02T00:00:00.000Z'),
    });

    expect(packet.memories.map(memory => memory.id)).toEqual([1]);
    expect(packet.evidence).toEqual([]);
    expect(packet.governance.decisions).toEqual([expect.objectContaining({
      disposition: 'defer', reasons: expect.arrayContaining(['stale-evidence']),
    })]);
  });
});
