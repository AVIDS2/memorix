/** Coalesce concurrent first opens without keeping a second store cache.
 * Each caller of open() owns one lease until the HTTP cache evicts it.
 */
export function coalesceStoreOpens<T>(open: (directory: string) => Promise<T>) {
  const pending = new Map<string, Promise<T>>();
  let stopped = false;
  function get(directory: string): Promise<T> {
    if (stopped) return Promise.reject(new Error('Store cache is closing'));
    const current = pending.get(directory);
    if (current) return current;
    const next = Promise.resolve().then(() => open(directory)).finally(() => pending.delete(directory));
    pending.set(directory, next);
    return next;
  }
  get.stop = async () => {
    stopped = true;
    await Promise.allSettled([...pending.values()]);
  };
  return get;
}
