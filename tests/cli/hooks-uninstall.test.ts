import { describe, it, expect, vi } from 'vitest';
import command from '../../src/cli/commands/hooks-uninstall.js';

vi.mock('../../src/hooks/installers/index.js', () => ({
  detectInstalledAgents: async () => [],
  uninstallHooks: async () => false,
}));

describe('memorix hooks uninstall', () => {
  it('says that no hooks were removed', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await command.run!({ args: { _: [], agent: 'claude' }, rawArgs: [], cmd: command });

    expect(log).toHaveBeenCalledWith('[SKIP] claude: no hooks removed');
    log.mockRestore();
  });
});
