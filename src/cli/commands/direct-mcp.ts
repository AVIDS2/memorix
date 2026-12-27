import { isDeepStrictEqual } from 'node:util';
import type { AgentName } from '../../hooks/types.js';

// Only formats with a single independently removable server definition.
// Plugin-owned routes and the host's settings remain separate.
export const directTargets = new Set<AgentName>([
  'codex', 'claude', 'cursor', 'windsurf', 'copilot', 'qwen', 'cline', 'devin',
  'opencode', 'gemini-cli', 'workbuddy', 'codebuddy', 'kiro', 'trae', 'antigravity', 'omp', 'pi', 'openclaw', 'grok',
]);

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readJson(text: string) {
  try {
    const parsed: unknown = JSON.parse(text);
    if (object(parsed)) return parsed;
  } catch { /* Parser errors can contain credentials. */ }
  throw new Error('Existing MCP settings preserved. Check that the configuration contains a JSON object.');
}

export function directMcpContent(agent: AgentName, original: string, generated: string, remove: boolean): string {
  const conflict = new Error('Existing Memorix MCP settings preserved. Review the custom entry in the host before changing it.');
  if (agent === 'codex' || agent === 'grok') {
    // Codex filters its subprocess environment. Forward only the optional
    // data location by name, never a machine-specific value or provider keys.
    const previous = generated.trim();
    if (agent === 'codex' && generated.includes('command = "memorix"')) {
      generated = previous + '\nenv_vars = ["MEMORIX_DATA_DIR"]';
    }
    // Append a single table. Do not round-trip unrelated TOML, or touch
    // additional keys, nested environment tables or custom commands.
    const lines = original.split(/\r?\n/);
    const tables = lines.flatMap((s, i) =>
      /^\s*\[\s*["']?mcp_servers["']?\s*\.\s*["']?memorix["']?\s*[.\]]/.test(s) ? [i] : []);
    if (tables.length > 1) throw conflict;
    if (!tables.length) {
      if (/^\s*(?:mcp_servers\s*=|mcp_servers\s*\.\s*memorix\b|\[\s*mcp_servers\s*\])/m.test(original)) throw conflict;
      if (remove) return original;
      const nl = original.includes('\r\n') ? '\r\n' : '\n';
      return original + (original && !original.endsWith('\n') ? nl : '') + generated.trim().replaceAll('\n', nl) + nl;
    }
    const start = tables[0];
    let end = start + 1;
    while (end < lines.length && !lines[end].trimStart().startsWith('[')) end++;
    const existing = lines.slice(start, end).join('\n').trim();
    if (existing !== generated.trim() && existing !== previous) throw conflict;
    if (!remove && existing === generated.trim()) return original;
    lines.splice(start, existing.split('\n').length, ...(remove ? [] : generated.trim().split('\n')));
    return lines.join(original.includes('\r\n') ? '\r\n' : '\n');
  }

  const config = original.trim() ? readJson(original) : {};
  const key = agent === 'opencode' || agent === 'openclaw' ? 'mcp' : 'mcpServers';
  const generatedMap = readJson(generated)[key];
  const newMap = agent === 'openclaw' && object(generatedMap) ? generatedMap.servers : generatedMap;
  if (!object(newMap) || !object(newMap.memorix)) throw new Error('Unsupported direct MCP format.');
  const map = config[key] === undefined ? {} : config[key];
  if (!object(map)) throw conflict;
  if (agent === 'openclaw' && !('servers' in map)) map.servers = {};
  const nested = key === 'mcp' && 'servers' in map;
  if (nested && 'memorix' in map) throw conflict;
  const servers = nested ? map.servers : map;
  if (!object(servers)) throw conflict;
  if ('memorix' in servers) {
    if (!isDeepStrictEqual(servers.memorix, newMap.memorix)) throw conflict;
    if (!remove) return original;
    delete servers.memorix;
  } else {
    if (remove) return original;
    servers.memorix = newMap.memorix;
    config[key] = map;
  }
  return JSON.stringify(config, null, 2) + '\n';
}
