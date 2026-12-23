import { StandardJsonAdapter } from './standard-json.js';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Cursor / Grok Build Agents Window. The terminal has a separate TOML adapter. */
export class CursorMCPAdapter extends StandardJsonAdapter {
  readonly source = 'cursor' as const;
  protected readonly stdioType = 'stdio';

  getConfigPath(projectRoot?: string): string {
    if (projectRoot) {
      return join(projectRoot, '.cursor', 'mcp.json');
    }
    return join(homedir(), '.cursor', 'mcp.json');
  }
}
