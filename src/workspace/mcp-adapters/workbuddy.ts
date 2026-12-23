import { StandardJsonAdapter } from './standard-json.js';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * WorkBuddy MCP config adapter.
 *
 * WorkBuddy stores its MCP server list in a JSON file following the standard
 * MCP client convention:
 *
 *   { "mcpServers": { [name]: { command, args, env?, url?, headers? } } }
 *
 * Per the official WorkBuddy MCP guide, two scopes are supported:
 *   - user-level:    ~/.workbuddy/mcp.json
 *   - project-level: <project>/.workbuddy/mcp.json
 *
 * getConfigPath returns the project-level path when a projectRoot is supplied,
 * otherwise the user-level path — matching the existing adapter convention.
 */
export class WorkbuddyMCPAdapter extends StandardJsonAdapter {
  readonly source = 'workbuddy' as const;

  getConfigPath(projectRoot?: string): string {
    if (projectRoot) {
      return join(projectRoot, '.workbuddy', 'mcp.json');
    }
    return join(homedir(), '.workbuddy', 'mcp.json');
  }
}
