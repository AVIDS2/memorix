import { defineCommand } from 'citty';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { join } from 'node:path';

export default defineCommand({
  meta: { name: 'assistant', description: 'Use a personal notebook without a Git repository or model key' },
  args: {
    profile: { type: 'string', default: 'personal', description: 'Separate local notebook, e.g. work or home' },
    json: { type: 'boolean', description: 'Return one JSON result per nonempty input line' },
  },
  async run({ args }) {
    const profile = args.profile;
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(profile)) throw new Error('Use a lowercase profile name with letters, digits or hyphens (1–40 characters).');
    // This short-lived process has its own store. Never embed personal notes
    // using the surrounding coding workspace's configured provider.
    process.env.MEMORIX_EMBEDDING = 'off';
    process.env.MEMORIX_LLM = 'off';
    const { createMemoryClient, createWorkspaceMemoryAnchor } = await import('../../sdk.js');
    const dataDir = join(homedir(), '.memorix', 'assistant', 'profile-' + profile);
    const client = await createMemoryClient({ silent: true, dataDir,
      anchor: createWorkspaceMemoryAnchor({ workspaceId: profile, rootPath: dataDir }) });
    const help = '/list · /forget ID · /pause · /resume · /exit';
    const print = (value: unknown, text: string) => console.log(args.json ? JSON.stringify(value) : text);
    const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
    try {
      const memory = client.companion({ everyday: true });
      if (process.stdin.isTTY && !args.json) {
        console.log('Memorix · ' + profile + ' · Local notes, one sentence per line. Keep secrets out.\n' + help);
      }
      for await (const line of input) {
        const text = line.trim();
        if (!text) continue;
        if (text === '/exit') break;
        if (text === '/pause' || text === '/resume') {
          if (text === '/pause') memory.pause();
          else memory.resume();
          print({ paused: memory.isPaused() }, memory.isPaused() ? 'Paused for this session.' : 'Resumed.');
        } else if (memory.isPaused()) {
          print({ action: 'quiet' }, 'Paused.');
        } else if (text === '/list') {
          await memory.cleanup();
          const { records } = await memory.export();
          print({ records }, records.map(r => '#' + r.id + ' ' + r.text + (r.validUntil ? ' · ' + r.validUntil.slice(0, 10) : ' · pinned')).join('\n') || 'Empty.');
        } else if (/^\/forget [1-9]\d{0,14}$/u.test(text)) {
          const forgotten = await memory.forget(Number(text.slice(8)));
          print({ forgotten }, forgotten ? 'Forgotten.' : 'No matching active note.');
        } else if (text.startsWith('/')) {
          print({ help }, help);
        } else {
          const result = await memory.processTurn({ role: 'user', text });
          if (result.action === 'saved') {
            const ids = 'ids' in result && result.ids ? result.ids : [result.id];
            print(result, 'Saved ' + ids.map(id => '#' + id).join(', '));
          } else {
            print(result, result.evidence.map(item => item.text).join('\n') ||
              (result.action === 'forgotten' ? 'Forgotten.' : 'No matching note or change.'));
          }
        }
      }
    } finally {
      input.close();
      await client.close();
    }
  },
});
