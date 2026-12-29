import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {visualMemory} from '../../clients/edge_capture/visual.mjs';

const dir = await mkdtemp(join(tmpdir(),'visual-sdk-'));
const id = n => n.toString(16).padStart(64,'0');
const sketch = 'deadbeef'.repeat(8);
const submit = (source, groups) => visualMemory(dir,{
  operation:'record',device:'station3',environment:'lab',source:id(source),detector:id(2),groups,
});
const read = (groups, sketches) => visualMemory(dir,{
  operation:'recall',device:'station3',environment:'lab',detector:id(2),groups,sketches,
});
try {
  const item = [id(3),2,true,sketch];
  const first = await submit(1,[item]);
  assert.ok(first.inserted);
  assert.deepEqual(await submit(1,[item]),{id:first.id,inserted:false});
  await assert.rejects(submit(1,[[id(3),4,true,sketch]]),/Changed/);
  await assert.rejects(submit(2,[[id(3),2,false,'image.jpg']]),/Invalid/);
  const [match,flat,disagree]=await read([id(7),id(8),id(9)],[sketch,'0'.repeat(64),sketch.slice(0,32)+'0'.repeat(32)]);
  assert.equal(disagree,null);
  assert.ok(match.verify && match.sourceId===first.id && !('count' in match));
  assert.equal(flat,null);
  await submit(2,[[id(4),1,false,sketch]]);
  assert.deepEqual(await read([id(7)],[sketch]),[null]);
  await submit(3,[[id(3),3,true,sketch]]);
  assert.deepEqual(await read([id(3)]),[{conflict:true}]);
  const a = 'ababababffffffff'.repeat(16), b = '53535353ffffffff'.repeat(16);
  const pair = 'o2:'+a+b;
  const near = (...xs) => read(xs.map(()=>id(99)),xs);
  await submit(4,[[id(5),4,false,pair]]);
  const [exact,dim,wrongEnd,blank] = await near(pair,'o2:'+'0'.repeat(8)+a.slice(8)+b,
    'o2:'+a+a,'o2:'+a+'0'.repeat(256));
  assert.equal(exact.candidate,id(5));
  assert.deepEqual(Object.keys(dim).sort(),['candidate','distance','sourceId','verify']);
  assert.equal(dim.distance,36);
  assert.equal(wrongEnd,null);
  assert.equal(blank,null);
  // Same 32 flips. A single straight shadow and scattered changes must
  // not be treated alike, even with identical aggregate Hamming distance.
  const flip = masks => masks.map(mask =>
    ((0xabababab ^ mask)>>>0).toString(16).padStart(8,'0')+'ffffffff').join('');
  const band = flip([0x55,0x55,0x55,0x55,...Array(4).fill(0x55000000),...Array(8).fill(0)]);
  const scattered = flip(Array(8).fill([0x55000000,0]).flat());
  const [shadow,unrelated]=await near('o2:'+band+b,'o2:'+scattered+b);
  assert.equal(shadow.candidate,id(5));
  assert.equal(unrelated,null);
  await assert.rejects(near(pair+'0'),/Invalid/);
  // A well separated pair cannot override a near-tie on only one frame.
  const other = '52535353ffffffff'+b.slice(16);
  await submit(7,[[id(10),0,false,'o2:'+b+other]]);
  assert.deepEqual(await near(pair),[null]);
  await submit(5,[[id(5),6,false,pair]]);
  assert.deepEqual(await near(pair),[null]);
  await submit(6,[[id(6),3,false,'o2:0'+pair.slice(4)]]);
  assert.deepEqual(await near(pair),[null]);
  console.log('PASS: legacy and ordinal, duplicate, changed source, invalid input, review only, low texture, ambiguity, conflict');
} finally {
  await rm(dir,{recursive:true,force:true});
}
