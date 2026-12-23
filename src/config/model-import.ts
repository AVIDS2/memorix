import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { getLoadedEnvKeys } from './dotenv-loader.js';
import { getConfigPath, patchSection, writeUserToml } from './user-settings.js';
import { parseTomlConfig } from './toml-loader.js';

// Import only explicit Memorix overrides. A generic OpenAI key, project .env,
// provider fallback, or inherited key must never become a persistent setting.
export function importModelSettings(apply = false, home = homedir()) {
  const file = getConfigPath(home);
  const original = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const saved = parseTomlConfig(original, file);
  const pending: string[] = [];
  const conflicts: string[] = [];
  const matching: string[] = [];
  let content = original;
  for (const [section, prefix, old] of [
    ['memory.llm', 'MEMORIX_LLM', saved.memory?.llm],
    ['agent', 'MEMORIX_AGENT', saved.agent],
    ['embedding', 'MEMORIX_EMBEDDING', saved.embedding],
    ['rerank', 'MEMORIX_RERANK', saved.rerank],
  ] as const) {
    const patch = new Map<string, string | number>();
    for (const key of ['provider', 'model', 'base_url', 'api_key', 'dimensions']) {
      if (key === 'dimensions' && section !== 'embedding') continue;
      const suffix = '_' + key.toUpperCase();
      const names = [section === 'embedding' && key === 'provider' ? prefix : prefix + suffix];
      if (section === 'agent') names.push('MEMORIX_AGENT_LLM' + suffix);
      if (section === 'memory.llm' && key === 'api_key') names.push('MEMORIX_API_KEY');
      const candidates = names.filter(name => !getLoadedEnvKeys().has(name) && process.env[name]?.trim());
      if (!candidates.length) continue;
      const raw = process.env[candidates[0]]!;
      const field = section + '.' + key;
      const value = key === 'dimensions' ? Number(raw) : raw;
      if (candidates.some(name => process.env[name] !== raw)
        || typeof value === 'number' && (!Number.isSafeInteger(value) || value <= 0)
        || /[\u0000-\u001f\u007f]/.test(raw)) {
        conflicts.push(field);
      } else if (old && Object.hasOwn(old, key)) {
        const prior = (old as Record<string, unknown>)[key];
        (value === prior ? matching : conflicts).push(field);
      } else {
        pending.push(field);
        patch.set(key, value);
      }
    }
    if (patch.size) content = patchSection(content, section, patch);
  }
  const written = apply && pending.length > 0 && conflicts.length === 0;
  if (written) writeUserToml(file, original, content);
  return { file, written, pending, matching, conflicts,
    next: conflicts.length ? 'Nothing written. Reconcile conflicting fields in the user file first.'
      : !apply && pending.length ? 'Review these field names. Use --apply to store them, including any API keys, in the user file.'
      : 'Existing environment variables still take precedence. Check a fresh shell with memorix config models.' };
}
