import { StandardJsonAdapter } from './standard-json.js';
import { getClineConfigPath } from '../../config/client-paths.js';

export class ClineMCPAdapter extends StandardJsonAdapter {
  readonly source = 'cline' as const;
  protected readonly httpType = "streamableHttp";
  getConfigPath(projectRoot?: string): string {
    if (projectRoot) throw new Error('Cline CLI uses user settings. Pass --global.');
    return getClineConfigPath();
  }
}
