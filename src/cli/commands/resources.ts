import { defineCommand } from 'citty';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { sharedHostStats } from '../stdio-share.js';
import { resourcePolicy } from '../../config/resources.js';
import { diskUsage, retiredLog, staleRuns, treeBytes } from '../../runtime/resource-files.js';

function installed(name: string) {
  try { createRequire(import.meta.url).resolve(name); return true; }
  catch { return false; }
}
const mib = (bytes: number) => (bytes / 1048576).toFixed(1) + ' MiB';

export default defineCommand({
  meta: { name: 'resources', description: 'Inspect storage and shared MCP memory without opening the database' },
  args: {
    json: { type: 'boolean', description: 'Machine-readable report' },
    clean: { type: 'boolean', description: 'Remove expired managed logs and marked abandoned test runs only' },
    'dry-run': { type: 'boolean', description: 'Preview only, including when combined with --clean' },
    installation: { type: 'boolean', description: 'Also measure files inside the installed package' },
  },
  async run({ args }) {
    const home = homedir();
    const dir = process.env.MEMORIX_DATA_DIR || join(home, '.memorix', 'data');
    const policy = resourcePolicy();
    const clean = Boolean(args.clean && !args['dry-run']);
    const host = await sharedHostStats();
    const retired = retiredLog(home, clean);
    const temp = process.env.MEMORIX_TEST_TMPDIR;
    const tests = temp ? staleRuns(temp, clean) : undefined;
    const disk = diskUsage(home, dir);
    const index = await treeBytes(join(dir, 'semantic-index'));
    const installation = args.installation ? await treeBytes(fileURLToPath(new URL('../../', import.meta.url))) : undefined;
    const extensions = {
      lanceDB: installed('@lancedb/lancedb'), transformers: installed('@huggingface/transformers'),
      fastembed: installed('fastembed'),
    };
    const report = { policy, host, disk, index, installation, extensions, cleanup: { clean, retired, tests } };
    if (args.json) { console.log(JSON.stringify(report)); return; }
    console.log('Memorix resources · ' + policy.profile + ' · vector cache per provider ' + mib(policy.cacheBytes));
    console.log(host.status === 'connected' && host.rssBytes !== undefined
      ? 'Shared host ' + host.pid + ' · ' + host.clients + ' clients · ' + mib(host.rssBytes) + ' RSS · ' + mib(host.heapBytes!) + ' JS heap'
      : 'Shared host · ' + host.status);
    if (host.status === 'connected' && host.standby) console.log('Standby · released ' + host.parkedRows + ' cached rows');
    console.log('Database + WAL + SHM (protected)  ' + mib(disk.databaseBytes + disk.walBytes + disk.shmBytes));
    console.log('Semantic index                    ' + mib(index.bytes) + (index.incomplete ? ' (partial)' : ''));
    console.log('Embedding caches                  ' + mib(disk.embeddingBytes));
    console.log('Vector snapshot budget per provider ' + mib(policy.vectorDiskBytes));
    if (Math.max(disk.apiCacheBytes, disk.localCacheBytes) >= policy.vectorDiskBytes) {
      console.log('Disk budget reached. Existing vectors remain readable. Increase resources.vector_disk_mib for new snapshots.');
    }
    console.log('Background logs                   ' + mib(disk.logBytes));
    if (installation) console.log('Package files                     ' + mib(installation.bytes) + (installation.incomplete ? ' (partial)' : ''));
    console.log('Installed extensions · ' + (Object.entries(extensions).filter(([,yes]) => yes).map(([name]) => name).join(', ') || 'none'));
    console.log((clean ? 'Removed' : 'Eligible') + ' · ' + mib(retired.bytes) + ' retired logs · ' +
      (clean ? tests?.removed ?? 0 : tests?.eligible ?? 0) + ' abandoned test directories');
    if (tests?.failed) console.warn('Could not remove ' + tests.failed + ' test directories');
  },
});
