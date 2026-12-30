import { z } from 'zod/v4';
import { withFreshIndex } from '../../memory/freshness.js';
import { filterReadableObservations } from '../../memory/visibility.js';
import { scopeKnowledgeGraphToProject } from '../../memory/graph-scope.js';
import { resolveAliases } from '../../project/aliases.js';
import { isToolInProfile } from '../tool-profile.js';
import type { ServerContext, ToolRegistrar } from '../server-context.js';
import { coerceStringArray, coerceObjectArray } from './coercion.js';

export async function registerKgCompatTools(registrar: ToolRegistrar, ctx: ServerContext): Promise<void> {
  const {
    requireResolvedProject,
    getObservationReader,
    toolProfile,
  } = ctx;

  let enableKG = isToolInProfile('create_entities', toolProfile);
  if (!enableKG) try {
    const { homedir } = await import('node:os');
    const { join } = await import('node:path');
    const { readFile } = await import('node:fs/promises');
    const raw = await readFile(join(homedir(), '.memorix', 'settings.json'), 'utf-8');
    const s = JSON.parse(raw);
    if (s.knowledgeGraph === true) enableKG = true;
  } catch { /* no settings or parse error — default off */ }
  if (!enableKG) return;
  async function scopeGraphToProject(graph: { entities: any[]; relations: any[] }) {
    const { getAllObservations } = await import('../../memory/observations.js');
    const allObs = await withFreshIndex(() => getAllObservations());
    const scoped = scopeKnowledgeGraphToProject(
      graph,
      filterReadableObservations(
        allObs.filter(observation => observation.projectId === ctx.project.id),
        getObservationReader(),
      ),
    );
    return { entities: scoped.entities, relations: scoped.relations };
  }

  /** create_entities — MCP Official compatible */
  registrar.registerTool(
    'create_entities',
    {
      title: 'Create Entities',
      description: 'Create multiple new entities in the knowledge graph',
      inputSchema: {
        entities: z.array(z.object({
          name: z.string().describe('The name of the entity'),
          entityType: z.string().describe('The type of the entity'),
          observations: z.array(z.string()).describe('Initial observations'),
        })),
      },
    },
    async ({ entities }) => {
      const unresolved = requireResolvedProject('create entities in the knowledge graph');
      if (unresolved) return unresolved;
      const safeEntities = coerceObjectArray<{ name: string; entityType: string; observations: string[] }>(entities);
      const result = await ctx.graphManager.createEntities(safeEntities);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  /** create_relations — MCP Official compatible, enhanced with typed relation suggestions */
  registrar.registerTool(
    'create_relations',
    {
      title: 'Create Relations',
      description:
        'Create multiple new relations between entities in the knowledge graph. Relations should be in active voice. ' +
        'Recommended relation types (from mcp-memory-service): causes, fixes, supports, opposes, contradicts, ' +
        'depends_on, implements, extends, replaces, documents',
      inputSchema: {
        relations: z.array(z.object({
          from: z.string().describe('Source entity name'),
          to: z.string().describe('Target entity name'),
          relationType: z.string().describe('Type of relation (e.g., causes, fixes, supports, depends_on, implements)'),
        })),
      },
    },
    async ({ relations }) => {
      const unresolved = requireResolvedProject('create relations in the knowledge graph');
      if (unresolved) return unresolved;
      const safeRelations = coerceObjectArray<{ from: string; to: string; relationType: string }>(relations);
      const result = await ctx.graphManager.createRelations(safeRelations);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  /** add_observations — MCP Official compatible */
  registrar.registerTool(
    'add_observations',
    {
      title: 'Add Observations',
      description: 'Add new observations to existing entities in the knowledge graph',
      inputSchema: {
        observations: z.array(z.object({
          entityName: z.string().describe('Entity name to add observations to'),
          contents: z.array(z.string()).describe('Observation contents to add'),
        })),
      },
    },
    async ({ observations }) => {
      const unresolved = requireResolvedProject('add observations to the knowledge graph');
      if (unresolved) return unresolved;
      const safeObs = coerceObjectArray<{ entityName: string; contents: string[] }>(observations);
      const result = await ctx.graphManager.addObservations(safeObs);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  /** delete_entities — MCP Official compatible */
  registrar.registerTool(
    'delete_entities',
    {
      title: 'Delete Entities',
      description: 'Delete multiple entities and their associated relations from the knowledge graph',
      inputSchema: {
        entityNames: z.array(z.string()).describe('Entity names to delete'),
      },
    },
    async ({ entityNames }) => {
      const unresolved = requireResolvedProject('delete entities from the knowledge graph');
      if (unresolved) return unresolved;
      const safeNames = coerceStringArray(entityNames);
      await ctx.graphManager.deleteEntities(safeNames);
      return {
        content: [{ type: 'text' as const, text: 'Entities deleted successfully' }],
      };
    },
  );

  /** delete_observations — MCP Official compatible */
  registrar.registerTool(
    'delete_observations',
    {
      title: 'Delete Observations',
      description: 'Delete specific observations from entities in the knowledge graph',
      inputSchema: {
        deletions: z.array(z.object({
          entityName: z.string().describe('Entity containing the observations'),
          observations: z.array(z.string()).describe('Observations to delete'),
        })),
      },
    },
    async ({ deletions }) => {
      const unresolved = requireResolvedProject('delete observations from the knowledge graph');
      if (unresolved) return unresolved;
      const safeDeletions = coerceObjectArray<{ entityName: string; observations: string[] }>(deletions);
      await ctx.graphManager.deleteObservations(safeDeletions);
      return {
        content: [{ type: 'text' as const, text: 'Observations deleted successfully' }],
      };
    },
  );

  /** delete_relations — MCP Official compatible */
  registrar.registerTool(
    'delete_relations',
    {
      title: 'Delete Relations',
      description: 'Delete multiple relations from the knowledge graph',
      inputSchema: {
        relations: z.array(z.object({
          from: z.string(),
          to: z.string(),
          relationType: z.string(),
        })),
      },
    },
    async ({ relations }) => {
      const unresolved = requireResolvedProject('delete relations from the knowledge graph');
      if (unresolved) return unresolved;
      const safeRelations = coerceObjectArray<{ from: string; to: string; relationType: string }>(relations);
      await ctx.graphManager.deleteRelations(safeRelations);
      return {
        content: [{ type: 'text' as const, text: 'Relations deleted successfully' }],
      };
    },
  );

  /** read_graph — MCP Official compatible */
  registrar.registerTool(
    'read_graph',
    {
      title: 'Read Graph',
      description: 'Read the entire knowledge graph',
      inputSchema: {},
    },
    async () => {
      const unresolved = requireResolvedProject('read the knowledge graph');
      if (unresolved) return unresolved;
      const graph = await ctx.graphManager.readGraph();
      const scoped = await scopeGraphToProject(graph);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(scoped, null, 2) }],
      };
    },
  );

  /** search_nodes — MCP Official compatible (basic string search) */
  registrar.registerTool(
    'search_nodes',
    {
      title: 'Search Nodes',
      description: 'Search for nodes in the knowledge graph based on a query',
      inputSchema: {
        query: z.string().describe('Search query to match against entity names, types, and observations'),
      },
    },
    async ({ query }) => {
      const unresolved = requireResolvedProject('search nodes in the knowledge graph');
      if (unresolved) return unresolved;
      const graph = await ctx.graphManager.searchNodes(query);
      const scoped = await scopeGraphToProject(graph);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(scoped, null, 2) }],
      };
    },
  );

  /** open_nodes — MCP Official compatible */
  registrar.registerTool(
    'open_nodes',
    {
      title: 'Open Nodes',
      description: 'Open specific nodes in the knowledge graph by their names',
      inputSchema: {
        names: z.array(z.string()).describe('Entity names to retrieve'),
      },
    },
    async ({ names }) => {
      const unresolved = requireResolvedProject('open nodes in the knowledge graph');
      if (unresolved) return unresolved;
      const safeNames = coerceStringArray(names);
      const graph = await ctx.graphManager.openNodes(safeNames);
      const scoped = await scopeGraphToProject(graph);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(scoped, null, 2) }],
      };
    },
  );
}
