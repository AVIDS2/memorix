import { resourcePolicy } from '../config/resources.js';

// Providers are retained by the index. Release the heavy model inside the
// provider so existing references can reload the exact same model on demand.
export class IdleModel<T> {
  private loading?: Promise<T>;
  private retiring?: Promise<void>;
  private active = 0;
  private cool?: NodeJS.Timeout;
  private unload?: NodeJS.Timeout;

  constructor(
    private readonly create: () => Promise<T>,
    private readonly trim: () => void,
    private readonly dispose: (model: T) => Promise<void>,
    private readonly policy: Pick<ReturnType<typeof resourcePolicy>, 'idleMs' | 'unloadMs'> = resourcePolicy(),
  ) {}

  /** Do not initialize an unused model or dispose an in-flight inference. */
  async releaseIdle(): Promise<boolean> {
    if (this.active || !this.loading || !this.policy.unloadMs) return false;
    clearTimeout(this.unload);
    const loaded = this.loading;
    this.loading = undefined;
    this.retiring = loaded.then(this.dispose).catch(() => {
      console.warn('[memorix] Could not dispose idle embedding model');
    }).finally(() => { this.retiring = undefined; });
    await this.retiring;
    return true;
  }

  async use<R>(work: (model: T) => Promise<R>): Promise<R> {
    clearTimeout(this.cool);
    clearTimeout(this.unload);
    this.active++;
    try {
      if (this.retiring) await this.retiring;
      this.loading ??= this.create().catch(error => {
        this.loading = undefined;
        throw error;
      });
      return await work(await this.loading);
    } finally {
      if (--this.active === 0 && this.loading) {
        this.cool = setTimeout(() => this.trim(), this.policy.idleMs).unref();
        if (this.policy.unloadMs) {
          this.unload = setTimeout(() => void this.releaseIdle(), this.policy.unloadMs).unref();
        }
      }
    }
  }
}
