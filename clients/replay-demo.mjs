#!/usr/bin/env node
/** Offline preview. This launcher never imports a device driver. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const digest = value => createHash('sha256').update(value).digest('hex');
const demo = await mkdtemp(join(tmpdir(), 'memorix-replay-'));
const db = join(demo,'records');
const cwd = process.cwd();
try {
  process.chdir(demo);
  Object.assign(process.env, {
    HOME:demo, USERPROFILE:demo, MEMORIX_DATA_DIR:db,
    MEMORIX_AUDIT_FILE:join(demo, 'audit.json'), MEMORIX_EMBEDDING:'off', MEMORIX_AUTO_UPDATE:'off',
  });
  const { visualMemory } = await import('./edge_capture/visual.mjs');
  const scope = {device:'demo-camera', environment:'aisle-a', detector:digest('ordinal-v2/demo')};
  const key = digest('window-1');
  const first = 'ababababffffffff'.repeat(16);
  const last = '53535353ffffffff'.repeat(16);
  const sketch = 'o2:'+first+last;
  const changed = 'o2:00000000'+first.slice(8)+last;
  const record = (source, count) => visualMemory(db,{
    ...scope, operation:'record', source:digest(source), groups:[[key,count,false,sketch]],
  });
  const recall = async (signature, view, environment=scope.environment) =>
    (await visualMemory(db,{...scope, environment, operation:'recall',
      groups:[signature], sketches:[view]}))[0];

  console.log('Memorix  |  Offline visual replay  |  Synthetic fingerprints');
  const saved = await record('pass-1', 2);
  assert.ok(saved.inserted);
  assert.deepEqual(await record('pass-1',2), {id:saved.id, inserted:false});
  assert.equal((await recall(key,sketch)).count,2);
  console.log('1  Exact replay     Found the earlier observation once. Historical count: 2.');
  const hint = await recall(digest('window-2'), changed);
  assert.ok(hint?.verify && hint.sourceId === saved.id && !('count' in hint) && !('review' in hint));
  console.log('2  Changed view     Review the earlier scene. Current count withheld.');
  assert.equal(await recall(key,sketch,'aisle-b'),null);
  console.log('3  Different aisle  No memory crossed the environment boundary.');
  await record('pass-2', 3);
  assert.deepEqual(await recall(key,sketch), {conflict:true});
  assert.equal(await recall(digest('window-2'),changed), null);
  console.log('4  Conflict         Two observations disagree. Check the current scene.');
} finally {
  process.chdir(cwd);
  await rm(demo, {recursive:true, force:true});
}
console.log('PASS  Temporary replay data removed.');
