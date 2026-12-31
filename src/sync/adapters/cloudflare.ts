import {
  isCleanupMarker, SyncCleanupUnavailableError, SyncHistoryGapError, SyncStaleReplicaError, type SyncMember, type SyncRelayDevices,
} from '../cleanup.js';
import { decodePageCursor } from '../paging.js';
import type { ChangeBatch, SyncCompactReport, SyncPullPage, SyncRemote } from '../types.js';

export class CloudflareSyncRemote implements SyncRemote {
  readonly kind = 'cloudflare';
  private readonly url: URL;
  private member?: SyncMember;
  private joinedPage?: SyncPullPage;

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
    await this.call('push', { batch, latest: this.member ? true : undefined });
  }

  async pull(since: Record<string, number>, limit: number, pageToken?: string): Promise<SyncPullPage> {
    const joined = this.joinedPage;
    this.joinedPage = undefined;
    if (joined && !pageToken) return joined;
    return this.call('pull', { since, limit, after: decodePageCursor(pageToken) });
  }

  async compact(
    through: Record<string, number>,
    options?: { dryRun?: boolean; acknowledged?: boolean },
  ): Promise<SyncCompactReport> {
    // A route of its own: an older Worker would ignore a flag and delete unchecked.
    return this.call(options?.acknowledged ? 'cleanup' : 'compact', { through, dryRun: options?.dryRun ?? false });
  }

  /**
   * Introduces the device with the first page of its pull, before anything is
   * pushed. The page is kept for that pull, so joining costs no extra request.
   */
  async join(member: SyncMember): Promise<void> {
    this.member = member;
    const { deviceId, applied, sequence, record } = member;
    const page = await this.call<SyncPullPage & { acknowledged?: boolean }>('pull', {
      since: applied ?? {}, limit: applied ? 100 : 1, device: { deviceId, applied: applied ?? {}, sequence, record },
    });
    if (page.acknowledged === undefined) throw new SyncCleanupUnavailableError();
    if (!applied) return;
    if (page.batches.some(isCleanupMarker)) throw new SyncHistoryGapError();
    if (record && !page.acknowledged) {
      throw new Error('[memorix] the Cloudflare relay did not accept this acknowledgement; retire this device id if its token became read-only, or retire unused devices');
    }
    this.joinedPage = { batches: page.batches, hasMore: page.hasMore, nextPageToken: page.nextPageToken };
  }

  async devices(): Promise<SyncRelayDevices> {
    return this.call('devices', {});
  }

  async retire(deviceId: string): Promise<void> {
    await this.call('retire', { deviceId });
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
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { code?: unknown; error?: unknown } | null;
      if (body?.code === 'stale-replica') throw new SyncStaleReplicaError();
      if (body?.code === 'cleanup-schema' || body?.error === 'unknown route') throw new SyncCleanupUnavailableError();
    }
    if (!response.ok) throw new Error(`[memorix] Cloudflare sync ${route} failed (HTTP ${response.status})`);
    return await response.json() as T;
  }
}
