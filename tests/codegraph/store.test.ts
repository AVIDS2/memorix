import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CodeGraphStore } from '../../src/codegraph/store.js';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';

let dir: string | null = null;

function tempDir(): string {
  dir = mkdtempSync(join(tmpdir(), 'memorix-codegraph-store-'));
  return dir;
}

afterEach(() => {
  closeAllDatabases();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

describe('CodeGraphStore', () => {
  it('rewrites the database only when a large share of it is free', async () => {
    const store = new CodeGraphStore();
    const dataDir = tempDir();
    await store.init(dataDir);
    const db = getDatabase(dataDir);
    const freePages = () => db.pragma('freelist_count', { simple: true });
    db.exec('CREATE TABLE filler (id INTEGER PRIMARY KEY, body TEXT)');
    const insert = db.prepare('INSERT INTO filler (body) VALUES (?)');
    db.transaction(() => {
      for (let i = 0; i < 2_000; i++) insert.run('x'.repeat(4_000));
    })();

    db.exec('DELETE FROM filler WHERE id <= 20');
    const few = freePages();
    expect(few).toBeGreaterThan(0);
    store.compactStorage();
    expect(freePages()).toBe(few);

    db.exec('DELETE FROM filler WHERE id <= 1500');
    store.compactStorage();
    expect(freePages()).toBe(0);
  });

  it('upserts files, symbols, edges, and refs', async () => {
    const store = new CodeGraphStore();
    await store.init(tempDir());

    store.upsertFiles([{
      id: 'file:a',
      projectId: 'org/repo',
      path: 'src/auth.ts',
      language: 'typescript',
      contentHash: 'hash-a',
      indexedAt: '2026-06-29T00:00:00.000Z',
    }]);
    store.upsertSymbols([{
      id: 'symbol:a',
      projectId: 'org/repo',
      fileId: 'file:a',
      path: 'src/auth.ts',
      name: 'authMiddleware',
      qualifiedName: 'authMiddleware',
      kind: 'function',
      startLine: 1,
      endLine: 3,
      contentHash: 'sym-a',
      indexedAt: '2026-06-29T00:00:00.000Z',
    }]);
    store.upsertEdges([{
      id: 'edge:a',
      projectId: 'org/repo',
      fromFileId: 'file:a',
      toFileId: 'file:a',
      type: 'references',
      confidence: 1,
      indexedAt: '2026-06-29T00:00:00.000Z',
    }]);
    store.upsertObservationRefs([{
      id: 'coderef:a',
      projectId: 'org/repo',
      observationId: 42,
      fileId: 'file:a',
      symbolId: 'symbol:a',
      capturedFileHash: 'hash-a',
      capturedSymbolHash: 'sym-a',
      status: 'current',
      createdAt: '2026-06-29T00:00:00.000Z',
    }]);

    expect(store.listFiles('org/repo')).toHaveLength(1);
    expect(store.findSymbols('org/repo', 'auth')).toHaveLength(1);
    expect(store.listEdges('org/repo')).toHaveLength(1);
    expect(store.listObservationRefs('org/repo', 42)).toHaveLength(1);
    expect(store.status('org/repo')).toMatchObject({ files: 1, symbols: 1, edges: 1, refs: 1 });
  });

  it('loads exact symbol candidates and project refs in bulk', async () => {
    const store = new CodeGraphStore();
    await store.init(tempDir());
    store.upsertFiles([{
      id: 'file:a',
      projectId: 'org/repo',
      path: 'src/auth.ts',
      contentHash: 'hash-a',
      indexedAt: '2026-06-29T00:00:00.000Z',
    }]);
    store.upsertSymbols([
      {
        id: 'symbol:auth',
        projectId: 'org/repo',
        fileId: 'file:a',
        path: 'src/auth.ts',
        name: 'authMiddleware',
        qualifiedName: 'authMiddleware',
        kind: 'function',
        contentHash: 'auth-symbol-hash',
        indexedAt: '2026-06-29T00:00:00.000Z',
      },
      {
        id: 'symbol:other',
        projectId: 'org/repo',
        fileId: 'file:a',
        path: 'src/auth.ts',
        name: 'otherFunction',
        qualifiedName: 'otherFunction',
        kind: 'function',
        contentHash: 'other-symbol-hash',
        indexedAt: '2026-06-29T00:00:00.000Z',
      },
    ]);
    store.upsertObservationRefs([{
      id: 'coderef:auth',
      projectId: 'org/repo',
      observationId: 42,
      fileId: 'file:a',
      symbolId: 'symbol:auth',
      capturedFileHash: 'hash-a',
      capturedSymbolHash: 'auth-symbol-hash',
      status: 'current',
      createdAt: '2026-06-29T00:00:00.000Z',
    }]);

    expect(store.findSymbolsByNames('org/repo', ['missing', 'authMiddleware'])).toEqual([
      expect.objectContaining({ id: 'symbol:auth', name: 'authMiddleware' }),
    ]);
    expect(store.findSymbolsByNames('org/repo', [])).toEqual([]);
    expect(store.listProjectObservationRefs('org/repo')).toEqual([
      expect.objectContaining({ id: 'coderef:auth', observationId: 42 }),
    ]);
    expect(store.listReferencedSymbols('org/repo')).toEqual([
      expect.objectContaining({ id: 'symbol:auth', name: 'authMiddleware' }),
    ]);
  });

  it('does not let a high-frequency name hide an unambiguous candidate', async () => {
    const store = new CodeGraphStore();
    await store.init(tempDir());
    const crowdedFiles = Array.from({ length: 501 }, (_, index) => ({
      id: `file:crowded:${index}`,
      projectId: 'org/repo',
      path: `src/crowded-${String(index).padStart(3, '0')}.ts`,
      contentHash: `file-hash-${index}`,
      indexedAt: '2026-06-29T00:00:00.000Z',
    }));
    const targetFile = {
      id: 'file:target', projectId: 'org/repo', path: 'src/zz-target.ts', contentHash: 'target-file-hash', indexedAt: '2026-06-29T00:00:00.000Z',
    };
    store.upsertFiles([...crowdedFiles, targetFile]);
    store.upsertSymbols([
      ...crowdedFiles.map((file, index) => ({
        id: `symbol:crowded:${index}`, projectId: 'org/repo', fileId: file.id, path: file.path, name: 'crowdedName', qualifiedName: 'crowdedName', kind: 'function' as const, startLine: 1, contentHash: `crowded-hash-${index}`, indexedAt: '2026-06-29T00:00:00.000Z',
      })),
      { id: 'symbol:target', projectId: 'org/repo', fileId: targetFile.id, path: targetFile.path, name: 'targetName', qualifiedName: 'targetName', kind: 'function', startLine: 1, contentHash: 'target-hash', indexedAt: '2026-06-29T00:00:00.000Z' },
    ]);

    expect(store.findSymbolsByNames('org/repo', ['crowdedName', 'targetName'])).toEqual([
      expect.objectContaining({ id: 'symbol:target' }),
    ]);
  });

  it('replaces file rows by id', async () => {
    const store = new CodeGraphStore();
    await store.init(tempDir());

    store.upsertFiles([
      { id: 'file:a', projectId: 'org/repo', path: 'src/a.ts', contentHash: 'old', indexedAt: '2026-06-29T00:00:00.000Z' },
      { id: 'file:a', projectId: 'org/repo', path: 'src/a.ts', contentHash: 'new', indexedAt: '2026-06-29T00:01:00.000Z' },
    ]);

    expect(store.getFile('org/repo', 'src/a.ts')?.contentHash).toBe('new');
  });

  it('reconciles the current project index without leaving removed files current', async () => {
    const store = new CodeGraphStore();
    await store.init(tempDir());

    store.replaceProjectIndex('org/repo', {
      files: [
        { id: 'file:a', projectId: 'org/repo', path: 'src/a.ts', contentHash: 'hash-a', indexedAt: '2026-06-29T00:00:00.000Z' },
        { id: 'file:b', projectId: 'org/repo', path: 'src/b.ts', contentHash: 'hash-b', indexedAt: '2026-06-29T00:00:00.000Z' },
      ],
      symbols: [
        {
          id: 'symbol:a',
          projectId: 'org/repo',
          fileId: 'file:a',
          path: 'src/a.ts',
          name: 'oldFunction',
          qualifiedName: 'oldFunction',
          kind: 'function',
          contentHash: 'sym-old',
          indexedAt: '2026-06-29T00:00:00.000Z',
        },
      ],
      edges: [
        { id: 'edge:old', projectId: 'org/repo', fromFileId: 'file:a', type: 'imports', confidence: 0.7, indexedAt: '2026-06-29T00:00:00.000Z' },
      ],
    });

    store.replaceProjectIndex('org/repo', {
      files: [
        { id: 'file:b', projectId: 'org/repo', path: 'src/b.ts', contentHash: 'hash-b2', indexedAt: '2026-06-29T00:01:00.000Z' },
      ],
      symbols: [],
      edges: [],
    });

    expect(store.getFile('org/repo', 'src/a.ts')).toBeNull();
    expect(store.getFile('org/repo', 'src/b.ts')?.contentHash).toBe('hash-b2');
    expect(store.findSymbols('org/repo', 'oldFunction')).toHaveLength(0);
    expect(store.listEdges('org/repo')).toHaveLength(0);
    expect(store.status('org/repo')).toMatchObject({ files: 1, symbols: 0, edges: 0 });
  });

  it('replaces observation refs atomically for an observation', async () => {
    const store = new CodeGraphStore();
    await store.init(tempDir());

    store.replaceObservationRefs('org/repo', 42, [
      {
        id: 'coderef:old',
        projectId: 'org/repo',
        observationId: 42,
        fileId: 'file:old',
        status: 'current',
        createdAt: '2026-06-29T00:00:00.000Z',
      },
    ]);
    store.replaceObservationRefs('org/repo', 42, [
      {
        id: 'coderef:new',
        projectId: 'org/repo',
        observationId: 42,
        fileId: 'file:new',
        status: 'current',
        createdAt: '2026-06-29T00:01:00.000Z',
      },
    ]);

    expect(store.listObservationRefs('org/repo', 42)).toEqual([
      expect.objectContaining({ id: 'coderef:new', fileId: 'file:new' }),
    ]);
  });
});
