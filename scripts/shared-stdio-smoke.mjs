// Same eight clients, requests, profiles and project in both modes.
import { randomBytes } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { setTimeout as pause } from 'node:timers/promises';
import assert from 'node:assert/strict';

const home = await mkdtemp(path.join(tmpdir(), 'mx-clients-'));
const entry = path.resolve('dist/cli/index.js');
const project = path.join(home, 'alpha');
const second = path.join(home, 'beta');
const key = path.join(home, 'key');
const installedKey = process.argv.includes('--configured-key') ? process.env.MEMORIX_SHARED_STDIO : undefined;
if (process.argv.includes('--configured-key')) assert.ok(installedKey);
const shared = !process.argv.includes('--direct');
const native = process.argv.includes('--native');
const launcher = native ? path.resolve('dist/cli/memorix-stdio' + (process.platform==='win32'?'.exe':'')) : process.execPath;
const clients = [];
const owners = new Set();
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  /^(PATH|PATHEXT|SystemRoot|TEMP|TMP|TMPDIR|ComSpec|WINDIR|MEMORIX_SQLITE_DRIVER)$/i.test(k)));
Object.assign(env,{HOME:home, USERPROFILE:home,MEMORIX_DATA_DIR:path.join(home,'data'),
  MEMORIX_AUTO_UPDATE:'off', MEMORIX_LLM:'off', MEMORIX_EMBEDDING:'off',
  MEMORIX_SHARED_STDIO_DEBUG:'1',MEMORIX_SHARED_STDIO:shared?(installedKey??key):'off'});
// Instrument only the disposable host. NODE_OPTIONS is deliberately absent
// from normal measurements and the probe cannot be enabled in production.
const heap = process.argv.includes('--heap');
const vectors = process.argv.includes('--vectors');
if (heap) {
  const preload = path.join(home, 'probe.cjs');
  await writeFile(preload, `
    if (process.argv[1]?.endsWith('stdio-host.js')) {
      const v8 = require('node:v8');
      v8.setFlagsFromString('--expose-gc');
      const collect = require('node:vm').runInNewContext('gc');
      const fs = require('node:fs');
      const file = require('node:path').join(process.env.HOME, String(process.pid));
      setInterval(() => {
        if (!fs.existsSync(file + '.request')) return;
        fs.unlinkSync(file + '.request');
        collect(); collect();
        const {heapUsed, external} = process.memoryUsage();
        fs.writeFileSync(file + '.json', JSON.stringify({heapMiB:Math.round(heapUsed/1048576*10)/10,
          externalMiB:Math.round(external/1048576*10)/10, handles:process.getActiveResourcesInfo().length}));
      }, 50).unref();
    }`);
  env.NODE_OPTIONS = '--require="' + preload.split(path.sep).join('/') + '"';
}
if (vectors) {
  // Set the disposable host's model path and count successful native inference
  // and disposal calls. Never contact the network or log query text.
  assert.ok(process.env.MX_VEC && shared);
  env.MEMORIX_EMBEDDING = 'transformers';
  const preload = path.join(home, 'local-model.mjs');
  await writeFile(preload, `
    import { createRequire } from 'node:module';
    import { pathToFileURL } from 'node:url';
    import { appendFileSync } from 'node:fs';
    if (process.argv[1]?.endsWith('stdio-host.js')) {
      const file = createRequire(process.argv[1]).resolve('@huggingface/transformers').replace(/\\.cjs$/, '.mjs');
      const { env, FeatureExtractionPipeline } = await import(pathToFileURL(file));
      env.cacheDir = ${JSON.stringify(process.env.MX_VEC)};
      env.allowRemoteModels = false;
      env.localModelPath = env.cacheDir + '/';
      const proto = FeatureExtractionPipeline.prototype;
      for (const method of ['_call', 'dispose']) {
        const original = proto[method];
        proto[method] = async function(...args) {
          const result = await original.apply(this, args);
          appendFileSync(process.env.HOME + '/' + process.pid + '.events', method + '\\n');
          return result;
        };
      }
    }
  `);
  env.NODE_OPTIONS = ((env.NODE_OPTIONS ?? '') + ' --import=' + pathToFileURL(preload).href).trim();
}
const profiles = ['micro','lite','team','full'];
let warmHeap;
async function sample(label) {
  const hosts = [...owners].filter(alive);
  let stats;
  if (heap && hosts.length) {
    const file = path.join(home, String(hosts[0]));
    await rm(file+'.json',{force:true});
    await writeFile(file+'.request','');
    for (let i=0;i<120&&!stats;i++) {
      await pause(50);
      try { stats=JSON.parse(await readFile(file+'.json','utf8')); } catch {}
    }
    assert.ok(stats,'missing host GC sample');
    if (label==='churn-20') warmHeap=stats.heapMiB;
    // Generous noise allowance. Older global schema registries retained
    // ~4 MiB per disconnected client with this workload.
    if (warmHeap && label.startsWith('churn-')) {
      assert.ok(stats.heapMiB < warmHeap+24, 'retained heap grew after warmup: '+JSON.stringify(stats));
    }
  }
  const pids = [...clients.filter(c=>c.child.exitCode===null&&!c.child.killed).map(c=>c.child.pid),...hosts].join(',');
  const win = process.platform === 'win32';
  // Get-Process sets a failing exit status for a single vanished PID even with
  // SilentlyContinue. Collect the surviving rows and validate each PID below.
  const raw = win ? execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    '$found = Get-Process -ErrorAction SilentlyContinue -Id '+pids+'; $found | ForEach-Object { "$($_.Id) $($_.PrivateMemorySize64) $($_.WorkingSet64)" }'],{windowsHide:true})
    : execFileSync('ps',['-o','pid=,rss=','-p',pids]);
  const rows=raw.toString().trim().split(/\r?\n/).map(s=>s.trim().split(/\s+/).map(Number));
  // A retired secondary host may disappear between the PID check and sample.
  const [primary] = owners;
  for (const pid of pids.split(',').map(Number)) {
    assert.ok(rows.some(r=>r[0]===pid) || (pid!==primary && owners.has(pid) && !alive(pid)), 'missing live process '+pid);
  }
  const sum=(a,col,div=1048576)=>Math.round(a.reduce((n,row)=>n+row.at(col),0)/div);
  console.log(JSON.stringify({label, ...stats, processes:rows.length,hosts:rows.filter(r=>owners.has(r[0])).length,
    rss:sum(rows,-1,win?1048576:1024), private:win?sum(rows,1):undefined,
    hostPrivate:win?sum(rows.filter(r=>owners.has(r[0])),1):undefined}));
}
function alive(pid) { try {process.kill(pid,0);return true;}catch{return false;} }
async function client(i,root=project,overrides={}) {
  const profile=i%4;
  const child=spawn(launcher,[...(native?[]:[entry]),'serve','--cwd',root,'--mode',profiles[profile]],{env:{...env,...overrides},cwd:root,windowsHide:true});
  let log='',n=0;
  child.stderr.on('data',s=>{log=(log+s).slice(-2400);});
  const closed=new Promise(resolve=>child.once('close',code=>resolve({code})));
  const pending=new Map();
  createInterface({input:child.stdout}).on('line',line=>{
    const msg=JSON.parse(line);
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  });
  async function send(method,params={}) {
    const id=method.startsWith('notifications/')?undefined:++n;
    const reply=id&&new Promise(resolve=>pending.set(id,resolve));
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',method,params,id})+'\n');
    if (!id) return;
    let timer;
    try {
      const msg=await Promise.race([reply,closed,new Promise(resolve=>{timer=setTimeout(resolve,20000);})]);
      assert.ok(msg?.result&&!msg.result.isError,JSON.stringify(msg)+' '+log);
      return msg.result;
    }finally{clearTimeout(timer);}
  }
  const c={child,closed,send,call:(name,args)=>send('tools/call',{name,arguments:args})};
  clients.push(c);
  await send('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'client'+i,version:'1'}});
  await send('notifications/initialized');
  const tools=(await send('tools/list')).tools;
  assert.equal(tools.length,[8,21,29,48][profile]);
  if(native && shared) assert.doesNotMatch(log,/native transport unavailable/);
  if(shared){
    const pid=Number(log.match(/shared stdio pid=(\d+)/)?.[1]);
    assert.ok(pid,log);
    owners.add(pid);
  }
  return c;
}
async function stop(c){
  c.child.stdin.end();
  const exit=await Promise.race([c.closed,pause(5000,null,{ref:false})]);
  assert.equal(exit?.code,0);
}
const search=async c=>JSON.stringify(await c.call('memorix_search',{query:vectors?'Orchid relay material':'Orchid',limit:2}));
try{
  const standby = process.argv.includes('--standby');
  if (standby) {
    await mkdir(path.join(home,'.memorix'),{recursive:true});
    await writeFile(path.join(home,'.memorix','config.toml'),'[resources]\nstandby_seconds = 9\n');
  }
  await writeFile(key,randomBytes(32),{mode:0o600});
  for (const root of [project,second])execFileSync('git',['init','-q',root],{windowsHide:true});
  const peers=await Promise.all(Array.from({length:8},(_,i)=>client(i)));
  assert.equal(owners.size,shared?1:0);
  await pause(6000);
  assert.deepEqual(await readdir(env.MEMORIX_DATA_DIR).catch(e=>{if(e.code==='ENOENT')return [];throw e;}),[]);
  await sample('idle');
  if (shared) {
    const report = JSON.parse(execFileSync(process.execPath,[entry,'resources','--cwd',project,'--json'],
      { env,cwd:project,windowsHide:true,encoding:'utf8',timeout:15000 }));
    assert.equal(report.host.status,'connected',JSON.stringify(report));
    assert.equal(report.host.clients,8);
    assert.ok(owners.has(report.host.pid));
    assert.equal(report.disk.databaseBytes,0);
    console.log('read-only live host diagnostics passed');
  }
  await peers[0].call('memorix_store',{entityName:'probe',type:'discovery',title:'Orchid relay uses copper wire',narrative:'Orchid relay uses copper wire.'});
  const check=async c=>assert.match(await search(c),/copper/i);
  await Promise.all(peers.map(check));
  await pause(6500);
  await sample('active');
  if (vectors && standby) {
    const events = () => readFile(path.join(home, [...owners][0] + '.events'), 'utf8').catch(() => '');
    const until = performance.now() + 25000;
    while (!(await events()).includes('dispose') && performance.now() < until) await pause(500);
    assert.match(await events(), /_call[\s\S]*dispose/, 'expected real inference and idle model release');
    await sample('vector-standby');
    const response = await peers[0].call('memorix_search', { query: 'Orchid copper wire relay', limit: 2 });
    assert.match(JSON.stringify(response), /copper/i);
    assert.match(await events(), /dispose[\s\S]*_call/, 'expected native inference after wake');
    await Promise.all(peers.map(check));
    console.log('offline MiniLM inference, disposal and wake verified');
  } else if (shared && standby) {
    const report = () => JSON.parse(execFileSync(process.execPath,[entry,'resources','--cwd',project,'--json'],
      {env,cwd:project,windowsHide:true,encoding:'utf8',timeout:20000})).host;
    const until = performance.now()+25000;
    let asleep;
    do {
      await pause(2000);
      asleep = report();
    } while (!asleep.standby && performance.now()<until);
    assert.ok(asleep.standby && asleep.parkedRows>0,JSON.stringify(asleep));
    await sample('standby');
    const start = performance.now();
    await Promise.all(peers.map(check));
    const ms = Math.round(performance.now()-start);
    const awake = report();
    assert.equal(awake.pid, asleep.pid);
    assert.equal(awake.standby,false);
    console.log('same host woke, eight search results verified', {ms,rows:asleep.parkedRows});
  }
  await stop(peers[0]);
  await check(peers[1]);
  await peers[1].call('memorix_session_start',{projectRoot:second,agent:'scope-probe'});
  assert.doesNotMatch(await search(peers[1]),/copper/i);
  await Promise.all(peers.slice(2).map(check));
  console.log('survived first exit + independent rebind');
  if(shared){
    peers[2].child.kill();
    await peers[2].closed;
    await check(peers[3]);
    const other=await client(8,second);
    assert.equal(owners.size,2);
    assert.doesNotMatch(await search(other),/copper/i);
    await stop(other);
    const count=Number(process.env.MX_CHURN??8);
    const width=process.argv.includes('--burst')?5:1;
    for(let n=0;n<count;n+=width){
      await Promise.all(Array.from({length:Math.min(width,count-n)},async (_,i)=>{
        const c=await client(n+i);
        await check(c);
        await stop(c);
      }));
      const done=Math.min(n+width,count);
      if(done===20||done%100===0||done===count){
        await pause(600);
        await sample('churn-'+done);
      }
    }
    assert.equal(owners.size,2);
    console.log('abrupt loss, separate workspace and client churn passed');
    const isolated = await client(0,project,{MEMORIX_DATA_DIR:path.join(home,'other-data')});
    assert.equal(owners.size,3);
    assert.doesNotMatch(await search(isolated),/copper/i);
    await stop(isolated);
    await check(peers[3]);
    console.log('separate data directory passed');
  }
  if (shared && process.argv.includes('--crash')) {
    // The signed PID belongs to the unique, disposable HOME and workspace.
    const [primary] = owners;
    assert.ok(alive(primary));
    process.kill(primary);
    const drained = await Promise.race([Promise.all(peers.map(c=>c.closed)),pause(6000,null,{ref:false})]);
    assert.ok(drained, 'a relay survived host loss');
    const fresh = await client(0);
    await check(fresh);
    await stop(fresh);
    console.log('host loss, relay exit and recovery passed');
  } else {
    await Promise.all(peers.slice(1).filter(c=>!c.child.killed).map(stop));
  }
  if (shared && process.argv.includes('--poll-idle')) {
    const until = performance.now() + 6000;
    let polls = 0;
    while (performance.now() < until && [...owners].some(alive)) {
      const status = JSON.parse(execFileSync(process.execPath,[entry,'resources','--cwd',project,'--json'],
        {env,cwd:project,windowsHide:true,encoding:'utf8',timeout:15000})).host;
      if (status.status==='connected') polls++;
      await pause(200);
    }
    assert.ok(polls > 0 && ![...owners].some(alive), 'diagnostics must not postpone retirement');
    console.log('idle host exited while polled',polls);
  }
  for(let i=0;i<80&&[...owners].some(alive);i++)await pause(100);
  assert.ok(![...owners].some(alive),'shared process survived idle grace');
  console.log('all clients and hosts exited');
}finally{
  for (const c of clients) if(c.child.exitCode===null&&!c.child.killed)c.child.kill();
  await Promise.all(clients.map(c=>c.closed));
  if([...owners].some(alive))await pause(4200);
  await rm(home,{recursive:true,force:true,maxRetries:5});
}
