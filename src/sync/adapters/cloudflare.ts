import { decodePageCursor } from '../paging.js';
import type { ChangeBatch, SyncCompactReport, SyncPullPage, SyncRemote } from '../types.js';

export class CloudflareSyncRemote implements SyncRemote {
  readonly kind = 'cloudflare';
  private readonly url: URL;

  constructor(readonly namespace: string, endpoint: string, private readonly token: string) {
    this.url = new URL(endpoint);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(this.url.hostname);
    if ((!local && this.url.protocol !== 'https:') || !['https:', 'http:'].includes(this.url.protocol)
      || this.url.username || this.url.password || this.url.search || this.url.hash || this.url.pathname !== '/') {
      throw new Error('[memorix] Cloudflare sync requires an HTTPS Worker origin (HTTP is allowed only on loopback)');
    }
  }

  async init(): Promise<void> { /* The operator applies the D1 schema before deploying. */ }
  async close(): Promise<void> { /* No persistent connections. */ }

  async push(batch: ChangeBatch): Promise<void> {
    await this.call('push', { batch });
  }

  async pull(since: Record<string, number>, limit: number, pageToken?: string): Promise<SyncPullPage> {
    return this.call('pull', { since, limit, after: decodePageCursor(pageToken) });
  }

  async compact(through: Record<string, number>, options?: { dryRun?: boolean }): Promise<SyncCompactReport> {
    return this.call('compact', { through, dryRun: options?.dryRun ?? false });
  }

  private async call<T>(route: string, body: object): Promise<T> {
    const response = await fetch(new URL(`/v1/${route}`, this.url), {
      method: 'POST',
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ namespace: this.namespace, ...body }),
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
    if (response.status === 429) {
      const after = response.headers.get('retry-after');
      const retry = after && /^\d{1,8}$/.test(after) ? `; retry in ${after} seconds` : '';
      throw new Error(`[memorix] Cloudflare relay usage limit reached${retry}`);
    }
    if (!response.ok) throw new Error(`[memorix] Cloudflare sync ${route} failed (HTTP ${response.status})`);
    return await response.json() as T;
  }
}
