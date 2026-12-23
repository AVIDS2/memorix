import type { MCPConfigAdapter, MCPServerEntry } from '../../types.js';

/** The transport field names differ even when clients agree on mcpServers. */
export abstract class StandardJsonAdapter implements MCPConfigAdapter {
  abstract readonly source: MCPConfigAdapter['source'];
  abstract getConfigPath(projectRoot?: string): string;
  protected readonly urlField: string = 'url';
  protected readonly httpType?: string;
  protected readonly stdioType?: string;
  parse(content: string): MCPServerEntry[] {
    try {
      const config = JSON.parse(content);
      const servers = config.mcpServers ?? {};
      return Object.entries(servers).map(([name, entry]: [string, any]) => ({
        name,
        command: entry.command ?? '',
        args: entry.args ?? [],
        ...(entry.env && Object.keys(entry.env).length > 0 ? { env: entry.env } : {}),
        ...((entry[this.urlField] ?? entry.url) ? { url: entry[this.urlField] ?? entry.url } : {}),
        ...(entry.headers && Object.keys(entry.headers).length > 0 ? { headers: entry.headers } : {}),
        ...(entry.disabled === true ? { disabled: true } : {}),
      }));
    } catch {
      return [];
    }
  }

  generate(servers: MCPServerEntry[]): string {
    const mcpServers: Record<string, any> = Object.create(null);
    for (const s of servers) {
      const entry: Record<string, any> = {};
      if (s.url) {
        entry[this.urlField] = s.url;
        if (this.httpType) entry.type = this.httpType;
        if (s.headers && Object.keys(s.headers).length > 0) {
          entry.headers = s.headers;
        }
      } else {
        if (this.stdioType) entry.type = this.stdioType;
        entry.command = s.command;
        entry.args = s.args;
      }
      if (s.env && Object.keys(s.env).length > 0) {
        entry.env = s.env;
      }
      if (s.disabled === true) {
        entry.disabled = true;
      }
      mcpServers[s.name] = entry;
    }
    return JSON.stringify({ mcpServers }, null, 2) + '\n';
  }

}
