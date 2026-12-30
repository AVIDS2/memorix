import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';
import { diskUsage, ownTestRun, retiredLog, staleRuns, treeBytes } from '../../src/runtime/resource-files.js';
import { rollingLog } from '../../src/runtime/rolling-log.js';
import { IdleModel } from '../../src/embedding/idle-model.js';
import { parseTomlConfig } from '../../src/config/toml-loader.js';

const roots: string[] = [];
function lab() {
  const root = mkdtempSync(join(tmpdir(), 'resource-check-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  vi.useRealTimers();
  for (const dir of roots.splice(0)) rmSync(dir, {recursive:true,force:true});
});

describe('local resource budgets', () => {
  it('recognizes only the supported user profiles', () => {
    expect(parseTomlConfig('[resources]\nprofile = "performance"', 'test').resources?.profile).toBe('performance');
    expect(() => parseTomlConfig('[resources]\nprofile = "fake"', 'test')).toThrow(/profile/);
    for (const invalid of ['vector_disk_mib = 0','standby_seconds = -1','log_mib = 999','auto_clean = "false"']) {
      expect(() => parseTomlConfig('[resources]\n'+invalid,'test')).toThrow(/resources/);
    }
  });
  it('waits for all active requests, releases once, and reloads once', async () => {
    vi.useFakeTimers();
    const trim = vi.fn();
    const dispose = vi.fn(async () => {});
    let created = 0;
    const model = new IdleModel(async () => ++created, trim, dispose, {idleMs:10, unloadMs:30});
    let resume!: () => void;
    const wait = new Promise<void>(resolve => {resume=resolve;});
    const first = model.use(async n => {await wait; return n;});
    expect(await model.use(async n => n)).toBe(1);
    expect(await model.releaseIdle()).toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    expect(trim).not.toHaveBeenCalled();
    resume();
    expect(await first).toBe(1);
    await vi.advanceTimersByTimeAsync(11);
    expect(trim).toHaveBeenCalledOnce();
    expect(dispose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(21);
    expect(dispose).toHaveBeenCalledOnce();
    expect(await Promise.all([1,2].map(() => model.use(async n => n)))).toEqual([2,2]);
    expect(await model.releaseIdle()).toBe(true);
    expect(await model.releaseIdle()).toBe(false);
    expect(await model.use(async n => n)).toBe(3);
  });
  it('recovers from cold initialization failure without retaining a rejection', async () => {
    let attempt = 0;
    const model = new IdleModel(async () => {if (!attempt++) throw Error('cold'); return 1;},
      () => {}, async () => {}, {idleMs:10,unloadMs:0});
    await expect(model.use(async n => n)).rejects.toThrow('cold');
    expect(await model.use(async n => n)).toBe(1);
  });
  it('cleans only old owned runs after process death and never follows a junction', async () => {
    const home = lab();
    const outside = lab();
    const root = () => mkdtempSync(join(home, 'mx-test-'));
    const abandoned = root(), active = root(), unmarked = root();
    const note = join(outside, 'memorix.db');
    writeFileSync(note, 'unique user data');
    symlinkSync(outside, join(home,'mx-test-aaaaaa'), 'junction');
    ownTestRun(active);
    ownTestRun(abandoned);
    const proof = join(abandoned,'.memorix-test-owner-v1');
    const marker = JSON.parse(readFileSync(proof,'utf8'));
    writeFileSync(proof, JSON.stringify({...marker,pid:2147483646}));
    expect(staleRuns(home,true).removed).toBe(0);
    const later = Date.now()+3*86400000;
    expect(staleRuns(home,false,later).eligible).toBe(1);
    expect(existsSync(abandoned)).toBe(true);
    expect(staleRuns(home,true,later).removed).toBe(1);
    expect(existsSync(active) && existsSync(unmarked)).toBe(true);
    expect(readFileSync(note,'utf8')).toBe('unique user data');
    expect((await treeBytes(home)).bytes).toBeLessThan(300);
  });
  it('rotates logs while running, keeps the current generation and reports real cache paths', async () => {
    const home = lab(), data = lab();
    mkdirSync(join(home,'.memorix'));
    const log = join(home,'.memorix','background.log');
    const out = rollingLog(log, 12);
    out.write('first-line\n');
    out.write('second-line\n');
    out.end('third-line\n');
    await finished(out);
    expect(readFileSync(log,'utf8')).toBe('third-line\n');
    expect(readFileSync(log+'.prev','utf8')).toBe('second-line\n');
    const later = Date.now()+31*86400000;
    expect(retiredLog(home,false,later).bytes).toBe(12);
    expect(retiredLog(home,true,later).removed).toBe(true);
    writeFileSync(join(data,'memorix.db'),'must stay');
    writeFileSync(join(data,'.embedding-cache.json'),'[]');
    writeFileSync(join(data,'.embedding-api-cache.jsonl'),'1234');
    expect(diskUsage(home,data)).toMatchObject({embeddingBytes:6, databaseBytes:9, logBytes:11});
    expect(readFileSync(join(data,'memorix.db'),'utf8')).toBe('must stay');
  });
});
