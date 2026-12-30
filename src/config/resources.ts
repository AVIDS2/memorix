import { loadTomlConfig } from './toml-loader.js';

const profiles = {
  low: { cacheMiB: 16, idleMinutes: 1, unloadMinutes: 5 },
  auto: { cacheMiB: 64, idleMinutes: 5, unloadMinutes: 30 },
  performance: { cacheMiB: 256, idleMinutes: 30, unloadMinutes: 0 },
} as const;

// Resource limits apply to a whole host, not to the last project it visited.
export function resourcePolicy() {
  const options = loadTomlConfig({ projectRoot: null }).resources;
  const profile = options?.profile === 'low' || options?.profile === 'performance' ? options.profile : 'auto';
  const defaults = profiles[profile];
  const explicitBytes = Number(process.env.MEMORIX_EMBEDDING_CACHE_MAX_BYTES);
  return {
    profile,
    standbyMs: (options?.standby_seconds ?? (profile === 'performance' ? 0 : profile === 'low' ? 60 : 600)) * 1000,
    logBytes: (options?.log_mib ?? 8) * 1048576,
    vectorDiskBytes: (options?.vector_disk_mib ?? 1024) * 1048576,
    cacheBytes: Number.isSafeInteger(explicitBytes) && explicitBytes > 0
      ? explicitBytes : defaults.cacheMiB * 1024 * 1024,
    idleMs: defaults.idleMinutes * 60_000,
    unloadMs: defaults.unloadMinutes * 60_000,
    autoClean: options?.auto_clean !== false,
  };
}
