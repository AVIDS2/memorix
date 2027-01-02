/** A normalized Git origin and a legacy project ID hint, never proof of ownership. */
export function resolveGitRemoteIdentity(remote: string): { origin: string; projectIdHint: string } | null {
  if (typeof remote !== 'string' || remote.length > 1024 || remote.trim() !== remote) return null;
  const match = /^(?:https:\/\/([a-z0-9.-]+)(?::443)?\/|ssh:\/\/git@([a-z0-9.-]+)(?::22)?\/|git@([a-z0-9.-]+):)([a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+)$/i.exec(remote);
  if (!match) return null;
  const host = (match[1] ?? match[2] ?? match[3]).toLowerCase();
  const labels = host.split('.');
  if (host.length > 253 || labels.length < 2 || labels.some(label =>
    !label || label.length > 63 || label.startsWith('-') || label.endsWith('-'))) return null;
  const projectIdHint = match[4].replace(/\.git$/, '');
  if (projectIdHint.endsWith('.git') || projectIdHint.split('/').some(part => !part || part === '.' || part === '..')) return null;
  return { origin: `https://${host}/${projectIdHint}`, projectIdHint };
}
