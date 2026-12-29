// Isolate setup from real profiles and third-party CLIs. This checks artifacts,
// not host activation, plugin approval or model behavior.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const cli = resolve(process.argv[2] ?? 'dist/cli/index.js');
const registry = readFileSync(new URL('../src/integrations/registry.ts', import.meta.url), 'utf8');
const commands = [...registry.matchAll(/install: 'memorix (setup --agent [^']+)'/g)].map(m => m[1].split(' '));
assert.ok(commands.length >= 21);
const sandbox = mkdtempSync(join(tmpdir(), 'memorix-guidance-'));
try {
  for (const args of commands) {
    const agent = args[2];
    assert.match(agent, /^[a-z-]+$/);
    const home = join(sandbox, agent);
    const cwd = join(home, 'checkout');
    mkdirSync(join(cwd, '.git'), { recursive: true });
    // Preserve an explicit policy so setup need not activate a host on this machine.
    mkdirSync(join(home, '.memorix'));
    writeFileSync(join(home, '.memorix/config.toml'), '[memory]\ninject = "minimal"\n');
    const env = {
      HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home, XDG_CONFIG_HOME: join(home, '.config'),
      TMP: home, TEMP: home, TMPDIR: home, MEMORIX_DATA_DIR: join(home, '.memorix/data'),
      PATH: join(home, 'no-hosts'), SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
      MEMORIX_AUTO_UPDATE: 'off', __MEMORIX_HEAP: '1',
    };
    for (const file of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']) writeFileSync(join(cwd, file), '# User guidance\n');
    const files = () => readdirSync(home, {recursive:true, withFileTypes:true})
      .filter(f => f.isFile() && /\.(md|mdc|json|toml|yaml|yml|js|py)$/i.test(f.name))
      .map(f => join(f.parentPath, f.name)).sort();
    const run = (...flags) => spawnSync(process.execPath, [cli, ...args, ...flags], {
      cwd, env, encoding: 'utf8', windowsHide:true, timeout: 25000,
    });
    const before = files();
    const preview = run('--dry-run');
    assert.equal(preview.status, 0, agent + ' preview: ' + preview.stderr);
    assert.deepEqual(files(), before, agent + ' preview wrote configuration');
    let previous;
    for (let pass=0; pass<2; pass++) {
      const result = run();
      assert.equal(result.status, 0, agent + ': ' + result.stderr);
      assert.equal(readFileSync(join(home, '.memorix/config.toml'), 'utf8'), '[memory]\ninject = "minimal"\n');
      const current = files();
      assert.ok(current.length > before.length, agent + ' produced no integration files');
      const skillDir = { claude: '.claude', cline: '.cline', devin: '.devin', copilot: '.github', cursor: '.cursor', workbuddy: '.workbuddy',
        'gemini-cli': '.gemini', grok: '.grok', trae: '.trae', qwen: '.qwen', kiro: '.kiro', windsurf: '.windsurf' }[agent];
      const scope = args.includes('--global') ? home : cwd;
      if (skillDir) {
        const skills = join(scope, skillDir, 'skills');
        const names = readdirSync(skills).filter(name => existsSync(join(skills, name, 'SKILL.md')));
        assert.equal(names.length, 7, agent + ' expected seven Skills');
      }
      if (agent === 'gemini-cli') {
        const base = join(scope, '.gemini');
        const settings = JSON.parse(readFileSync(join(base, 'settings.json'), 'utf8'));
        assert.ok(settings.hooks.BeforeAgent && settings.mcpServers.memorix);
        assert.ok(!existsSync(join(base, 'extensions', 'memorix')));
      }
      const guidance = current.filter(file => /\.mdc?$/.test(file)).map(file => {
        const text = readFileSync(file, 'utf8');
        if (before.includes(file)) assert.ok(text.includes('# User guidance'), agent);
        assert.ok((text.match(/<!-- memorix:begin/g) ?? []).length <= 1, agent + ' duplicate rule');
        assert.doesNotMatch(text, /alwaysApply: true|trigger: always_on|pass the user's real task text/i);
        return [file, text];
      });
      if (previous) assert.deepEqual(guidance, previous, agent + ' changed guidance on reinstall');
      previous = guidance;
    }
    console.log(agent, 'setup and repeat setup passed');
  }
} finally {
  rmSync(sandbox, {recursive:true, force:true, maxRetries:3});
}
