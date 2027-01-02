import { expect, it, vi } from 'vitest';

// A remote read must not load the local storage and identity context on startup.
vi.mock('../../src/cli/commands/operator-shared.js', () => {
  throw new Error('Local operator context loaded during a remote read');
});

it('loads remote reads without importing the local operator context', async () => {
  await expect(import('../../src/cli/remote-read.js')).resolves.toHaveProperty('runRemoteRead');
});
