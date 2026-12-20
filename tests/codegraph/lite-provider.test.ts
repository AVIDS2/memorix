import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { indexProjectLite, refreshProjectLite } from '../../src/codegraph/lite-provider.js';
import { CodeGraphStore } from '../../src/codegraph/store.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';

let root: string | null = null;

function makeRoot(): string {
  root = join(tmpdir(), `memorix-lite-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(root, { recursive: true });
  return root;
}

afterEach(() => {
  closeAllDatabases();
  if (root) rmSync(root, { recursive: true, force: true });
  root = null;
});

describe('CodeGraph Lite provider', () => {
  it('refreshes only changed files and removes deleted files without replacing the project graph', async () => {
    const dir = makeRoot();
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'stable.ts'), 'export function stable() { return 1; }\n');
    writeFileSync(join(dir, 'src', 'changed.ts'), 'export function beforeChange() {}\n');

    const store = new CodeGraphStore();
    await store.init(dir);
    const first = await refreshProjectLite(store, { projectId: 'org/repo', projectRoot: dir });
    expect(first.changedFiles).toBe(2);
    expect(store.findSymbols('org/repo', 'beforeChange')).toHaveLength(1);

    writeFileSync(join(dir, 'src', 'changed.ts'), 'export function afterChangeWithMoreBytes() { return true; }\n');
    rmSync(join(dir, 'src', 'stable.ts'));

    const second = await refreshProjectLite(store, { projectId: 'org/repo', projectRoot: dir });
    expect(second.changedFiles).toBe(1);
    expect(second.removedFiles).toBe(1);
    expect(store.findSymbols('org/repo', 'beforeChange')).toHaveLength(0);
    expect(store.findSymbols('org/repo', 'afterChangeWithMoreBytes')).toHaveLength(1);
    expect(store.getFile('org/repo', 'src/stable.ts')).toBeNull();
  });

  it('records a semantic failure and keeps the code-state snapshot usable', async () => {
    const dir = makeRoot();
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'auth.ts'), 'export function before() { return true; }\n');

    const store = new CodeGraphStore();
    await store.init(dir);
    await refreshProjectLite(store, { projectId: 'org/repo', projectRoot: dir });

    writeFileSync(join(dir, 'src', 'auth.ts'), 'export function after() { return false; }\n');
    const failed = await refreshProjectLite(store, {
      projectId: 'org/repo',
      projectRoot: dir,
      semanticIndexer: () => { throw new Error('compiler unavailable'); },
    });

    expect(failed.semantic).toMatchObject({ state: 'failed', parserErrors: 1 });
    expect(failed.semantic?.error).toContain('compiler unavailable');
    expect(store.status('org/repo')).toMatchObject({ parserErrors: 1 });
    expect(store.status('org/repo').latestSnapshot).toBeDefined();
    expect(store.findSymbols('org/repo', 'after')).toHaveLength(1);
  });

  it('leaves the last complete graph intact if a background scan pauses during compilation', async () => {
    const dir = makeRoot();
    const store = new CodeGraphStore();
    await store.init(dir);
    const options = { projectId: 'org/repo', projectRoot: dir };
    const file = join(dir, 'feature.ts');
    writeFileSync(file, 'export function previous() { return 1; }');
    await refreshProjectLite(store, options);
    const before = store.status(options.projectId);
    const files = store.listFiles(options.projectId);
    writeFileSync(file, 'export function replacement() { return 100; }');
    writeFileSync(join(dir, 'extra.ts'), 'export const extra = true;');
    let interrupted = false;
    await expect(refreshProjectLite(store, {
      ...options,
      checkpoint: () => {
        if (!interrupted) return;
        interrupted = false;
        throw new Error('Graph refresh paused');
      },
      semanticIndexer: input => {
        interrupted = true;
        input.checkpoint!();
        throw new Error('Missed interruption');
      },
    })).rejects.toThrow(/graph refresh paused/i);
    expect(store.status(options.projectId)).toEqual(before);
    expect(store.listFiles(options.projectId)).toEqual(files);
    expect(store.findSymbols(options.projectId, 'previous')).toHaveLength(1);
    const retry = await refreshProjectLite(store, options);
    expect(retry.changedFiles).toBe(2);
    expect(store.findSymbols(options.projectId, 'replacement')).toHaveLength(1);
    expect(store.findSymbols(options.projectId, 'previous')).toHaveLength(0);
  });

  it('finishes publishing when a stop arrives after file deltas have been written', async () => {
    const dir = makeRoot();
    const store = new CodeGraphStore();
    await store.init(dir);
    const projectId = 'org/repo';
    writeFileSync(join(dir, 'feature.ts'), 'export const finish = true;');
    let stop = false;
    const apply = store.applyFileDeltas.bind(store);
    vi.spyOn(store, 'applyFileDeltas').mockImplementation((...args) => {
      apply(...args);
      stop = true;
    });
    const result = await refreshProjectLite(store, {
      projectId, projectRoot: dir,
      checkpoint: () => { if (stop) throw new Error('Too late to pause'); },
    });
    expect(stop).toBe(true);
    expect(result.semantic?.state).toBe('ready');
    expect(store.latestSnapshot(projectId)?.id).toBe(result.snapshot.id);
    expect(result.sourceReview).toBeDefined();
  });

  it('discards a scan if another refresh has already published a newer snapshot', async () => {
    const dir = makeRoot();
    const store = new CodeGraphStore();
    await store.init(dir);
    const options = { projectId: 'org/repo', projectRoot: dir };
    const file = join(dir, 'feature.ts');
    writeFileSync(file, 'export const baseline = true;');
    const first = await refreshProjectLite(store, options);
    writeFileSync(file, 'export const outdated = false;');
    await expect(refreshProjectLite(store, {
      ...options,
      semanticIndexer: () => {
        store.recordCodeStateSnapshot(first.snapshot);
        throw new Error('Compiler error in superseded scan');
      },
    })).rejects.toThrow(/snapshot changed/i);
    expect(store.listSnapshots(options.projectId)).toHaveLength(2);
    expect(store.findSymbols(options.projectId, 'baseline')).toHaveLength(1);
    expect(store.findSymbols(options.projectId, 'outdated')).toHaveLength(0);
  });

  it('reindexes local import dependents when a callee changes', async () => {
    const dir = makeRoot();
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'base.ts'), 'export function base() { return true; }\n');
    writeFileSync(join(dir, 'src', 'caller.ts'), [
      "import { base } from './base.js';",
      'export function caller() { return base(); }',
    ].join('\n'));

    const store = new CodeGraphStore();
    await store.init(dir);
    await refreshProjectLite(store, { projectId: 'org/repo', projectRoot: dir });
    const firstSymbols = new Map(store.listSymbols('org/repo').map(symbol => [symbol.id, symbol.name]));
    expect(store.listEdges('org/repo').some(edge => edge.type === 'calls'
      && firstSymbols.get(edge.fromSymbolId ?? '') === 'caller'
      && firstSymbols.get(edge.toSymbolId ?? '') === 'base')).toBe(true);

    writeFileSync(join(dir, 'src', 'base.ts'), 'export function renamedBase() { return false; }\n');
    await refreshProjectLite(store, { projectId: 'org/repo', projectRoot: dir });
    const secondSymbols = new Map(store.listSymbols('org/repo').map(symbol => [symbol.id, symbol.name]));
    expect(store.listEdges('org/repo').some(edge => edge.type === 'calls'
      && secondSymbols.get(edge.fromSymbolId ?? '') === 'caller')).toBe(false);
    expect(store.listSymbols('org/repo').map(symbol => symbol.name)).toContain('renamedBase');
  });

  it('indexes TS files, imports, exports, and top-level symbols', async () => {
    const dir = makeRoot();
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'auth.ts'), [
      "import { verifyJwt } from './jwt';",
      'export function authMiddleware(req: Request) {',
      '  return verifyJwt(req);',
      '}',
      'export class AuthService {}',
      'export type AuthResult = { ok: boolean };',
    ].join('\n'));
    writeFileSync(join(dir, 'src', 'jwt.ts'), 'export const verifyJwt = () => true;\n');
    mkdirSync(join(dir, 'dist'), { recursive: true });
    writeFileSync(join(dir, 'dist', 'ignored.ts'), 'export function ignored() {}\n');

    const result = await indexProjectLite({ projectId: 'org/repo', projectRoot: dir, exclude: ['dist/**'] });

    expect(result.files.map((f) => f.path).sort()).toEqual(['src/auth.ts', 'src/jwt.ts']);
    expect(result.symbols.map((s) => s.name)).toEqual(expect.arrayContaining(['authMiddleware', 'AuthService', 'AuthResult', 'verifyJwt']));
    expect(result.edges.some((e) => e.type === 'imports' && e.evidence?.includes('./jwt'))).toBe(true);
  });

  it('rebinds a local import when its target disappears and later returns', async () => {
    const dir = makeRoot();
    mkdirSync(join(dir, 'src'), { recursive: true });
    const authPath = join(dir, 'src', 'auth.ts');
    const jwtPath = join(dir, 'src', 'jwt.ts');
    writeFileSync(authPath, "import { verifyJwt } from './jwt.js';\nexport const auth = verifyJwt;\n");
    writeFileSync(jwtPath, 'export const verifyJwt = () => true;\n');

    const store = new CodeGraphStore();
    await store.init(dir);
    await refreshProjectLite(store, { projectId: 'org/repo', projectRoot: dir });
    const jwtId = store.getFile('org/repo', 'src/jwt.ts')?.id;
    expect(store.listEdges('org/repo')).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'imports', toFileId: jwtId }),
    ]));

    rmSync(jwtPath);
    await refreshProjectLite(store, { projectId: 'org/repo', projectRoot: dir });
    expect(store.listEdges('org/repo')).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'imports', evidence: expect.stringContaining('./jwt.js') }),
    ]));
    expect(store.listEdges('org/repo').find(edge => edge.type === 'imports' && edge.evidence?.includes('./jwt.js'))?.toFileId).toBeUndefined();

    writeFileSync(jwtPath, 'export const verifyJwt = () => false;\n');
    await refreshProjectLite(store, { projectId: 'org/repo', projectRoot: dir });
    expect(store.listEdges('org/repo')).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'imports', toFileId: store.getFile('org/repo', 'src/jwt.ts')?.id }),
    ]));
    expect(store.listEdges('org/repo').find(edge => edge.type === 'imports' && edge.evidence?.includes('./jwt.js'))?.source)
      .toBe('typescript-compiler');
  });

  it('indexes common non-TS languages with file-level nodes and top-level symbols', async () => {
    const dir = makeRoot();
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'worker.py'), [
      'import os',
      'class Worker:',
      '    pass',
      'def run_job(name):',
      '    return name',
    ].join('\n'));
    writeFileSync(join(dir, 'src', 'server.go'), [
      'package main',
      'import "net/http"',
      'type Server struct {}',
      'func HandleRequest() {}',
    ].join('\n'));
    writeFileSync(join(dir, 'src', 'engine.rs'), [
      'use std::sync::Arc;',
      'pub struct Engine;',
      'pub enum Mode { Fast }',
      'pub fn run_engine() {}',
    ].join('\n'));
    writeFileSync(join(dir, 'src', 'PaymentService.java'), [
      'import java.util.List;',
      'public class PaymentService {',
      '  public void charge() {}',
      '}',
    ].join('\n'));
    writeFileSync(join(dir, 'src', 'AccountService.cs'), [
      'using System;',
      'public class AccountService {',
      '  public void Login() {}',
      '}',
    ].join('\n'));
    writeFileSync(join(dir, 'src', 'native.cpp'), [
      '#include <string>',
      'class NativeWorker {};',
      'void runNative() {}',
    ].join('\n'));
    writeFileSync(join(dir, 'README.md'), '# not indexed as code\n');

    const result = await indexProjectLite({ projectId: 'org/repo', projectRoot: dir });

    expect(result.files.map(file => file.path).sort()).toEqual([
      'src/AccountService.cs',
      'src/PaymentService.java',
      'src/engine.rs',
      'src/native.cpp',
      'src/server.go',
      'src/worker.py',
    ]);
    expect(result.files.map(file => file.language)).toEqual(expect.arrayContaining([
      'python',
      'go',
      'rust',
      'java',
      'csharp',
      'cpp',
    ]));
    expect(result.symbols.map(symbol => `${symbol.kind}:${symbol.name}`)).toEqual(expect.arrayContaining([
      'class:Worker',
      'function:run_job',
      'type:Server',
      'function:HandleRequest',
      'class:Engine',
      'type:Mode',
      'function:run_engine',
      'class:PaymentService',
      'method:charge',
      'class:AccountService',
      'method:Login',
      'class:NativeWorker',
      'function:runNative',
    ]));
    expect(result.edges.map(edge => edge.evidence)).toEqual(expect.arrayContaining([
      'os',
      'net/http',
      'std::sync::Arc',
      'java.util.List',
      'System',
      'string',
    ]));
  });

  it('preserves Ruby namespace and method punctuation in symbol names', async () => {
    const dir = makeRoot();
    mkdirSync(join(dir, 'lib'), { recursive: true });
    writeFileSync(join(dir, 'lib', 'record.rb'), [
      'class Foo::Bar',
      'end',
      'def save!',
      'end',
      'def valid?',
      'end',
      'def name=',
      'end',
    ].join('\n'));

    const result = await indexProjectLite({ projectId: 'org/repo', projectRoot: dir });

    expect(result.symbols.map(symbol => symbol.name)).toEqual(expect.arrayContaining([
      'Foo::Bar',
      'save!',
      'valid?',
      'name=',
    ]));
  });

  it('skips common generated output directories by default', async () => {
    const dir = makeRoot();
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'main.ts'), 'export function main() {}\n');

    for (const generatedDir of [
      'dist', 'build', 'coverage', '.next', '.turbo', 'node_modules', '.git', '.tmp', '.worktrees',
      'vendor', '.venv', 'venv', '.tox', 'target', '.gradle', '.mvn', 'obj', 'Pods', 'DerivedData',
    ]) {
      mkdirSync(join(dir, generatedDir), { recursive: true });
      writeFileSync(join(dir, generatedDir, 'generated.ts'), 'export function generated() {}\n');
    }
    mkdirSync(join(dir, '.claude', 'worktrees', 'release-smoke'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'worktrees', 'release-smoke', 'generated.ts'), 'export function generated() {}\n');

    const result = await indexProjectLite({ projectId: 'org/repo', projectRoot: dir });

    expect(result.files.map(file => file.path)).toEqual(['src/main.ts']);
    expect(result.symbols.map(symbol => symbol.name)).toEqual(['main']);
  });

  it('extends default excludes with user CodeGraph exclude patterns', async () => {
    const dir = makeRoot();
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'vendor'), { recursive: true });
    mkdirSync(join(dir, 'packages', 'app', 'generated'), { recursive: true });
    mkdirSync(join(dir, 'dist'), { recursive: true });
    writeFileSync(join(dir, 'src', 'main.ts'), 'export function main() {}\n');
    writeFileSync(join(dir, 'vendor', 'vendored.ts'), 'export function vendored() {}\n');
    writeFileSync(join(dir, 'packages', 'app', 'generated', 'schema.ts'), 'export function generatedSchema() {}\n');
    writeFileSync(join(dir, 'dist', 'generated.ts'), 'export function generated() {}\n');

    const result = await indexProjectLite({
      projectId: 'org/repo',
      projectRoot: dir,
      exclude: ['vendor/**', '**/generated/**'],
    });

    expect(result.files.map(file => file.path)).toEqual(['src/main.ts']);
    expect(result.symbols.map(symbol => symbol.name)).toEqual(['main']);
  });

  it('skips oversized source files instead of parsing unbounded generated content', async () => {
    const dir = makeRoot();
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'small.ts'), 'export function small() {}\n');
    writeFileSync(join(dir, 'src', 'large.ts'), `export const payload = '${'x'.repeat(4_096)}';\n`);

    const result = await indexProjectLite({
      projectId: 'org/repo',
      projectRoot: dir,
      maxFileBytes: 1_024,
    });

    expect(result.files.map(file => file.path)).toEqual(['src/small.ts']);
    expect(result.skippedOversizedFiles).toBe(1);
  });

  it('removes an existing graph entry when a source file grows beyond the safety limit', async () => {
    const dir = makeRoot();
    mkdirSync(join(dir, 'src'), { recursive: true });
    const file = join(dir, 'src', 'worker.ts');
    writeFileSync(file, 'export function worker() {}\n');

    const store = new CodeGraphStore();
    await store.init(dir);
    await refreshProjectLite(store, {
      projectId: 'org/repo',
      projectRoot: dir,
      maxFileBytes: 1_024,
    });
    expect(store.getFile('org/repo', 'src/worker.ts')).not.toBeNull();

    writeFileSync(file, `export const generated = '${'x'.repeat(4_096)}';\n`);
    const refresh = await refreshProjectLite(store, {
      projectId: 'org/repo',
      projectRoot: dir,
      maxFileBytes: 1_024,
    });

    expect(refresh.skippedOversizedFiles).toBe(1);
    expect(refresh.removedFiles).toBe(1);
    expect(store.getFile('org/repo', 'src/worker.ts')).toBeNull();
  });

  it('skips Python virtualenv directories detected by their pyvenv.cfg marker', async () => {
    const dir = makeRoot();
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'app.py'), 'def real_app_symbol():\n    return 1\n');

    // A PEP 405 virtualenv with a non-default name: `isCodeGraphExcludedPath`
    // does not match `.venv-leann`, but the `pyvenv.cfg` marker must.
    const venv = join(dir, '.venv-leann', 'lib', 'python3.13', 'site-packages');
    mkdirSync(venv, { recursive: true });
    writeFileSync(join(dir, '.venv-leann', 'pyvenv.cfg'), 'home = /usr/bin\nversion = 3.13.0\n');
    writeFileSync(join(venv, 'vendored.py'), 'def vendored_site_packages_symbol():\n    return 2\n');

    const store = new CodeGraphStore();
    await store.init(dir);
    const result = await refreshProjectLite(store, { projectId: 'org/repo', projectRoot: dir });

    expect(result.scannedFiles).toBe(1);
    expect(store.findSymbols('org/repo', 'real_app_symbol')).toHaveLength(1);
    expect(store.findSymbols('org/repo', 'vendored_site_packages_symbol')).toHaveLength(0);
  });

  it('continues indexing when a discovered file cannot be read', async () => {
    vi.resetModules();
    vi.doMock('node:fs', () => ({
      readdirSync: vi.fn((dir: string) => {
        if (dir.endsWith('repo')) {
          return [{ name: 'src', isDirectory: () => true, isFile: () => false }];
        }
        return [
          { name: 'stable.ts', isDirectory: () => false, isFile: () => true },
          { name: 'vanishing.ts', isDirectory: () => false, isFile: () => true },
        ];
      }),
      readFileSync: vi.fn((file: string) => {
        if (file.endsWith('vanishing.ts')) {
          throw Object.assign(new Error('file disappeared'), { code: 'ENOENT' });
        }
        return 'export function stable() {}\n';
      }),
      statSync: vi.fn(() => ({ mtimeMs: 42, size: 28 })),
      existsSync: vi.fn(() => false),
    }));

    const { indexProjectLite: mockedIndexProjectLite } = await import('../../src/codegraph/lite-provider.js');
    const result = await mockedIndexProjectLite({ projectId: 'org/repo', projectRoot: join(tmpdir(), 'repo') });

    expect(result.files.map(file => file.path)).toEqual(['src/stable.ts']);
    expect(result.symbols.map(symbol => symbol.name)).toEqual(['stable']);
    expect(result.unreadableFiles).toBe(1);
    vi.doUnmock('node:fs');
    vi.resetModules();
  });
});
