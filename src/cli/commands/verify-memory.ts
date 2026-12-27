import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { getCliVersion } from '../version.js';

type Step = 'temporary project' | 'MCP store' | 'MCP search after restart' | 'MCP detail' | 'cleanup';

/** Run only this installed CLI. Never execute a launcher from a checkout or an agent config. */
async function withServer(root: string, entry: string, test: (call: (tool: string, args: object) => Promise<string>) => Promise<void>) {
  const cwd = join(root, 'project');
  const child = spawn(process.execPath, [entry, 'serve', '--cwd', cwd, '--mode', 'micro'], {
    cwd, windowsHide: true,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root,
      TMP: root, TEMP: root, TMPDIR: root, XDG_CONFIG_HOME: root, APPDATA: root, LOCALAPPDATA: root,
      // The probe owns this process. Avoid a launcher grandchild surviving a timeout.
      __MEMORIX_HEAP: '1', MEMORIX_DATA_DIR: join(root, 'data'), MEMORIX_LLM: 'off', MEMORIX_EMBEDDING: 'off', MEMORIX_AUTO_UPDATE: 'off',
    },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const closed = once(child, 'close').catch(() => [-1]);
  const timeout = setTimeout(() => child.kill('SIGKILL'), 30000);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  child.stdin.on('error', () => child.kill());
  let id = 0;
  const send = (message: object) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  async function request(method: string, params: object) {
    send({ id: ++id, method, params });
    while (true) {
      const line = await lines.next();
      if (line.done) throw new Error('Server closed');
      const reply = JSON.parse(line.value);
      if (reply.id !== id) continue;
      if (reply.error || reply.result?.isError) throw new Error('Request failed');
      return reply.result;
    }
  }
  try {
    await request('initialize', { protocolVersion: '2025-11-25', capabilities: {},
      clientInfo: { name: 'memorix-doctor', version: getCliVersion() } });
    send({ method: 'notifications/initialized' });
    await test(async (name, args) => (await request('tools/call', { name, arguments: args })).content[0].text);
  } finally {
    child.stdin.end();
    const [code] = await closed;
    clearTimeout(timeout);
    if (code !== 0) throw new Error('Server exit');
  }
}

export async function verifyMemory(entry = process.argv[1]) {
  let step: Step = 'temporary project';
  const passed: Step[] = [];
  const topicKey = 'doctor/orchid';
  const title = 'Orchid workspace port';
  const narrative = 'Use port 7516 for the Orchid workspace.';
  const root = await mkdtemp(join(tmpdir(), 'memorix-verify-'));
  try {
    await mkdir(join(root, 'project', '.git'), { recursive: true });
    step = 'MCP store';
    await withServer(root, entry, async call => {
      await call('memorix_store', { entityName: 'Orchid', type: 'decision', title, narrative, topicKey });
    });
    passed.push(step);
    step = 'MCP search after restart';
    await withServer(root, entry, async call => {
      const index = await call('memorix_search', { query: 'Orchid workspace' });
      if (!index.includes(title)) throw new Error('Missing entry');
      passed.push(step);
      step = 'MCP detail';
      const detail = await call('memorix_detail', { topicKey });
      if (!detail.includes(narrative)) throw new Error('Missing detail');
      passed.push(step);
    });
    return { ok: true, passed, version: getCliVersion(), isolated: true };
  } catch {
    return { ok: false, passed, failed: step, version: getCliVersion(), isolated: true };
  } finally {
    await rm(root, { force: true, recursive: true, maxRetries: 4, retryDelay: 100 });
  }
}
