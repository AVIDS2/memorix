import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { automaticSetupError, enableAutomaticMemory, firstRunRecall } from '../../src/cli/commands/automatic-memory.js';
import { correctionTarget } from '../../src/memory/personal-notebook.js';
import { privacyStatus } from '../../src/cli/commands/memory-privacy.js';
import { closeAllDatabases } from '../../src/store/sqlite-db.js';
import { learnLocalPrompt, manageLocalContext, localPromptContext } from '../../src/memory/local-context.js';
import { resetBehaviorConfigCache } from '../../src/config/behavior.js';
import { installedCliVersion } from '../../src/cli/commands/agent-integrations.js';

let dir: string, root: string, home: string, other: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'memorix-ux-'));
  root = join(dir, 'checkout'); home = join(dir, 'home'); other = join(dir, 'other');
  for (const d of [root, other, join(home, '.memorix')]) mkdirSync(d, { recursive: true });
  vi.stubEnv('MEMORIX_USER_ID', 'private-owner');
});
afterEach(() => {
  closeAllDatabases();
  resetBehaviorConfigCache();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});
it('defaults only a new supported global setup to project recall and preserves existing policies', () => {
  expect(firstRunRecall(home, 'codex', true, true)).toBe(true);
  expect(firstRunRecall(home, 'workbuddy', true, true)).toBe(false);
  expect(firstRunRecall(home, 'codex', true, false)).toBe(false);
  expect(firstRunRecall(home, 'codex', false, true)).toBe(false);
  for (const file of ['config.toml','memorix.yml','config.json']) {
    const path = join(home, '.memorix', file);
    writeFileSync(path, '');
    expect(firstRunRecall(home, 'codex', true, true)).toBe(false);
    rmSync(path);
  }
});
it('protects other devices and fields even on explicit replacements', () => {
  const rows = [{ id: 1, note: 'My Lab N3 address is 192.0.2.41' }];
  expect(correctionTarget('Correction: replace the Lab N5 address', rows)).toBeUndefined();
  expect(correctionTarget('Correction: replace the Lab N3 port', rows)).toBeUndefined();
});
it('requires an actual hook and explicit checkout support', () => {
  expect(automaticSetupError('codex', true, true, true)).toBeUndefined();
  expect(automaticSetupError('claude', true, true, true)).toBeUndefined();
  expect(automaticSetupError('cursor', true, true, true)).toBeUndefined();
  expect(automaticSetupError('cursor', true, true, false)).toContain('MCP');
  expect(automaticSetupError('cursor', true, false, true)).toBeTruthy();
  expect(automaticSetupError('codex', false, true, false)).toBeTruthy();
  expect(automaticSetupError('workbuddy', true, true, false)).toBeTruthy();
  expect(automaticSetupError('codex', true, false, false)).toBeTruthy();
  expect(automaticSetupError('gemini-cli', true, true, true)).toBeTruthy();
});
it('preserves unrelated settings and only grants the selected checkout', async () => {
  const path = join(home,'.memorix','config.toml');
  writeFileSync(path, '[memory]\ninject = "minimal" # note\n[agent]\nthinking = "high"\n');
  expect(await enableAutomaticMemory(root, home)).toBe('auto');
  expect(await manageLocalContext(dir, root, 'auto', 'status')).toEqual({ enabled: false });
  await enableAutomaticMemory(root, home, dir);
  expect(readFileSync(path,'utf8')).toBe('[memory]\ninject = "auto" # note\n[agent]\nthinking = "high"\n');
  expect(await manageLocalContext(dir, other, 'auto', 'status')).toEqual({ enabled: false });
  expect(await manageLocalContext(dir, root, 'auto', 'status')).toEqual({ enabled: true });
});
it('does not override a project refusal', async () => {
  writeFileSync(join(root,'memorix.toml'), '[memory]\ninject = "silent"\n');
  expect(await enableAutomaticMemory(root, home, dir)).toBe('silent');
  expect(await manageLocalContext(dir, root, 'auto', 'status')).toEqual({ enabled: false });
});
it('checks PATH metadata without running a launcher', async () => {
  mkdirSync(join(root,'node_modules','memorix','dist','cli'),{recursive:true});
  const folder=join(root,'node_modules','memorix');
  writeFileSync(join(folder,'package.json'), JSON.stringify({ name:'memorix',version:'2.0.2' }));
  if(process.platform==='win32') writeFileSync(join(root,'memorix.cmd'),'exit /b 1');
  else {
    writeFileSync(join(folder,'dist','cli','index.js'),'throw Error()');
    (await import('node:fs')).symlinkSync(join(folder,'dist','cli','index.js'),join(root,'memorix'));
  }
  expect(await installedCliVersion(root)).toBe('2.0.2');
});
it('handles named device facts, corrections, explicit refusal, edits and deletion', async () => {
  await enableAutomaticMemory(root,home,dir);
  const ask = (q: string) => localPromptContext(dir,root,q);
  const write = (s: string) => learnLocalPrompt(dir,root,s);
  expect(await write('Lab N3 的 IP 是 192.0.2.41')).toBe(true);
  const q = 'Lab N3 的地址是什么？';
  expect(await ask(q)).toContain('192.0.2.41');
  expect(await ask('Lab N5 的地址是什么？')).toBeUndefined();
  expect(await ask('Lab N3 的端口是多少？')).toBeUndefined();
  await write('更正，Lab N3 的地址改为 192.0.2.52');
  expect(await ask(q)).toContain('192.0.2.52');
  expect(await ask(q)).not.toContain('192.0.2.41');
  expect(await ask('这次别用记忆，'+q)).toBeUndefined();
  expect(await localPromptContext(dir,other,q)).toBeUndefined();
  const state = await privacyStatus(dir,root);
  expect(state.privateNotes).toBe(1);
  expect(JSON.stringify(state)).not.toContain('192.0.2.');
  const list = await manageLocalContext(dir,root,'list') as { alias:string }[];
  const id=list[0].alias;
  await expect(manageLocalContext(dir,root,'edit',id,'password = sample')).rejects.toThrow();
  await manageLocalContext(dir,root,'edit',id,'Lab N3 的 IP 是 192.0.2.63');
  expect(await ask(q)).toContain('192.0.2.63');
  await manageLocalContext(dir,root,'forget',id);
  expect(await ask(q)).toBeUndefined();
});
