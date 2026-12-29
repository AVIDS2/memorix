import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';

export function getClineConfigPath(home = homedir()) {
  const file = process.env.CLINE_MCP_SETTINGS_PATH?.trim();
  if (file && !isAbsolute(file)) throw new Error('CLINE_MCP_SETTINGS_PATH must be absolute.');
  return file || join(home, '.cline', 'data', 'settings', 'cline_mcp_settings.json');
}

export function getCopilotConfigPath(home = homedir()) {
  const dir = process.env.COPILOT_HOME?.trim();
  if (dir && !isAbsolute(dir)) throw new Error('COPILOT_HOME must be absolute.');
  return join(dir || join(home, '.copilot'), 'mcp-config.json');
}

export function getDevinConfigPath(home = homedir()) {
  const override = process.env.DEVIN_CONFIG_HOME?.trim();
  if (override && !isAbsolute(override)) throw new Error('DEVIN_CONFIG_HOME must be absolute.');
  const root = process.platform === 'win32'
    ? process.env.APPDATA || join(home, 'AppData', 'Roaming')
    : join(home, '.config');
  return join(override || join(root, 'devin'), 'mcp_config.json');
}
