/**
 * Unified registration entry point for all Memorix MCP tools.
 *
 * Keeps tool definitions decoupled from MCP SDK v1 vs v2 transports so both
 * legacy and modern servers register the exact same canonical tool set.
 */

import type { ServerContext, ToolRegistrar } from '../server-context.js';
import { registerCoreMemoryTools } from './core-memory.js';
import { registerContextTools } from './context.js';
import { registerKnowledgeTools } from './knowledge.js';
import { registerReasoningTools } from './reasoning.js';
import { registerMaintenanceTools } from './maintenance.js';
import { registerSessionTools } from './session.js';
import { registerTeamTools } from './team.js';
import { registerMediaTools } from './media.js';
import { registerAdminSyncTools } from './admin-sync.js';
import { registerKgCompatTools } from './kg-compat.js';

export async function registerAllMemorixTools(
  registrar: ToolRegistrar,
  ctx: ServerContext,
): Promise<void> {
  registerCoreMemoryTools(registrar, ctx);
  registerContextTools(registrar, ctx);
  registerKnowledgeTools(registrar, ctx);
  registerReasoningTools(registrar, ctx);
  registerMaintenanceTools(registrar, ctx);
  await registerKgCompatTools(registrar, ctx);
  registerAdminSyncTools(registrar, ctx);
  registerSessionTools(registrar, ctx);
  registerTeamTools(registrar, ctx);
  registerMediaTools(registrar, ctx);
}
