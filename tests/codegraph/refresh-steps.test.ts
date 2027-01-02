import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { refreshProjectLite } from '../../src/codegraph/lite-provider.js';
import { CodeGraphStore } from '../../src/codegraph/store.js';
import { closeAllDatabases, getDatabase } from '../../src/store/sqlite-db.js';

const projectId = 'fixture/refresh-steps';
let base: string;
let root: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'memorix-refresh-steps-'));
  root = join(base, 'project');
  mkdirSync(join(root, 'generated'), { recursive: true });
  writeFileSync(join(root, 'callee.ts'), 'export function callee() { return 1; }\n');
  writeFileSync(join(root, 'caller.ts'), "import { callee } from './callee';\nexport function caller() { return callee(); }\n");
});

afterEach(() => {
  vi.restoreAllMocks();
  closeAllDatabases();
  rmSync(base, { recursive: true, force: true });
});

async function openStore(name: string) {
  const dataDir = join(base, name);
  const store = new CodeGraphStore();
  await store.init(dataDir);
  return { store, db: getDatabase(dataDir), commit: vi.spyOn(store as any, 'commitRefreshStep') };
}

/** Enough rows that the refresh cannot be published in one step. */
function writeGeneratedFiles(version: number) {
  for (let file = 0; file < 20; file++) {
    const body = Array.from({ length: 250 }, (_, index) => `def f${file}_${index}_v${version}():\n    return ${index}\n`);
    writeFileSync(join(root, 'generated', `m${file}.py`), body.join(''));
  }
}

const refresh = (store: CodeGraphStore) => refreshProjectLite(store, { projectId, projectRoot: root });
const names = (store: CodeGraphStore) => store.listSymbols(projectId).map(symbol => symbol.name).sort();
const calls = (store: CodeGraphStore) => store.listEdges(projectId).filter(edge => edge.type === 'calls').length;

describe('CodeGraph refresh steps', () => {
  it('finds the edges of a file or symbol through an index', async () => {
    const { db } = await openStore('data');
    for (const endpoint of ['fromFileId', 'toFileId', 'fromSymbolId', 'toSymbolId']) {
      const plan = db.prepare(`EXPLAIN QUERY PLAN DELETE FROM code_edges WHERE projectId = ? AND ${endpoint} = ?`).all('p', 'x');
      expect(plan[0].detail).toContain(`(projectId=? AND ${endpoint}=?)`);
    }
  });

  it('publishes an ordinary edit in one transaction and leaves unchanged rows alone', async () => {
    const { store, db, commit } = await openStore('data');
    await refresh(store);
    commit.mockClear();
    db.exec("CREATE TEMP TABLE writes (id TEXT); CREATE TEMP TRIGGER t AFTER UPDATE ON code_symbols BEGIN INSERT INTO writes VALUES (new.id); END");
    writeFileSync(join(root, 'other.py'), 'def added():\n    return 1\n');
    const { snapshot } = await refresh(store);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(db.prepare('SELECT COUNT(*) AS count FROM writes').get().count).toBe(0);
    expect(store.listSymbols(projectId).every(symbol => symbol.snapshotId === snapshot.id)).toBe(true);
    expect(store.listEdges(projectId).every(edge => edge.snapshotId === snapshot.id)).toBe(true);
  });

  // 1: marked incomplete, 2: file removed, 5: some files replaced, 23-24: compiler facts cleared or partly written.
  it.each([1, 2, 5, 23, 24])('finishes a large refresh that stopped after step %i', async (completedSteps) => {
    writeGeneratedFiles(1);
    const { store, commit } = await openStore('data');
    await refresh(store);
    // Every publish call becomes its own step, so each phase can be interrupted.
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock += 1_000);
    writeGeneratedFiles(2);
    rmSync(join(root, 'generated', 'm0.py'));
    writeFileSync(join(root, 'callee.ts'), 'export function other() {}\nexport function callee() { return 2; }\n');
    const original = (CodeGraphStore.prototype as any).commitRefreshStep;
    let steps = 0;
    commit.mockImplementation((...args: any[]) => {
      if (steps++ >= completedSteps) throw new Error('stopped');
      return original.apply(store, args);
    });
    await expect(refresh(store)).rejects.toThrow('stopped');
    expect(store.latestSnapshot(projectId)?.completeness.removalScanDeferred).toBe(true);

    commit.mockImplementation((...args: any[]) => original.apply(store, args));
    const { snapshot } = await refresh(store);
    expect(snapshot.completeness.removalScanDeferred).toBe(false);
    const { store: fresh } = await openStore('fresh');
    await refresh(fresh);
    expect(names(store)).toEqual(names(fresh));
    expect(calls(store)).toBe(calls(fresh));
    expect(store.listFiles(projectId).every(file => file.mtimeMs !== undefined)).toBe(true);
  });

  it('stops a large refresh when another one has written to the graph', async () => {
    writeGeneratedFiles(1);
    const { store, commit } = await openStore('data');
    await refresh(store);
    writeGeneratedFiles(2);
    const original = (CodeGraphStore.prototype as any).commitRefreshStep;
    let steps = 0;
    commit.mockImplementation((...args: any[]) => {
      if (++steps === 2) original.call(store, projectId, store.readRefreshBase(projectId), () => undefined);
      return original.apply(store, args);
    });
    await expect(refresh(store)).rejects.toThrow(/snapshot changed/i);
    expect(steps).toBe(2);
  });

  it('does not report a failed write as a compiler failure', async () => {
    const { store } = await openStore('data');
    await refresh(store);
    writeFileSync(join(root, 'callee.ts'), 'export function renamed() { return 1; }\n');
    vi.spyOn(store, 'replaceSemanticSlice').mockImplementation(() => { throw new Error('disk full'); });
    await expect(refresh(store)).rejects.toThrow('disk full');
    expect(names(store)).toContain('callee');
    expect(store.listFiles(projectId).every(file => !file.parserError)).toBe(true);
  });
});
