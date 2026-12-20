// Child of continuity-handoff-smoke --graph-policy. Compare identical synthetic inputs
// in independent processes. The whole-project control deliberately skips policy checks.
import assert from 'node:assert/strict';
import { modules } from '../dist/native-memory.js';

const [mode, projectId, query] = process.argv.slice(2);
const dataDir = process.env.MEMORIX_DATA_DIR;
assert.ok(dataDir && projectId && query && ['whole', 'paged'].includes(mode));
const { readProjectGraphContext } = await modules['memory/project-graph-context.js']();
const { buildGraphContextPacket } = await modules['memory/graph-context.js']();
const { initObservations, getAllObservations } = await modules['memory/observations.js']();
const { getObservationStore } = await modules['store/obs-store.js']();
await initObservations(dataDir);
assert.equal(getAllObservations().length, 0);
const options = { query, projectId, limit: 1 };
const start = performance.now();
const packet = mode === 'paged'
  ? await readProjectGraphContext({ ...options, dataDir, rootPath: process.cwd() })
  : buildGraphContextPacket(await getObservationStore().loadByProject(projectId), options);
const elapsedMs = performance.now() - start;
assert.equal(getAllObservations().length, 0);
console.log(JSON.stringify({ mode, elapsedMs, peakKiB: process.resourceUsage().maxRSS,
  audited: packet.audit.summary.total, ids: packet.memories.map(item => item.id) }));
