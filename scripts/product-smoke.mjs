// Run against the extracted npm package, optionally with two previously installed versions.
// node scripts/product-smoke.mjs ./node_modules/memorix [path/to/2.5.0 path/to/2.6.0]
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [current, older, stable] = process.argv.slice(2).map(p => resolve(p, 'dist/cli/index.js'));
assert(current && existsSync(current), 'Pass the installed Memorix package directory');
assert.equal(!!older, !!stable, 'Supply both previous packages for upgrade testing');
const home = mkdtempSync(join(tmpdir(), 'memorix product '));
const cwd = join(home, 'demo 项目');
const env = {
  HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, APPDATA: home, LOCALAPPDATA: home,
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMPDIR: home, TEMP: home, TMP: home,
  MEMORIX_AUTO_UPDATE: 'off', CI: '1',
};
function run(cli, ...args) {
  const p = spawnSync(process.execPath, [cli, ...args], { env, cwd, encoding: 'utf8', timeout: 45000, windowsHide: true });
  if (p.error) throw p.error;
  assert.equal(p.status, 0, [args.join(' '), p.stdout, p.stderr].join('\n'));
  return args.includes('--json') ? JSON.parse(p.stdout) : p.stdout;
}
const read = path => readFileSync(path, 'utf8');
try {
  mkdirSync(join(cwd, '.git'), { recursive: true });
  const instructions = join(cwd, 'AGENTS.md');
  writeFileSync(instructions, 'Leave my personal guidance alone.\n');
  const note = 'Orchid runs on port 7516';
  const topic = 'workspace/orchid';
  const store = (cli, text) => run(cli, 'memory', 'store', '--topic-key', topic, '--title', 'Orchid worker', '--type', 'decision', '--text', text, '--json').observation;
  const readNote = (cli, id) => run(cli, 'memory', 'detail', '--id', String(id), '--json').documents[0].narrative;
  const { id } = store(older ?? current, note);
  if (stable) assert.equal(readNote(stable, id), note);
  assert.equal(readNote(current, id), note);
  for (const [scope, path] of [['--global', join(home, '.memorix', 'config.toml')], ['--project', join(cwd, 'memorix.toml')]]) {
    run(current, 'init', '--defaults', scope);
    const content = read(path) + '\n# keep my edits\n';
    writeFileSync(path, content);
    run(current, 'init', '--defaults', scope);
    assert.equal(read(path), content);
  }
  assert.equal(run(current, 'doctor', 'verify', '--json').ok, true);
  assert(!JSON.stringify(run(current, 'memory', 'recent', '--json')).includes('Orchid workspace port'));
  const correction = 'Orchid runs on port 7580';
  assert.equal(store(current, correction).id, id);
  const revisions = () => run(current, 'memory', 'history', '--id', String(id), '--json').revisions;
  assert.equal(revisions().length, 2);
  if (stable) assert.equal(readNote(stable, id), correction);
  run(current, 'memory', 'restore', '--id', String(id), '--revision', '1', '--json');
  assert.equal(readNote(current, id), note);
  assert.equal(revisions().length, 3);
  console.log('PASS configuration, isolated cross-process verification, ' +
    (stable ? 'upgrade and fallback to stable, ' : '') + 'revision restore');

  for (const [agent, file, source] of [
    ['workbuddy', '.workbuddy/mcp.json', '{"theme":"light","mcpServers":{"existing":{"command":"other"}}}'],
    ['codex', '.codex/config.toml', '# user file\n[mcp_servers.existing]\ncommand = "other"\n'],
    ['opencode', 'opencode.json', '{"mcp":{"servers":{"other":{"type":"local","command":["other"]}}}}'],
  ]) {
    const path = join(cwd, file);
    mkdirSync(resolve(path, '..'), { recursive: true });
    writeFileSync(path, source);
    const setup = (...flags) => run(current, 'setup', '--mcp-only', '--agent', agent, '--mcp', 'stdio', ...flags);
    setup('--dry-run');
    assert.equal(read(path), source);
    setup();
    const data = read(path);
    assert.match(data, /micro/);
    setup();
    assert.equal(read(path), data);
    const check = run(current, 'doctor', 'agents', '--agent', agent, '--scope', 'project', '--json').agents.entries[0];
    assert.equal(check.mcp.status, 'ok', agent + ' ' + JSON.stringify(check.mcp));
    assert.deepEqual(check.guidance.issues, []);
    setup('--remove');
    setup('--remove');
    if (file.endsWith('.json')) assert.deepEqual(JSON.parse(read(path)), JSON.parse(source));
    else assert.equal(read(path), source);
    console.log('PASS ' + agent + ' preview, install twice, check, remove twice');
  }
  assert.equal(read(instructions), 'Leave my personal guidance alone.\n');
  assert(!existsSync(join(cwd, '.env')));
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
