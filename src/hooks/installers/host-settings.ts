import { loadTomlConfig } from '../../config/toml-loader.js';

import { resolveHookTimeoutMs } from '../lifecycle.js';

export function hostTimeoutSeconds(): number {
  const seconds = loadTomlConfig().hooks?.host_timeout_seconds;
  if (seconds === undefined) return Math.max(30, Math.ceil(resolveHookTimeoutMs() / 1000) + 5);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 600) {
    throw new Error('[hooks] host_timeout_seconds must be a whole number from 1 to 600');
  }
  return seconds;
}

/**
 * Apply `[hooks] host_timeout_seconds` to generated or bundled hook entries.
 *
 * Only an existing `timeout` / `timeoutSec` on a Memorix command changes, so
 * hosts without that field and hooks owned by others stay as they are.
 */
export function applyHostHookSettings<T>(config: T): T {
  const seconds = hostTimeoutSeconds();
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== 'object') return value;
    const entry = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, visit(child)]));
    if (/^memorix(-hook)?(\.cmd)? /.test(String(entry.command ?? entry.bash ?? ''))) {
      for (const key of ['timeout', 'timeoutSec']) {
        if (key in entry) entry[key] = seconds;
      }
    }
    return entry;
  };
  return visit(config) as T;
}
