// Production stdio lifecycle probe. Only the disposable project may be written.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, readdir, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as pause } from 'node:timers/promises';
import assert from 'node:assert/strict';

const profiles = process.argv.includes('--profiles');
const fallback = process.argv.includes('--native-fallback');
if (fallback && !profiles) throw new Error('Use --native-fallback with --profiles');
const measureHeap = process.argv.includes('--heap');
const dir = await mkdtemp(path.join(tmpdir(), 'memorix-stdio-'));
const entry = path.resolve('dist/cli/index.js');
const children = [];
const count = profiles ? 4 : Number(process.argv[2] || 2);
const rounds = Number(process.argv[3] || 20);
function sample(label) {
  const pids = children.map(c => c.child.pid).join(',');
  const windows = process.platform === 'win32';
  const rows = windows
    ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-Process -Id ' + pids + ' | Sort-Object Id | ForEach-Object { "$($_.Id) $($_.PrivateMemorySize64) $($_.WorkingSet64)" }'], {windowsHide: true})
    : execFileSync('ps', ['-o', 'pid=,rss=', '-p', pids]);
  const values = rows.toString().trim().split(/\r?\n/).map(line => line.trim().split(/\s+/).map(Number));
  assert.equal(values.length, count);
  const rss = values.map(row => Math.round(row.at(-1) / (windows ? 1048576 : 1024)));
  const commit = windows ? values.map(row => Math.round(row[1] / 1048576)) : undefined;
  console.log(JSON.stringify({label, rss, commit}));
}
async function client(i, reference = false) {
  const home = path.join(dir, String(i) + (reference ? '-reference' : ''));
  await mkdir(home);
  const project = path.join(home, 'project');
  execFileSync('git', ['init', '-q', project], {windowsHide: true});
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SystemRoot|TEMP|TMP|TMPDIR|ComSpec|WINDIR)$/i.test(key)));
  Object.assign(env, { HOME: home, USERPROFILE: home, MEMORIX_DATA_DIR: path.join(home, 'data'),
    MEMORIX_AUTO_UPDATE: '0', MEMORIX_EMBEDDING: 'off', MEMORIX_LLM: 'off', MEMORIX_MODE: 'micro' });
  const profile = profiles ? ['micro','lite','team','full'][i] : 'micro';
  const args = reference ? [path.join(path.dirname(entry),'index-runtime.js'), 'serve','--mode',profile] :
    i === 1 && !profiles ? [entry] : [entry,'serve','--cwd',project,'--mode',profile];
  if (measureHeap) {
    const preload = path.join(home, 'probe.cjs');
    await writeFile(preload, `const fs = require('node:fs');
      process.on('message', () => {
        global.gc();
        fs.appendFileSync(__dirname + '/heap.jsonl', JSON.stringify(process.memoryUsage()) + '\\n');
        process.send('sample');
      });
      process.channel.unref();`);
    args.unshift('--expose-gc', '--require', preload);
  }
  const native = fallback && !reference;
  if (native) env.MEMORIX_SHARED_STDIO = path.join(home,'missing.key');
  const child = spawn(native ? path.join(path.dirname(entry),'memorix-stdio'+(process.platform==='win32'?'.exe':'')) : process.execPath,
    native ? args.slice(1) : args, { cwd: project, env, windowsHide: true, stdio: measureHeap ? ['pipe','pipe','pipe','ipc'] : 'pipe' });
  const closed = new Promise(resolve => child.once('close', code => resolve({code})));
  let log = '', n = 0;
  child.stderr.on('data', chunk => { log = (log + chunk).slice(-1500); });
  const pending = new Map();
  createInterface({input: child.stdout}).on('line', line => {
    const msg = JSON.parse(line);
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  });
  async function send(method, params = {}) {
    const id = method.startsWith('notifications/') ? undefined : ++n;
    const reply = id && new Promise(resolve => pending.set(id, resolve));
    child.stdin.write(JSON.stringify({jsonrpc:'2.0', method, params, id}) + '\n');
    if (!id) return;
    let timer;
    try {
      const msg = await Promise.race([reply, closed, new Promise(resolve => { timer = setTimeout(resolve, 30000); })]);
      assert.ok(msg?.result && !msg.result.isError, JSON.stringify(msg) + log);
      return msg.result;
    } finally { clearTimeout(timer); }
  }
  const call = (name, args) => send('tools/call', {name, arguments: args});
  children.push({child, closed, call, home, send});
  await send('initialize', {protocolVersion:'2025-11-25', capabilities:{}, clientInfo:{name:'probe', version:'1'}});
  await send('notifications/initialized');
  const tools = (await send('tools/list')).tools;
  if (native) assert.match(log,/native transport unavailable/);
  if (profile === 'micro') assert.equal(tools.length, 8);
  return tools;
}
try {
  const catalogs = await Promise.all(Array.from({length: count}, (_,i) => client(i)));
  if (profiles) {
    for (let i=0; i<count; i++) {
      const direct = await client(i,true);
      assert.deepEqual(catalogs[i], direct);
    }
    console.log('catalog parity', catalogs.map(tools => tools.length));
  } else {
  sample('listed');
  await pause(8000);
  sample('idle');
  const first = children[0];
  for (const { home } of children) {
    const files = await readdir(path.join(home, 'data')).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    assert.deepEqual(files, [], 'discovery must not open a project store');
  }
  await first.call('memorix_store', {entityName:'probe', type:'discovery', title:'Orchid relay requires copper cable', narrative:'Use the copper cable for the Orchid relay.'});
  const find = async () => {
    const r = await first.call('memorix_search', {query:'Orchid', limit:2});
    assert.match(JSON.stringify(r), /copper/i);
  };
  await find();
  sample('active');
  async function heap() {
    if (!measureHeap) return;
    const done = new Promise(resolve => first.child.once('message',resolve));
    first.child.send('gc');
    await done;
    const lines = await readFile(path.join(first.home, 'heap.jsonl'), 'utf8');
    const m = JSON.parse(lines.trim().split('\n').pop());
    console.log('post-GC bytes', m.heapUsed, 'external', m.external);
  }
  await heap();
  for (let b=1;b<=4;b++) {
    for (let j=0;j<rounds;j++) await find();
    await pause(1500);
    sample('search ' + (b*rounds));
    await heap();
  }
  }
  for (const {child} of children) child.stdin.end();
  const end = await Promise.race([Promise.all(children.map(c => c.closed)),pause(6000,null,{ref:false})]);
  assert.ok(end?.every(e=>e.code===0), 'stdio EOF did not close cleanly ' + JSON.stringify(end));
  console.log('clean exits', end.length);
} finally {
  for (const {child} of children) if (child.exitCode === null) child.kill();
  await Promise.all(children.map(c => c.closed));
  await rm(dir, {recursive:true, force:true, maxRetries:5});
}
