// One active status per station and transport. Raw telemetry stays outside the SDK.
import { createMemoryClient } from '#memory-sdk';

let input = '';
for await (const chunk of process.stdin) input += chunk;
const {device, environment, source, state} = JSON.parse(input);
const client = await createMemoryClient({deviceId:device, environmentId:environment,
  dataDir:process.argv[2], silent:true});
try {
  const topicKey = 'edge/status/v1/' + source;
  const old = (await client.getAll()).find(o=>o.topicKey===topicKey && o.status==='active');
  const previous = old && JSON.parse(old.facts[0]);
  // Carry only the last boot fingerprint over a gap. Never carry a measurement.
  const boot = state.boot ?? previous?.boot ?? null;
  const body = JSON.stringify({...state,boot});
  const changed = old?.facts[0] !== body;
  const reboot = Boolean(previous?.boot && state.boot && previous.boot!==state.boot);
  let id = old?.id;
  if (changed) {
    const status = state.link === 'online'
      ? 'Storage ' + state.storage + ', clock ' + state.clock + '.'
      : 'No current measurements. Check the connection before using this station.';
    const saved = await client.store({topicKey, entityName:'edge-'+device,
      type:'discovery',source:'manual',title:'Station status via '+source,
      narrative:'Last check via '+source+': '+state.link+'. '+status+
        (reboot?' Boot changed. Recheck the clock anchor.':''),
      facts:[body]});
    id = saved.observation.id;
  }
  process.stdout.write(JSON.stringify({id,changed,reboot,previousLink:previous?.link ?? null}));
} finally { await client.close(); }
