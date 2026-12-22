import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { indexProjectLite } from '../../src/codegraph/lite-provider.js';
import { buildTypeScriptSemanticIndex } from '../../src/codegraph/semantic-provider.js';

let root: string | undefined;

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function makeFixture(): string {
  root = join(tmpdir(), `memorix-semantic-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'tests'), { recursive: true });
  writeFileSync(join(root, 'src', 'base.ts'), [
    'export interface TokenSource { read(): string; }',
    'export class BaseAuth {',
    '  readToken(source: TokenSource) { return source.read(); }',
    '}',
  ].join('\n'));
  writeFileSync(join(root, 'src', 'auth.ts'), [
    "import { BaseAuth } from './base.js';",
    'export class AuthService extends BaseAuth {',
    '  verify(source: TokenSource) { return this.readToken(source); }',
    '}',
    'export const makeAuth = () => new AuthService();',
  ].join('\n'));
  writeFileSync(join(root, 'tests', 'auth.test.ts'), [
    "import { makeAuth } from '../src/auth.js';",
    "test('auth', () => { makeAuth(); });",
  ].join('\n'));
  return root;
}

describe('TypeScript semantic CodeGraph provider', () => {
  it('extracts nested symbols with real locations and resolves local imports', async () => {
    const projectRoot = makeFixture();
    const lite = await indexProjectLite({ projectId: 'fixture/semantic', projectRoot });
    const result = buildTypeScriptSemanticIndex({
      projectId: 'fixture/semantic',
      projectRoot,
      files: lite.files,
    });

    expect(result.parsedFiles).toBe(3);
    expect(result.parserErrors).toBe(0);
    expect(result.symbols.map(symbol => `${symbol.kind}:${symbol.qualifiedName}`)).toEqual(expect.arrayContaining([
      'interface:TokenSource',
      'class:BaseAuth',
      'method:BaseAuth::readToken',
      'class:AuthService',
      'method:AuthService::verify',
      'function:makeAuth',
    ]));
    expect(result.symbols.every(symbol => symbol.source === 'typescript-compiler')).toBe(true);
    expect(result.symbols.find(symbol => symbol.qualifiedName === 'AuthService::verify')).toMatchObject({
      startLine: 3,
      endLine: 3,
    });
    expect(result.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'imports', evidence: expect.stringContaining('./base.js'), source: 'typescript-compiler' }),
      expect.objectContaining({ type: 'calls', evidence: expect.stringContaining('resolved call') }),
      expect.objectContaining({ type: 'extends', source: 'typescript-compiler' }),
      expect.objectContaining({ type: 'tests', source: 'typescript-compiler' }),
    ]));
  });

  it('keeps exactly the edges touching either endpoint of a semantic slice', async () => {
    const projectRoot = makeFixture();
    const projectId = 'fixture/semantic';
    const { files } = await indexProjectLite({ projectId, projectRoot });
    const all = buildTypeScriptSemanticIndex({ projectId, projectRoot, files });
    for (const paths of [[], ['src/auth.ts'], ['src/base.ts'], files.map(f => f.path)]) {
      const slice = buildTypeScriptSemanticIndex({ projectId, projectRoot, files, includePaths: paths });
      const expectedSymbols = all.symbols.filter(symbol => paths.includes(symbol.path));
      const ids = new Set([
        ...expectedSymbols.map(symbol => symbol.id),
        ...files.filter(f => paths.includes(f.path)).map(f => f.id),
      ]);
      const expectedEdges = all.edges.filter(edge =>
        [edge.fromFileId, edge.toFileId, edge.fromSymbolId, edge.toSymbolId].some(id => id && ids.has(id)));
      expect(slice.symbols.map(symbol => symbol.id)).toEqual(expectedSymbols.map(symbol => symbol.id));
      expect(slice.edges.map(edge => edge.id)).toEqual(expectedEdges.map(edge => edge.id));
      if (paths.length === 1) {
        expect(slice.edges.some(edge => edge.toSymbolId && ids.has(edge.toSymbolId))).toBe(true);
        expect(slice.edges.some(edge => edge.type === 'imports')).toBe(true);
      }
    }
  });

  it('preserves all 24,000 relationships and the selected 200 in a large semantic slice', () => {
    const projectRoot = root = mkdtempSync(join(tmpdir(), 'memorix-semantic-scale-'));
    const files = Array.from({ length: 120 }, (_, i) => {
      const path = 'unit' + i + '.ts';
      const lines = ['export function base(x:number) {return x + 1}'];
      for (let j = 0; j < 100; j++) lines.push('export function fn' + j + '(x:number){return base(x)}');
      const text = lines.join('\n');
      writeFileSync(join(projectRoot, path), text);
      return { projectId: 'fixture', id: 'file' + i, path, language: 'typescript',
        indexedAt: new Date(0).toISOString(), contentHash: createHash('sha256').update(text).digest('hex') };
    });
    const index = (includePaths: string[]) => buildTypeScriptSemanticIndex({
      projectId: 'fixture', projectRoot, files, includePaths,
    });
    const full = index(files.map(file => file.path));
    const slice = index(['unit2.ts']);
    expect(full.symbols).toHaveLength(12_120);
    expect(full.edges).toHaveLength(24_000);
    expect(slice.symbols).toHaveLength(101);
    expect(slice.edges).toHaveLength(200);
    const ids = new Set(slice.symbols.map(symbol => symbol.id));
    expect(slice.edges.every(edge => edge.fromSymbolId && ids.has(edge.fromSymbolId)
      && edge.toSymbolId && ids.has(edge.toSymbolId))).toBe(true);
    expect(slice.edges.map(edge => edge.id)).toEqual(full.edges
      .filter(edge => edge.fromSymbolId && ids.has(edge.fromSymbolId)).map(edge => edge.id));
    if (process.env.MEMORIX_BENCH_TIMINGS === '1') {
      for (const { symbols, edges, durationMs } of [full, slice]) {
        const digest = createHash('sha256').update(JSON.stringify([symbols, edges],
          (key, value) => key === 'indexedAt' ? undefined : value)).digest('hex');
        console.log(JSON.stringify({ symbols: symbols.length, edges: edges.length, durationMs, digest }));
      }
    }
  });

  it('does not fabricate an edge for an unresolved dynamic call', async () => {
    const projectRoot = makeFixture();
    writeFileSync(join(projectRoot, 'src', 'dynamic.ts'), [
      'const name = Math.random() > 0.5 ? "missingA" : "missingB";',
      'export function invoke() { return (globalThis as any)[name](); }',
    ].join('\n'));
    const lite = await indexProjectLite({ projectId: 'fixture/dynamic', projectRoot });
    const result = buildTypeScriptSemanticIndex({
      projectId: 'fixture/dynamic',
      projectRoot,
      files: lite.files,
    });

    expect(result.symbols.map(symbol => symbol.name)).toContain('invoke');
    expect(result.edges.filter(edge => edge.type === 'calls' && edge.evidence?.includes('dynamic'))).toHaveLength(0);
    expect(result.unresolvedCalls).toBeGreaterThan(0);
  });
});
