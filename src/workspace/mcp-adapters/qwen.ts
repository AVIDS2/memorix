import { homedir } from 'node:os';
import { join } from 'node:path';
import { StandardJsonAdapter } from './standard-json.js';

export class QwenMCPAdapter extends StandardJsonAdapter {
  readonly source = 'qwen' as const;
  protected readonly urlField = "httpUrl";
  getConfigPath(projectRoot?: string): string {
    return join(projectRoot ?? homedir(), '.qwen', 'settings.json');
  }
}
