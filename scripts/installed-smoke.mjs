// Exercise the package manager's actual launchers from outside the checkout.
import assert from 'node:assert/strict';
import { checkMemcodeRpc } from './memcode-rpc-probe.mjs';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  execFileSync(process.execPath, [join(root, 'scripts/product-smoke.mjs'), installed],
    { ...options, stdio: 'inherit', timeout: 300_000 });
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
  const probe = join(dir, 'companion-installed.mjs');
  writeFileSync(probe, readFileSync(join(root, 'scripts/companion-installed.mjs')));
  for (const [phase, owner] of [['write', 'a'], ['empty', 'b'], ['correct', 'a'], ['withdraw', 'a'], ['empty', 'a']]) {
    execFileSync(process.execPath, [probe, phase, 'smoke-owner-' + owner], {
      ...options, env: { ...env, MEMORIX_DATA_DIR: join(dir, '.companion'), MEMORIX_LLM: 'off' },
    });
  }
  console.log('Installed companion passed restart, isolation, correction and withdrawal.');
  const notebook = (profile, lines) => run('memorix', ['assistant', '--profile', profile, '--json'], lines.join('\n') + '\n')
    .trim().split(/\r?\n/).map(line => JSON.parse(line));
  const [saved, changed] = notebook('office', ['客户例会固定在梅花厅。', '更正，客户例会改到水仙厅。']);
  assert.equal(saved.action, 'saved');
  assert.equal(changed.id, saved.id);
  assert.equal(notebook('home', ['客户例会在哪里？'])[0].action, 'quiet');
  const [read, forgotten, empty] = notebook('office', ['客户例会在哪里？', '/forget ' + saved.id, '/list']);
  assert.equal(read.evidence[0].text, '客户例会改到水仙厅。');
  assert.equal(forgotten.forgotten, true);
  assert.deepEqual(empty.records, []);
  console.log('Installed everyday notebooks passed profile isolation, restart, replacement and withdrawal.');
  // Reproduce the hosted logger even when running this smoke test locally.
  assert.equal(run('memorix', ['--version'], '', { ...env, CI: 'true' }).trim(), pkg.version);
  execFileSync(process.execPath, [join(root, 'scripts/continuity-handoff-smoke.mjs'), '--installed', '--user-path'],
    { ...options, env, stdio: 'inherit' });
  const hook = run('memorix-hook', ['--agent', 'antigravity', '--event', 'PreToolUse'], '{}');
  assert.equal(JSON.parse(hook).decision, 'allow');
  assert.equal(run('memcode', ['--version']).trim(), pkg.version);
  assert.throws(() => run('memcode', ['--upstream', '--version']), /was retired/);
  await checkMemcodeRpc(join(installed, pkg.bin.memcode), dir, env);

  // Offline RPC reads the effective level after model capability clamping.
  // No prompt, network call, or provider credential is needed.
  function checkThinking(model, expected, ...flags) {
    const response = run('memcode', ['--mode', 'rpc', '--offline', '--no-session', '--no-extensions', '--no-skills',
      '--model', 'openai/' + model, ...flags], '{"type":"get_state","id":"level"}\n');
    const state = response.trim().split(/\r?\n/).map(line => JSON.parse(line)).find(event => event.id === 'level')?.data;
    assert.equal(state?.model?.id, model);
    assert.equal(state.thinkingLevel, expected);
  }
  checkThinking('gpt-5.4', 'off');
  checkThinking('gpt-5-mini', 'minimal');
  mkdirSync(join(dir, '.memorix'), { recursive: true });
  writeFileSync(join(dir, '.memorix/config.toml'), '[agent]\nthinking = "low"\n[memory.llm]\nthinking = "high"\n');
  checkThinking('gpt-5.4', 'low');
  writeFileSync(join(dir, 'memorix.toml'), '[agent]\nthinking = "medium"\n');
  checkThinking('gpt-5.4', 'medium');
  checkThinking('gpt-4o', 'off');
  checkThinking('gpt-5.4', 'high', '--thinking', 'high');
  writeFileSync(join(dir, '.agent/settings.json'), '{"defaultThinkingLevel":"high"}');
  checkThinking('gpt-5.4', 'high');
  checkThinking('gpt-5.4', 'off', '--thinking', 'off');
  console.log(`Installed CLI, MCP, hook and the Memcode fork passed (Memorix ${pkg.version}).`);
} finally {
  rmSync(dir, { force: true, recursive: true, maxRetries: 5 });
}
