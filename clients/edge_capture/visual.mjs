/** Local visual receipts and review candidates. No image or device access. */
import { createHash } from 'node:crypto';
import { createMemoryClient } from '#memory-sdk';

const hash = text => createHash('sha256').update(text).digest('hex');
const digest = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const label = x => typeof x === 'string' && /^[a-z0-9][a-z0-9-]{0,47}$/.test(x);
const prefix = 'edge/visual/v1/';
const ordinal = x => typeof x === 'string' && /^o2:[a-f0-9]{512}$/.test(x);
const sketch = x => digest(x) || ordinal(x);
const valid = group => Array.isArray(group) && (group.length === 3 || (group.length === 4 && sketch(group[3]))) &&
  digest(group[0]) && Number.isSafeInteger(group[1]) && group[1] >= 0 &&
  group[1] <= 65535 && typeof group[2] === 'boolean';

// A pair of DCT fingerprints plus an independent gradient check.
// Keep the old counts and review flag out of the response in that case.
function distance(a,b,limit=13) {
  let bits = BigInt('0x'+a) ^ BigInt('0x'+b);
  let count=0;
  while (bits && count < limit) {
    bits &= bits - 1n;
    count++;
  }
  return count;
}

function popcount(x) {
  let n = 0;
  while (x) { x &= x-1; n++; }
  return n;
}

function decode(value) {
  const words = value.slice(3).match(/.{8}/g).map(x=>parseInt(x,16));
  for (const offset of [0,32]) {
    let supports = 0;
    for (let i=offset+1; i<offset+32; i+=2) supports += popcount(words[i]);
    if (supports < 96) return null;
  }
  return {words, single:value.slice(3,259)===value.slice(259)};
}

function frameScore(q, ref, start) {
  let raw=0, strong=0;
  for (let i=start; i<start+32; i+=2) {
    const diff = q[i] ^ ref[i];
    raw += popcount(diff);
    // Prefer strong historical edges. Cap each tile's influence on this term.
    strong += Math.min(2,popcount(diff & ref[i+1]));
  }
  return {score:raw+8*strong, strong};
}

// A straight shadow changes comparisons across its boundary in one
// direction. Require the other edges to stay consistent, even for a still.
function consistentEdges(q, ref, start, frame, single) {
  if (frame.strong<=8 && !single) return true;
  const bands = [new Uint16Array(16),new Uint16Array(16)];
  let changed=0, tiles=0;
  for (let tile=0; tile<16; tile++) {
    const i = start + tile*2;
    let diff = (q[i]^ref[i]) & (q[i+1]|ref[i+1]);
    if (diff) tiles |= 1 << tile;
    while (diff) {
      const bit = Math.clz32(diff), direction = bit & 1;
      const col = (tile%4)*4 + ((bit>>1)%4);
      const row = (tile>>2)*4 + (bit>>3);
      bands[direction][direction ? row : col]++;
      changed++;
      diff ^= 1 << (31-bit);
    }
  }
  if (changed<=2) return true;
  if (changed<8) return false;
  for (const axis of bands) {
    for (let i=0; i<=13; i++) {
      if (changed-axis[i]-axis[i+1]-axis[i+2]<=1) return true;
    }
  }
  // A small opaque object can also alter a contiguous quarter of a still.
  if (single && frame.strong<=8) {
    for (let i=0; i<3; i++) for (let j=0; j<3; j++) {
      if (!(tiles & ~(0x33<<(4*i+j)))) return true;
    }
  }
  return false;
}

// Each endpoint must independently support the same window. A repeated
// still has no temporal corroboration, so require a stricter edge check.
function ordinalMatch(query, candidates) {
  const q = decode(query);
  if (!q) return null;
  let best=Infinity, next=Infinity, first=Infinity, last=Infinity, match;
  let secondFirst=Infinity, secondLast=Infinity;
  for (const [key,item] of candidates) {
    if (!ordinal(item.sketch)) continue;
    if (item.decoded === undefined) item.decoded = decode(item.sketch);
    const ref = item.decoded;
    if (!ref) continue;
    const a = frameScore(q.words,ref.words,0);
    const b = frameScore(q.words,ref.words,32);
    secondFirst = Math.min(secondFirst,Math.max(first,a.score));
    secondLast = Math.min(secondLast,Math.max(last,b.score));
    first = Math.min(first,a.score);
    last = Math.min(last,b.score);
    const d = Math.max(a.score,b.score);
    if (d < best) {
      next = best;
      best = d;
      match = {key,item,a,b};
    } else next = Math.min(next,d);
  }
  // A large aggregate margin can hide an ambiguous endpoint. A still has
  // no second observation, so its runner-up must also be 50% farther away.
  if (!match?.item.sourceId || next-best < 24 || secondFirst-first < 12 ||
      secondLast-last < 12 || (q.single && next < 1.5*best)) return null;
  const {key,item,a,b} = match;
  if (first!==a.score || last!==b.score || best>160 || q.single!==item.decoded.single ||
      !consistentEdges(q.words,item.decoded.words,0,a,q.single) ||
      !consistentEdges(q.words,item.decoded.words,32,b,q.single)) return null;
  return {candidate:key,sourceId:item.sourceId,verify:true,distance:best};
}

function nearby(query, candidates) {
  if (ordinal(query)) return ordinalMatch(query,candidates);
  const ones = distance(query.slice(0,32),'0',128);
  if (ones < 12 || ones > 116) return null;
  let best = 129, next = 129, match;
  for (const [key, item] of candidates) {
    if (!digest(item.sketch)) continue;
    const d = distance(query.slice(0,32), item.sketch.slice(0,32));
    if (d < best) {
      next = best;
      best = d;
      match = {candidate:key, sourceId:item.sourceId, verify:true, distance:d};
    } else next = Math.min(next,d);
  }
  // Conservative review boundary calibrated on the development replay only.
  if (best>4 || next-best<6 || !match.sourceId) return null;
  const gradient = candidates.get(match.candidate).sketch.slice(32);
  return distance(query.slice(32),gradient)<=6 ? match : null;
}

export async function visualMemory(dir, request) {
  const {device, environment, detector, source, groups, operation} = request;
  const writing = operation === 'record';
  if (!dir || !label(device) || !label(environment) || !digest(detector) ||
      (!writing && operation !== 'recall') || (writing && !digest(source)) ||
      !Array.isArray(groups) || !groups.length || groups.length > 512 ||
      !groups.every(writing ? valid : digest) ||
      (request.sketches !== undefined && (writing || !Array.isArray(request.sketches) ||
        request.sketches.length !== groups.length || !request.sketches.every(sketch))))
    throw Error('Invalid visual receipt');
  const client = await createMemoryClient({deviceId:device, environmentId:environment, dataDir:dir, silent:true});
  try {
    const rows = (await client.getAll()).filter(o =>
      o.status === 'active' && o.topicKey?.startsWith(prefix));
    if (writing) {
      const key = prefix + detector + '/' + source;
      const payload = JSON.stringify(groups);
      const proof = hash(key + payload);
      const old = rows.find(o => o.topicKey === key);
      if (old) {
        if (old.facts[0] !== proof || old.facts.slice(1).join('') !== payload)
          throw Error('Changed visual evidence under an existing reference');
        return {id:old.id, inserted:false};
      }
      const {observation} = await client.store({
        entityName:'visual-' + device, type:'discovery', source:'manual', topicKey:key,
        title:'Recorded visual groups ' + source.slice(0,16),
        narrative:groups.length + ' archived groups, ' + groups.filter(g=>g[2]).length +
          ' flagged for review. Prior detector output only. Verify current frames. Evidence ' + proof,
        facts:[proof, ...payload.match(/.{1,800}/g)],
      });
      return {id:observation.id, inserted:true};
    }
    const wanted = new Set(groups);
    const index = new Map();
    for (const row of rows) {
      if (!row.topicKey.startsWith(prefix + detector + '/')) continue;
      const [proof,...parts] = row.facts;
      const payload = parts.join('');
      if (hash(row.topicKey + payload) !== proof) throw Error('Damaged visual evidence');
      for (const item of JSON.parse(payload)) {
        if (!valid(item)) throw Error('Invalid stored group');
        const [signature,count,review,fingerprint] = item;
        if (!request.sketches && !wanted.has(signature)) continue;
        const prior = index.get(signature);
        if (!prior) index.set(signature, {count,review,sourceId:row.id,sketch:fingerprint});
        else if (prior.count !== count || prior.review !== review || prior.sketch !== fingerprint) {
          index.set(signature, {conflict:true, sketch:prior.sketch});
        }
      }
    }
    return groups.map((key,i) => {
      const hit = index.get(key);
      if (!hit) return request.sketches ? nearby(request.sketches[i],index) : null;
      if (hit.conflict) return {conflict:true};
      return {count:hit.count,review:hit.review,sourceId:hit.sourceId};
    });
  } finally { await client.close(); }
}
