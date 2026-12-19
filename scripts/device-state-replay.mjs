// Synthetic event-time replay against the built SDK. No devices, commands or model calls.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const at = second => new Date(Date.UTC(2025, 0, 1, 0, 0, second)).toISOString();
const base = { entityName: 'tray-7', frameId: 'map', calibrationId: 'cal-a' };
const scopes = {
  bench: ['cam-1', 'bench-a'], neighboring: ['cam-1', 'bench-b'],
  otherCamera: ['cam-2', 'bench-a'], empty: ['cam-2', 'bench-b'],
};

async function seed(clients) {
  async function frame(scope, second, location, extra = {}, outcome, until) {
    const { observation, upserted } = await clients[scope].store({
      entityName: base.entityName, type: 'discovery', title: 'Tray observation',
      narrative: 'Synthetic offline fixture', validFrom: at(second),
      validUntil: until === undefined ? undefined : at(until),
      spatialContext: { frameId: base.frameId, calibrationId: base.calibrationId,
        visible: Boolean(location), location, ...extra },
      executionOutcome: outcome,
    });
    assert.equal(upserted, false);
    return observation.id;
  }
  await frame('bench', 100, 'left');
  await frame('bench', 200, 'center');
  // Force multiple SQLite pages with old frames arriving after the move.
  for (let i = 1; i <= 65; i++) await frame('bench', i, 'left');
  assert.equal((await clients.bench.deviceState(base)).location, 'center');
  const sensor = await frame('bench', 300, 'center', { pose: { x: 1, y: 0, z: 0 } });
  const corrected = await frame('bench', 300, 'center', { pose: { x: 2, y: 0, z: 0 } },
    { status: 'human_corrected', correctedBy: 'reviewer-a' });
  await frame('bench', 299, 'left');
  await frame('bench', 400, undefined, { calibrationId: 'cal-b' });
  await frame('bench', 500, 'right', { calibrationId: 'cal-b' }, undefined, 550);
  await frame('bench', 600, 'grip', { fixtureId: 'fixture-a' },
    { status: 'failure', note: 'Incompatible parameters must stay in the source.' });
  await frame('neighboring', 200, 'bench-b-only');
  await frame('otherCamera', 200, 'camera-2-only');
  return { sensor, corrected };
}

async function verify(clients, ids) {
  const cache = {};
  for (const [key, client] of Object.entries(clients)) {
    cache[key] = (await client.getAll()).sort((a, b) => b.id - a.id);
    assert.ok(cache[key].every(row => row.projectId === client.projectId));
  }
  assert.equal((await clients.bench.get(ids.sensor)).spatialContext.pose.x, 1);
  assert.equal(await clients.neighboring.get(ids.corrected), undefined);
  assert.deepEqual(await clients.bench.deviceState({ ...base, fixtureId: 'fixture-b' }),
    { status: 'reobserve', reason: 'fixture-changed' });
  const counts = () => ({ wrongLocation: 0, falseAnswers: 0, unnecessaryRefusals: 0, correct: 0 });
  const baseline = counts();
  const deviceState = counts();
  function score(count, answer, expected) {
    if (answer === expected) count.correct++;
    else if (!expected) count.falseAnswers++;
    else if (!answer) count.unnecessaryRefusals++;
    else count.wrongLocation++;
  }
  const results = [];
  let crossScopeHits = 0;
  let recoveryReads = 0;
  async function check(name, second, expected, reason, overrides = {}, scope = 'bench') {
    const query = { ...base, ...overrides, asOf: at(second) };
    const events = cache[scope].filter(row => row.entityName === query.entityName && row.validFrom <= query.asOf);
    const last = events[0]?.spatialContext.location;
    const state = await clients[scope].deviceState(query);
    if (name === 'correction') {
      recoveryReads = events.findIndex(row => row.id === ids.corrected) + 1;
      assert.equal(state.observationId, ids.corrected);
      assert.equal(state.pose.x, 2);
      assert.equal(state.correctedBy, 'reviewer-a');
    }
    if (state.status === 'observed' && !events.some(row => row.id === state.observationId)) crossScopeHits++;
    score(baseline, last, expected);
    score(deviceState, state.location, expected);
    if (reason) assert.deepEqual(state, { status: 'reobserve', reason }, name);
    else {
      assert.equal(state.status, 'observed', name);
      assert.equal(state.location, expected, name);
    }
    results.push({ name, latestWrite: last ?? null, state: state.location ?? state.reason });
  }
  await check('history', 150, 'left');
  await check('late frames', 200, 'center');
  await check('correction', 300, 'center');
  await check('calibration', 350, undefined, 'calibration-changed', { calibrationId: 'cal-b' });
  await check('lost', 400, undefined, 'not-visible', { calibrationId: 'cal-b' });
  await check('reacquired', 500, 'right', undefined, { calibrationId: 'cal-b' });
  await check('expiry', 550, undefined, 'expired', { calibrationId: 'cal-b' });
  await check('fixture', 600, undefined, 'fixture-changed', { fixtureId: 'fixture-b' });
  await check('failed action', 600, undefined, 'unsuccessful', { fixtureId: 'fixture-a' });
  await check('neighbor', 200, 'bench-b-only', undefined, {}, 'neighboring');
  await check('camera', 200, 'camera-2-only', undefined, {}, 'otherCamera');
  await check('empty', 200, undefined, 'missing', {}, 'empty');
  assert.equal(crossScopeHits, 0);
  assert.equal(deviceState.correct, results.length);
  assert.equal(recoveryReads, 2);
  assert.equal(baseline.wrongLocation, 2);
  assert.equal(baseline.falseAnswers, 4);
  const recordedCorrections = cache.bench.filter(row => row.executionOutcome?.status === 'human_corrected').length;
  assert.equal(recordedCorrections, 1);
  return { results, baseline, deviceState, crossScopeHits, recoveryReads, recordedCorrections };
}

if (process.send) {
  const [{ dataDir, ids }] = await once(process, 'message');
  const { createMemoryClient } = await import('../dist/sdk.js');
  const clients = {};
  try {
    for (const [key, [deviceId, environmentId]] of Object.entries(scopes)) {
      clients[key] = await createMemoryClient({ dataDir, deviceId, environmentId, silent: true });
    }
    process.send(ids ? await verify(clients, ids) : await seed(clients));
  } finally {
    for (const client of Object.values(clients)) await client.close();
    process.disconnect();
  }
} else {
  const root = mkdtempSync(join(tmpdir(), 'memorix-device-'));
  const dataDir = join(root, 'data');
  async function phase(ids) {
    const child = fork(fileURLToPath(import.meta.url), [], {
      windowsHide: true, cwd: root, timeout: 60_000,
      env: { ...process.env, HOME: root, USERPROFILE: root, MEMORIX_DATA_DIR: dataDir,
        MEMORIX_EMBEDDING: 'off', __MEMORIX_HEAP: '1' },
    });
    let report;
    child.once('message', value => { report = value; });
    const closed = once(child, 'close');
    child.send({ dataDir, ids });
    assert.equal((await closed)[0], 0);
    assert.ok(report);
    return report;
  }
  try {
    const ids = await phase();
    console.log(JSON.stringify(await phase(ids), null, 2));
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  }
}
