// Exercise the package manager's actual launchers from outside the checkout.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const dir = mkdtempSync(join(tmpdir(), 'memorix-pack-'));
const options = { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 180_000 };
// Cold registry downloads on hosted Windows runners can exceed three minutes.
const npm = (cwd, ...args) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
  ...options, cwd, timeout: args[0] === 'install' ? 480_000 : options.timeout,
});

try {
  writeFileSync(join(dir, 'package.json'), '{"name":"memorix-installed-check","private":true}');
  npm(root, 'pack', '--ignore-scripts', '--silent', '--pack-destination', dir);
  npm(dir, 'install', '--no-audit', '--no-fund', '--ignore-scripts', '--prefer-offline', `./memorix-${pkg.version}.tgz`);
  const installed = join(dir, 'node_modules', 'memorix');
  for (const path of Object.values(pkg.bin)) {
    assert.match(readFileSync(join(installed, path), 'utf8'), /^#!\/usr\/bin\/env node\r?\n/);
  }
  execFileSync('git', ['init', '--quiet'], options);
  const env = {
    ...process.env, HOME: dir, USERPROFILE: dir, MEMORIX_DATA_DIR: join(dir, '.data'),
    MEMCODE_CODING_AGENT_DIR: join(dir, '.agent'), MEMCODE_OFFLINE: '1',
    MEMORIX_MEMCODE_ENGINE: 'bundled', MEMORIX_EMBEDDING: 'off', PI_OFFLINE: '1',
  };
  for (const key of ['MEMORIX_PACKAGE_ROOT', 'MEMCODE_PACKAGE_DIR', 'PI_PACKAGE_DIR']) delete env[key];
  function run(name, args, input = '', childEnv = env) {
    const opts = { ...options, env: childEnv, input, timeout: 45_000 };
    // All command names and arguments are constants. Resolve only the fresh local launchers.
    const bin = join('node_modules', '.bin', name);
    return process.platform === 'win32'
      ? execFileSync('cmd.exe', ['/d', '/c', bin + '.cmd', ...args], opts)
      : execFileSync(bin, args, opts);
  }
  // Exercise the packaged CLI and stdio server from a clean consumer checkout.
  assert.equal(run('memorix', ['--version']).trim(), pkg.version);
  // Reproduce the hosted logger even when running this smoke test locally.
  assert.equal(run('memorix', ['--version'], '', { ...env, CI: 'true' }).trim(), pkg.version);
  execFileSync(process.execPath, [join(root, 'scripts/continuity-handoff-smoke.mjs'), '--installed', '--user-path'],
    { ...options, env, stdio: 'inherit' });
  const hook = run('memorix-hook', ['--agent', 'antigravity', '--event', 'PreToolUse'], '{}');
  assert.equal(JSON.parse(hook).decision, 'allow');
  assert.equal(run('memcode', ['--version']).trim(), pkg.version);
  assert.throws(() => run('memcode', ['--upstream', '--version']), /was retired/);
  {
    const requests = [{ id: 'probe', type: 'get_commands' }, { id: 'state', type: 'get_state' }];
    requests.push({ id: 'hooks', type: 'prompt', message: '/memory hooks' },
      { id: 'memory', type: 'prompt', message: '/memory status' });
    // Keep stdin open until asynchronous extension commands have finished.
    const child = spawn(process.execPath, [join(installed, pkg.bin.memcode),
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
  console.log(`Installed CLI, MCP, hook and the Memcode fork passed (Memorix ${pkg.version}).`);
} finally {
  rmSync(dir, { force: true, recursive: true, maxRetries: 5 });
}
