/** Capture summaries only. A serial device never needs access to this process. */
import { createHash } from 'node:crypto';
import { createMemoryClient } from '#memory-sdk';

let text = '';
for await (const chunk of process.stdin) text += chunk;
const {metadata: m, counts, valid, status, evicted, retained_ready, digest, wall_jumps,
  resumed_ready, recorder_range_ns: range} = JSON.parse(text);
const interrupted = status === 'interrupted' && m.source === 'usb' && Boolean(m.recorder_boot);
const label = /^[a-z0-9][a-z0-9-]{0,47}$/;
if (![m.device, m.environment, m.profile, m.calibration, m.firmware].every(x =>
  typeof x === 'string' && label.test(x) && !x.endsWith('-')) ||
  !['fixture','usb'].includes(m.source) || !/^[a-f0-9]{32}$/.test(m.session) ||
  !/^[a-f0-9]{64}$/.test(digest) || (status !== 'closed' && !interrupted) || m.protocol !== 'trigger-v1') {
  throw new Error('Invalid or unfinished capture');
}
const client = await createMemoryClient({deviceId: m.device, environmentId: m.environment,
  dataDir: process.argv[2], silent: true});
try {
  const profile = [m.source, m.profile, m.firmware, m.calibration].join('/');
  const key = (interrupted ? 'edge/interrupted/v1/' : 'edge/v1/') + profile + '/' + m.session;
  const warnings = ['crc-error','discarded-bytes','invalid-lane','missing-ids','stale-or-reset',
    'clock-discontinuity','duplicate','partial-bytes','wall-rollback','disconnect','silence']
    .filter(k => counts[k] > 0);
  if (interrupted) warnings.push('interrupted');
  if (wall_jumps) warnings.push('wall-jump');
  const evidence = createHash('sha256').update(text).digest('hex');
  const active = (await client.getAll()).filter(r => r.status === 'active');
  const history = active.filter(r => r.topicKey === key || r.topicKey?.startsWith('edge/v1/' + profile + '/'));
  // This receipt describes transport recovery only. Never reuse a measurement
  // or a control command, even if the host and protocol are the same.
  const timedFault = m.source === 'usb' && m.recorder_boot && counts.disconnect &&
    range?.length === 2 && range.every(Number.isSafeInteger) && range[1] >= range[0];
  const stamp = timedFault && 'transport:' + createHash('sha256').update(m.recorder_boot).digest('hex') + ':';
  const recovered = timedFault && !interrupted && !evicted && !wall_jumps && m.recovery_version === 1 &&
    counts.disconnect === 1 && counts.reconnected === 1 && Number.isSafeInteger(resumed_ready) &&
    resumed_ready >= 2 && resumed_ready < retained_ready;
  const existing = history.find(r => r.topicKey === key);
  if (existing && !existing.facts.includes(evidence)) throw new Error('Session content changed');
  let observation = existing;
  if (!observation) {
    ({ observation } = await client.store({
      type: 'discovery', source: 'manual', entityName: 'edge-' + m.device, topicKey: key,
      title: (interrupted ? 'Interrupted sensor evidence ' : 'sensor serial recording ') + m.source + ' ' + m.session,
      narrative: valid + ' valid packets, ' + retained_ready + ' synchronized IDs retained, ' +
        evicted + ' older events evicted. Speed and range are simulated. ' +
        (warnings.length ? 'Check ' + warnings.join(', ') : 'No recorded transport anomaly.'),
      facts: [evidence, digest, profile, ...(stamp ? [stamp + range[1] + ':' + (recovered ? resumed_ready : 0)] : []),
        ...warnings.map(w => w + '=' +
        (w === 'interrupted' ? 1 : w === 'wall-jump' ? wall_jumps : counts[w]))],
    }));
  }
  const related = interrupted || m.firmware === 'unknown' || m.calibration === 'unknown' ? [] :
    history.filter(o => o.id < observation.id && warnings.some(k => o.facts.some(f => f.startsWith(k + '='))))
      .sort((a,b) => b.id - a.id).slice(0, 3).map(o => o.id);
  // A later unsuccessful attempt invalidates an older success. Use recorder
  // time instead of import order, since an offline outbox can arrive late.
  const prior = stamp && active.filter(o => o.id !== observation.id && o.facts?.includes(profile) &&
      (o.topicKey?.startsWith('edge/v1/' + profile + '/') ||
       o.topicKey?.startsWith('edge/interrupted/v1/' + profile + '/')))
    .map(o => [o.id, o.facts.find(f => f.startsWith(stamp))?.slice(stamp.length).split(':').map(Number)])
    .filter(([,r]) => r && r[0] < range[0]).sort((a,b) => b[1][0] - a[1][0])[0];
  const diagnostic = prior && prior[1][1] >= 2 ? {
    sourceId: prior[0], resumedReady: prior[1][1],
    check: 'Verify the same USB identity, discard the partial frame and check consecutive IDs after warmup.',
  } : undefined;
  process.stdout.write(JSON.stringify({scope: client.projectId, id: observation.id,
    inserted: !existing, warnings, related, diagnostic}));
} finally {
  await client.close();
}
