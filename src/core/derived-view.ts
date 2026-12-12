export interface DerivedViewStatus {
  state: 'ready' | 'missing' | 'stale' | 'degraded' | 'rebuilding' | 'unavailable';
  generation?: number;
  rowCount?: number;
  reason?: string;
}

/** A derived index can fail or be rebuilt without changing canonical records. */
export interface DerivedView<RefreshInput> {
  status(): Promise<DerivedViewStatus>;
  refresh(input: RefreshInput): Promise<void>;
  rebuild(): Promise<boolean>;
  compact(): Promise<void>;
  close(): Promise<void>;
}

/** Transport-agnostic lifecycle view handle managed by a runtime coordinator. */
export type ManagedDerivedView = Pick<
  DerivedView<unknown>,
  'status' | 'rebuild' | 'compact' | 'close'
>;

/**
 * Coordinates lifecycle operations (`status`, `compact`, `close`) across all
 * registered derived views while isolating individual view failures so no
 * derived index can ever take down canonical SQLite operations.
 */
export class DerivedViewLifecycle {
  private readonly views = new Map<string, ManagedDerivedView>();

  register(name: string, view: ManagedDerivedView): this {
    this.views.set(name, view);
    return this;
  }

  get(name: string): ManagedDerivedView | undefined {
    return this.views.get(name);
  }

  names(): string[] {
    return [...this.views.keys()];
  }

  async statusAll(): Promise<Record<string, DerivedViewStatus>> {
    const entries = [...this.views.entries()];
    const results = await Promise.all(
      entries.map(async ([name, view]): Promise<[string, DerivedViewStatus]> => {
        try {
          return [name, await view.status()];
        } catch (error) {
          return [name, { state: 'degraded', reason: error instanceof Error ? error.message : String(error) }];
        }
      }),
    );
    return Object.fromEntries(results);
  }

  async compactAll(): Promise<void> {
    await Promise.allSettled(
      [...this.views.values()].map(view => view.compact()),
    );
  }

  async closeAll(options?: { skipNames?: ReadonlySet<string> }): Promise<void> {
    const skip = options?.skipNames;
    await Promise.allSettled(
      [...this.views.entries()]
        .filter(([name]) => !skip?.has(name))
        .map(([, view]) => view.close()),
    );
  }
}
