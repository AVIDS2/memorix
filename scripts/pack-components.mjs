/** Stage release artifacts outside the tree. Never mutate workspace manifests. */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const manifest = { version: pkg.version, type: 'module', license: pkg.license,
  repository: pkg.repository, engines: pkg.engines };
const memcode = JSON.parse(readFileSync(join(root, 'packages/memcode/package.json'), 'utf8'));
const runtimeDependencies = { ...pkg.dependencies };
delete runtimeDependencies['@earendil-works/pi-tui'];
delete runtimeDependencies['brace-expansion'];
const peerDependencies = { '@memorix/runtime': pkg.version };

export function packComponents(destination) {
  const out = resolve(destination);
  mkdirSync(out, { recursive: true });
  const stage = mkdtempSync(join(tmpdir(), 'memorix-components-'));
  const tarballs = {};
  function component(name, config, sources, generated = {}) {
    const cwd = join(stage, name);
    mkdirSync(cwd);
    for (const [from, to] of Object.entries({ LICENSE: 'LICENSE', ...sources })) {
      cpSync(join(root, from), join(cwd, to), { recursive: true, filter(path) {
        const file = basename(path);
        return !/(\.map|\.pyc)$|^__pycache__$/.test(file) &&
          !(name === 'runtime' && /^(memcode(?:-runtime)?(?:\.|$)|native-memory\.)/.test(file));
      } });
    }
    for (const [file, text] of Object.entries(generated)) writeFileSync(join(cwd, file), text);
    const data = { ...manifest, name: '@memorix/' + name, ...config };
    writeFileSync(join(cwd, 'package.json'), JSON.stringify(data, null, 2) + '\n');
    const file = execFileSync(process.execPath, [process.env.npm_execpath, 'pack', '--silent',
      '--ignore-scripts', '--pack-destination', out], { cwd, encoding: 'utf8', windowsHide: true }).trim();
    tarballs[name] = join(out, file);
  }
  try {
    component('runtime', {
      description: 'Local memory runtime, SDK, MCP server and hooks',
      main: pkg.main, types: pkg.types, exports: pkg.exports, dependencies: runtimeDependencies,
      optionalDependencies: pkg.optionalDependencies, overrides: pkg.overrides,
      bin: { memorix: pkg.bin.memorix, 'memorix-hook': pkg.bin['memorix-hook'] },
    }, { dist: 'dist', assets: 'assets', plugins: 'plugins' },
    { 'README.md': '# Memorix runtime\n\nUse memorix serve for MCP or import @memorix/runtime/sdk. Install @memorix/memcode separately for the terminal agent.\n' });
    component('memcode', {
      description: memcode.description, engines: memcode.engines, license: memcode.license,
      bin: { memcode: 'cli.js' }, exports: './dist/index.js', piConfig: memcode.piConfig,
      peerDependencies, dependencies: {
        '@earendil-works/pi-tui': pkg.dependencies['@earendil-works/pi-tui'],
        'brace-expansion': pkg.dependencies['brace-expansion'], yaml: pkg.dependencies.yaml,
        zod: pkg.dependencies.zod, typebox: memcode.dependencies.typebox,
        '@silvia-odwyer/photon-node': memcode.dependencies['@silvia-odwyer/photon-node'],
      },
    }, { 'packages/PI-LICENSE': 'LICENSE', 'dist/memcode-runtime/dist': 'dist',
      'dist/memcode/index.js': 'dist/index.js', 'packages/memcode/README.md': 'README.md',
      'CHANGELOG.md': 'CHANGELOG.md', 'packages/memcode/docs': 'docs' }, {
      'cli.js': "#!/usr/bin/env node\nimport { runCli } from './dist/index.js';\nawait runCli(process.argv.slice(2));\n",
    });
    for (const [name, directory, executable] of [
      ['edge', 'edge_capture', 'capture.py'], ['robot-replay', 'robot_replay', 'replay.py'],
    ]) {
      component(name, {
        description: 'Optional Memorix ' + name + ' client for Python ' + (name === 'edge' ? '3.10+' : '3.11+'),
        imports: { '#memory-sdk': '@memorix/runtime/sdk' }, peerDependencies,
        peerDependenciesMeta: { '@memorix/runtime': { optional: true } },
        bin: { ['memorix-' + name]: 'cli.js' },
      }, { ['clients/' + directory]: 'client', ['clients/' + directory + '/README.md']: 'README.md' }, {
        'cli.js': [
          '#!/usr/bin/env node',
          "import { spawnSync } from 'node:child_process';",
          "import { fileURLToPath } from 'node:url';",
          "const file = fileURLToPath(new URL('./client/" + executable + "', import.meta.url));",
          "const cmd = process.platform === 'win32' ? 'python' : 'python3';",
          "const run = spawnSync(cmd, ['-B', file, ...process.argv.slice(2)], {stdio:'inherit', windowsHide:true});",
          'if (run.error) throw run.error;',
          'process.exitCode = run.status ?? 1;', '',
        ].join('\n'),
      });
    }
    return tarballs;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(packComponents(process.argv[2] ?? join(root, 'artifacts/components')));
}
