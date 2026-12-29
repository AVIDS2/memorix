import { packComponents } from './pack-components.mjs';
import assert from 'node:assert/strict';
import { checkMemcodeRpc } from './memcode-rpc-probe.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const dir = mkdtempSync(join(tmpdir(), 'memorix-install-'));
const options = { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 180_000 };
// Cold registry downloads on hosted Windows runners can exceed three minutes.
const npm = (cwd, ...args) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
  ...options, cwd, timeout: args[0] === 'install' ? 480_000 : options.timeout,
});

try {
  writeFileSync(join(dir, 'package.json'), '{"name":"memorix-installed-check","private":true}');
  execFileSync('git', ['init', '--quiet'], options);
  const env = {
    ...process.env, HOME: dir, USERPROFILE: dir, MEMORIX_DATA_DIR: join(dir, '.data'),
    MEMCODE_CODING_AGENT_DIR: join(dir, '.agent'), MEMCODE_OFFLINE: '1',
    MEMORIX_MEMCODE_ENGINE: 'bundled', MEMORIX_EMBEDDING: 'off', PI_OFFLINE: '1',
  };
  for (const key of ['MEMORIX_PACKAGE_ROOT', 'MEMCODE_PACKAGE_DIR', 'PI_PACKAGE_DIR']) delete env[key];
  function run(name, args, input = '', childEnv = env) {
    const opts = { ...options, env: childEnv, input, stdio: 'pipe', timeout: 45_000 };
    // All command names and arguments are constants. Resolve only the fresh local launchers.
    const bin = join('node_modules', '.bin', name);
    return process.platform === 'win32'
      ? execFileSync('cmd.exe', ['/d', '/c', bin + '.cmd', ...args], opts)
      : execFileSync(bin, args, opts);
  }
  const files = packComponents(dir);
  const install = (...names) => npm(dir, 'install', '--no-audit', '--no-fund',
    '--ignore-scripts', '--prefer-offline', ...names.map(name => files[name]));
  const installed = name => join(dir, 'node_modules', '@memorix', name);
  install('edge', 'robot-replay');
  assert.ok(!existsSync(installed('runtime')));
  for (const name of ['edge', 'robot-replay']) {
    assert.match(run('memorix-' + name, ['--help']), /usage:/i);
  }
  assert.match(run('memorix-edge', ['inspect','--help']), /--timeline/);
  assert.match(run('memorix-edge', ['inspect','--help']), /--require-pairs/);
  assert.match(run('memorix-edge', ['pull','--help']), /--max-pages/);
  assert.match(run('memorix-robot-replay', ['--help']), /--history/);
  const statusArgs = ['status', '--local', '--device', 'test', '--environment', 'test'];
  const local = JSON.parse(run('memorix-edge', statusArgs));
  assert.equal(local.link, 'online');
  assert.equal(local.source, 'local');
  for (const file of ['alignment.py', 'board.py', 'pull.py', 'station_clock.py']) {
    assert.ok(existsSync(join(installed('edge'), 'client', file)));
  }
  install('runtime');
  for (const changed of [true, false]) {
    const status = JSON.parse(run('memorix-edge', [...statusArgs, '--memory', 'station-db']));
    assert.equal(status.memory.changed, changed);
  }
  assert.equal(run('memorix', ['--version']).trim(), pkg.version);
  for (const path of ['dist/memcode', 'dist/memcode-runtime', 'dist/cli/memcode.js', 'dist/native-memory.js', 'clients']) {
    assert.ok(!existsSync(join(installed('runtime'), path)), path);
  }
  assert.ok(!existsSync(installed('memcode')));
  assert.ok(!existsSync(join(dir, 'node_modules', '@earendil-works', 'pi-tui')));
  assert.throws(() => run('memorix', ['memcode', '--mode', 'rpc']), /Install the matching @memorix\/memcode/);
  for (const name of ['edge', 'robot-replay']) {
    execFileSync(process.execPath, ['--input-type=module', '-e',
      "import { createMemoryClient } from '#memory-sdk'; import { version, capabilities } from '@memorix/runtime/agent';" +
      "if (version !== 1 || !(await capabilities.project()).projectContext || !createMemoryClient) process.exit(1);"],
    { ...options, cwd: installed(name), env });
  }
  execFileSync(process.execPath, [join(root, 'scripts/continuity-handoff-smoke.mjs'),
    '--installed', '--split', '--user-path'], { ...options, env, stdio: 'inherit' });
  install('memcode');
  assert.equal(run('memcode', ['--version']).trim(), pkg.version);
  assert.equal(run('memorix', ['memcode', '--version']).trim(), pkg.version);
  await checkMemcodeRpc(join(installed('memcode'), 'cli.js'), dir, env);
  console.log('Optional clients, memory runtime, public agent API and separate Memcode RPC passed.');
} finally {
  rmSync(dir, { force: true, recursive: true, maxRetries: 5 });
}
