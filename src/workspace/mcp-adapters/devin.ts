import { homedir } from 'node:os';
import { join } from 'node:path';
import { StandardJsonAdapter } from './standard-json.js';

export class DevinMCPAdapter extends StandardJsonAdapter {
  readonly source = 'devin' as const;
  protected readonly urlField = "serverUrl";
  getConfigPath(projectRoot?: string): string {
    return projectRoot ? join(projectRoot, '.devin', 'mcp_config.json')
      : join(homedir(), '.config', 'devin', 'mcp_config.json');
  }
}
