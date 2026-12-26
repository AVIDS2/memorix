import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ runSync: vi.fn(), createRemote: vi.fn(), emitError: vi.fn() }));
vi.mock('../../src/sync/engine.js', () => ({ runSync: mocks.runSync }));
vi.mock('../../src/sync/remote-factory.js', () => ({
  resolveSyncConfig: () => ({ enabled: true, provider: 'fs' }),
  createRemote: mocks.createRemote,
}));
vi.mock('../../src/cli/commands/operator-shared.js', () => ({
  getCliProjectContext: async () => ({ project: { id: 'example-project' }, dataDir: '/unused' }),
  emitResult: vi.fn(),
  emitError: mocks.emitError,
}));
vi.mock('../../src/store/obs-store.js', () => ({ initObservationStore: vi.fn(), getObservationStore: vi.fn() }));
vi.mock('../../src/sync/store-port.js', () => ({
  createSqliteSyncStore: () => ({ namespace: () => 'example-project', deviceId: () => 'example-device' }),
}));

import sync from '../../src/cli/commands/sync.js';

describe('store sync direction flags', () => {
  const originalExitCode = process.exitCode;
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.runSync.mockResolvedValue({ decisions: [] });
  });
  afterEach(() => { process.exitCode = originalExitCode; });

  it.each([
    ['pull', 'pull-only', false, true],
    ['push', 'pull-only', false, true],
    ['push', 'push-only', true, false],
    ['pull', 'push-only', true, false],
  ])('honors %s with --%s', async (action, flag, push, pull) => {
    await sync.run!({ args: { _: ['store', action], [flag]: true } } as never);
    expect(mocks.runSync).toHaveBeenCalledOnce();
    expect(mocks.runSync.mock.calls[0][2]).toMatchObject({ push, pull });
  });

  it.each(['push', 'pull'])('keeps unflagged %s bidirectional', async (action) => {
    await sync.run!({ args: { _: ['store', action] } } as never);
    expect(mocks.runSync.mock.calls[0][2]).toMatchObject({ push: true, pull: true });
  });

  it('rejects both flags before connecting to the relay', async () => {
    await sync.run!({ args: { _: ['store', 'pull'], 'push-only': true, 'pull-only': true } } as never);
    expect(mocks.emitError).toHaveBeenCalledWith('--push-only and --pull-only cannot be combined', false);
    expect(process.exitCode).toBe(2);
    expect(mocks.createRemote).not.toHaveBeenCalled();
    expect(mocks.runSync).not.toHaveBeenCalled();
  });
});
