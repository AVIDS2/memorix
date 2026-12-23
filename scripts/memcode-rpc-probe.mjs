import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';

export async function checkMemcodeRpc(entry, dir, env) {
  const requests = [{ id: 'probe', type: 'get_commands' }, { id: 'state', type: 'get_state' }];
  requests.push({ id: 'hooks', type: 'prompt', message: '/memory hooks' },
    { id: 'memory', type: 'prompt', message: '/memory status' });
  // Keep stdin open until asynchronous extension commands have finished.
  const child = spawn(process.execPath, [entry,
    '--mode', 'rpc', '--offline', '--no-session', '--no-extensions', '--no-skills'],
    { cwd: dir, env, windowsHide: true, timeout: 45_000, stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = once(child, 'close');
  const events = [];
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const responses = lines[Symbol.asyncIterator]();
  try {
    for (const request of requests) {
      child.stdin.write(JSON.stringify(request) + '\n');
      for (;;) {
        const { value, done } = await responses.next();
        assert.ok(!done, `RPC closed before ${request.id}`);
        const event = JSON.parse(value);
        events.push(event);
        if (event.id === request.id) {
          assert.equal(event.success, true, request.id);
          break;
        }
      }
    }
  } finally {
    child.stdin.end();
    await closed;
    lines.close();
  }
  assert.equal(child.exitCode, 0);
  assert.ok(events.some(event => event.id === 'state' && event.success));
  assert.ok(events.some(event => event.method === 'notify' && event.message?.includes('Native Hooks')));
  assert.ok(events.some(event => event.method === 'notify' && event.message?.includes('## Memorix Status')));
  assert.ok(events.some(event => event.id === 'probe' && event.data?.commands.filter(cmd => cmd.name === 'memory').length === 1));
}
