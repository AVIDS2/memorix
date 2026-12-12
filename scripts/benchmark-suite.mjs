#!/usr/bin/env node

/*
 * Memorix Reproducible End-to-End Benchmark Suite
 *
 * Offline, deterministic, zero-LLM benchmark covering 5 core kernel claims:
 *   1. Hot in-process lexical retrieval latency (1,000 records, P50/P95/P99)
 *   2. Bi-Temporal invalidation & time-travel accuracy (0% stale leakage)
 *   3. Resident IPC Hook dispatch vs cold-start single-process Hook latency
 *   4. Memory Autopilot Workset token compression vs raw history dump
 *   5. Auditable Markdown projection first-run vs idempotent no-op repeat
 *
 * Usage:
 *   npm run build
 *   node scripts/benchmark-suite.mjs [--json]
 */

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const emitJsonOnly = process.argv.includes('--json');

function percentile(samples, fraction) {
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
  return Number(sorted[idx].toFixed(2));
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    minMs: Number(sorted[0].toFixed(2)),
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    p99Ms: percentile(sorted, 0.99),
    maxMs: Number(sorted.at(-1).toFixed(2)),
  };
}

function uniqueToken(index) {
  let value = index;
  let suffix = '';
  do {
    suffix = String.fromCharCode(97 + (value % 26)) + suffix;
    value = Math.floor(value / 26) - 1;
  } while (value >= 0);
  return `benchkey${suffix}`;
}

async function initTempGitRepo(dir) {
  const git = spawnSync('git', ['init', '--quiet', dir], { encoding: 'utf8', windowsHide: true });
  if (git.status !== 0) throw new Error(`git init failed: ${git.stderr || git.stdout}`);
  await writeFile(path.join(dir, 'README.md'), '# Memorix Benchmark Sandbox\n', 'utf8');
  await writeFile(path.join(dir, 'src-auth.ts'), 'export function verifyToken() { return true; }\n', 'utf8');
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(port, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return true;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

function sendIpcDirect(endpoint, payloadLine) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const socket = net.createConnection(endpoint);
    const chunks = [];
    socket.on('error', reject);
    socket.on('connect', () => {
      socket.write(payloadLine, 'utf8');
    });
    socket.on('data', (chunk) => {
      chunks.push(Buffer.from(chunk));
      if (chunk.includes(0x0a)) {
        const elapsed = performance.now() - started;
        socket.destroy();
        resolve({ elapsedMs: elapsed, raw: Buffer.concat(chunks).toString('utf8').trim() });
      }
    });
    socket.on('end', () => {
      resolve({ elapsedMs: performance.now() - started, raw: Buffer.concat(chunks).toString('utf8').trim() });
    });
  });
}

async function runRetrievalAndBiTemporalBench(sandbox) {
  const projectRoot = path.join(sandbox, 'repo-retrieval');
  const dataDir = path.join(sandbox, 'data-retrieval');
  await initTempGitRepo(projectRoot);

  process.env.MEMORIX_DATA_DIR = dataDir;
  process.env.MEMORIX_EMBEDDING = 'off';

  const { createMemoryClient } = await import('../dist/sdk.js');
  const client = await createMemoryClient({ projectRoot, silent: true });

  // 1. Seed 1,000 records
  const totalRecords = 1_000;
  const seedStart = performance.now();
  for (let i = 0; i < totalRecords; i++) {
    const tok = uniqueToken(i);
    await client.store({
      entityName: `service-${i % 40}`,
      type: i % 5 === 0 ? 'decision' : 'discovery',
      title: `Kernel observation ${i}`,
      narrative: `Service ${i % 40} documented architectural note ${i} with unique marker ${tok} for benchmark testing.`,
      facts: [`service=${i % 40}`, `marker=${tok}`],
      concepts: ['benchmark', `service-${i % 40}`, tok],
      validFrom: '2026-01-01T00:00:00.000Z',
    });
  }
  const seedMs = Number((performance.now() - seedStart).toFixed(1));

  // Warmup + measure 100 specific and 100 broad queries
  for (let i = 0; i < 20; i++) {
    await client.search({ query: uniqueToken(i), quality: 'fast', limit: 10 });
  }
  const specificSamples = [];
  for (let i = 0; i < 100; i++) {
    const t0 = performance.now();
    await client.search({ query: uniqueToken((i * 7) % totalRecords), quality: 'fast', limit: 10 });
    specificSamples.push(performance.now() - t0);
  }
  const broadSamples = [];
  for (let i = 0; i < 100; i++) {
    const t0 = performance.now();
    await client.search({ query: 'architectural note benchmark', quality: 'fast', limit: 10 });
    broadSamples.push(performance.now() - t0);
  }

  // 2. Bi-Temporal accuracy benchmark: 30 evolved decision pairs
  // Half are resolved+superseded, half remain status='active' with expired validUntil
  // (the exact failure mode that status-only filters miss).
  const pairs = 30;
  const expiredIds = new Set();
  const currentIds = new Set();
  for (let i = 0; i < pairs; i++) {
    const tag = `bitemp${String(i).padStart(3, '0')}x`;
    const expireOnly = i % 2 === 1;
    const oldRec = await client.store({
      entityName: `policy-${i}`,
      type: 'decision',
      title: `Legacy cookie policy ${tag}`,
      narrative: `Deprecated session cookie approach for ${tag} before June 2026 migration.`,
      concepts: [tag, 'policy'],
      validFrom: '2026-01-01T00:00:00.000Z',
      ...(expireOnly ? { validUntil: '2026-06-01T00:00:00.000Z' } : {}),
    });
    const newRec = await client.store({
      entityName: `policy-${i}`,
      type: 'decision',
      title: `Modern bearer policy ${tag}`,
      narrative: `Current short-lived bearer token approach for ${tag} after June 2026 migration.`,
      concepts: [tag, 'policy'],
      validFrom: '2026-06-01T00:00:00.000Z',
    });
    if (!expireOnly) {
      await client.resolve([oldRec.observation.id], 'resolved', {
        supersededBy: newRec.observation.id,
        validUntil: '2026-06-01T00:00:00.000Z',
      });
    }
    expiredIds.add(oldRec.observation.id);
    currentIds.add(newRec.observation.id);
  }

  let statusOnlyLeaked = 0;
  let statusOnlyTotalHits = 0;
  let bitemporalLeaked = 0;
  let bitemporalCurrentHits = 0;
  let timeTravelRestored = 0;

  for (let i = 0; i < pairs; i++) {
    const tag = `bitemp${String(i).padStart(3, '0')}x`;
    // Baseline (status-only active filter without Bi-Temporal validity)
    const statusOnly = await client.search({
      query: tag,
      status: 'active',
      includeExpired: true,
      quality: 'fast',
      limit: 10,
    });
    statusOnlyTotalHits += statusOnly.length;
    statusOnlyLeaked += statusOnly.filter((e) => expiredIds.has(e.id)).length;

    // Memorix default Bi-Temporal retrieval (active + valid at now)
    const current = await client.search({
      query: tag,
      quality: 'fast',
      limit: 10,
    });
    bitemporalLeaked += current.filter((e) => expiredIds.has(e.id)).length;
    if (current.some((e) => currentIds.has(e.id))) bitemporalCurrentHits++;

    // Time-travel asOf March 2026 (before June migration)
    const historical = await client.search({
      query: tag,
      status: 'all',
      asOf: '2026-03-01T00:00:00.000Z',
      quality: 'fast',
      limit: 10,
    });
    if (
      historical.some((e) => expiredIds.has(e.id)) &&
      !historical.some((e) => currentIds.has(e.id))
    ) {
      timeTravelRestored++;
    }
  }

  await client.close();

  return {
    retrieval: {
      records: totalRecords,
      seedAndIndexMs: seedMs,
      specificLookup: summarize(specificSamples),
      broadQuery: summarize(broadSamples),
    },
    biTemporal: {
      evolvedDecisionPairs: pairs,
      statusOnlyStaleLeakagePct: Number(((statusOnlyLeaked / Math.max(1, statusOnlyTotalHits)) * 100).toFixed(1)),
      memorixStaleLeakagePct: Number(((bitemporalLeaked / pairs) * 100).toFixed(1)),
      currentFactRecallPct: Number(((bitemporalCurrentHits / pairs) * 100).toFixed(1)),
      timeTravelAccuracyPct: Number(((timeTravelRestored / pairs) * 100).toFixed(1)),
    },
  };
}

async function runAutopilotAndProjectionBench(sandbox) {
  const projectRoot = path.join(sandbox, 'repo-autopilot');
  const dataDir = path.join(sandbox, 'data-autopilot');
  await initTempGitRepo(projectRoot);

  process.env.MEMORIX_DATA_DIR = dataDir;
  process.env.MEMORIX_EMBEDDING = 'off';

  const { createMemoryClient } = await import('../dist/sdk.js');
  const client = await createMemoryClient({ projectRoot, silent: true });

  const totalNotes = 150;
  let rawChars = 0;
  for (let i = 0; i < totalNotes; i++) {
    const isRelevant = i >= totalNotes - 4;
    const title = isRelevant
      ? `SSE reconnect 409 race fix note ${i}`
      : `Routine module note ${i} for subsystem ${i % 15}`;
    const narrative = isRelevant
      ? `When clients abort an SSE stream and reconnect immediately on macOS, TCP FIN propagation can briefly return HTTP 409 Conflict. Add a bounded 50ms retry loop before failing the reconnect.`
      : `Detailed engineering log #${i} covering background module ${i % 15} refactoring, lint adjustments, build pipeline caching, and unrelated diagnostic details that should not flood an unrelated bugfix prompt.`;
    rawChars += title.length + narrative.length + 40;
    await client.store({
      entityName: isRelevant ? 'http-sse-transport' : `subsystem-${i % 15}`,
      type: isRelevant ? 'problem-solution' : 'how-it-works',
      title,
      narrative,
      filesModified: isRelevant ? ['src-auth.ts'] : [],
      concepts: isRelevant ? ['sse', 'reconnect', '409'] : [`sub-${i % 15}`],
    });
  }
  await client.close();

  const cliEntry = path.join(root, 'dist', 'cli', 'index.js');
  const env = {
    ...process.env,
    MEMORIX_DATA_DIR: dataDir,
    MEMORIX_EMBEDDING: 'off',
    __MEMORIX_HEAP: '1',
  };

  // Autopilot brief token compression
  const ctxRun = spawnSync(
    process.execPath,
    [cliEntry, '--cwd', projectRoot, 'context', 'debug flaky sse reconnect 409', '--brief-json'],
    { encoding: 'utf8', env, windowsHide: true },
  );
  if (ctxRun.status !== 0) {
    throw new Error(`context bench failed: ${ctxRun.stderr || ctxRun.stdout}`);
  }
  const ctxJson = JSON.parse(ctxRun.stdout);
  const rawTokensApprox = Math.round(rawChars / 4);
  const briefText = typeof ctxJson.brief === 'string' ? ctxJson.brief : JSON.stringify(ctxJson);
  const worksetTokensApprox = Math.round(briefText.length / 4);
  const compressionPct = Number((((rawTokensApprox - worksetTokensApprox) / Math.max(1, rawTokensApprox)) * 100).toFixed(1));

  // Markdown projection: first full write vs second idempotent repeat
  const outDir = path.join(sandbox, 'md-projection');
  const tFirst = performance.now();
  const mdFirst = spawnSync(
    process.execPath,
    [cliEntry, '--cwd', projectRoot, 'memory', 'project-md', '--out', outDir, '--json'],
    { encoding: 'utf8', env, windowsHide: true },
  );
  const firstMs = Number((performance.now() - tFirst).toFixed(1));
  if (mdFirst.status !== 0) throw new Error(`project-md first run failed: ${mdFirst.stderr}`);
  const firstJson = JSON.parse(mdFirst.stdout);

  const tSecond = performance.now();
  const mdSecond = spawnSync(
    process.execPath,
    [cliEntry, '--cwd', projectRoot, 'memory', 'project-md', '--out', outDir, '--json'],
    { encoding: 'utf8', env, windowsHide: true },
  );
  const secondMs = Number((performance.now() - tSecond).toFixed(1));
  if (mdSecond.status !== 0) throw new Error(`project-md second run failed: ${mdSecond.stderr}`);
  const secondJson = JSON.parse(mdSecond.stdout);

  return {
    autopilotCompression: {
      totalObservations: totalNotes,
      rawDumpApproxTokens: rawTokensApprox,
      worksetApproxTokens: worksetTokensApprox,
      tokenReductionPct: compressionPct,
    },
    markdownProjection: {
      totalFiles: firstJson.stats.totalFiles,
      firstRunMs: firstMs,
      firstRunCreated: firstJson.created.length,
      repeatRunMs: secondMs,
      repeatRunWrites: secondJson.created.length + secondJson.updated.length + secondJson.removed.length,
      repeatRunUnchanged: secondJson.unchanged.length,
    },
  };
}

async function runHookIpcBench(sandbox) {
  const projectRoot = path.join(sandbox, 'repo-hook');
  const dataDir = path.join(sandbox, 'data-hook');
  await initTempGitRepo(projectRoot);

  const port = await getFreePort();
  const endpoint = process.platform === 'win32'
    ? `\\\\.\\pipe\\memorix-bench-${process.pid}-${randomUUID().slice(0, 8)}`
    : path.join(sandbox, 'bench-hook.sock');

  const cliEntry = path.join(root, 'dist', 'cli', 'index.js');
  const hookEntry = path.join(root, 'dist', 'cli', 'hook.js');
  const daemonEnv = {
    ...process.env,
    MEMORIX_DATA_DIR: dataDir,
    MEMORIX_EMBEDDING: 'off',
    MEMORIX_HOOK_IPC: '1',
    MEMORIX_HOOK_IPC_ENDPOINT: endpoint,
    __MEMORIX_HEAP: '1',
  };

  const daemon = spawn(
    process.execPath,
    [cliEntry, 'serve-http', '--port', String(port), '--host', '127.0.0.1'],
    { cwd: projectRoot, env: daemonEnv, stdio: 'ignore', windowsHide: true },
  );

  try {
    const healthy = await waitForHealth(port, 15_000);
    if (!healthy) throw new Error('Daemon failed to become healthy for IPC benchmark');

    const hookStdin = JSON.stringify({
      hook_event_name: 'PostToolUse',
      session_id: 'bench-session-1',
      tool_name: 'Bash',
      tool_input: { command: 'ls -la' },
      tool_response: 'README.md',
    });

    // 1. Direct IPC wire round-trip (warm resident channel)
    const wirePayload = `${JSON.stringify({
      v: 1,
      agent: 'claude',
      event: 'PostToolUse',
      cwd: projectRoot,
      rawInput: hookStdin,
      env: { MEMORIX_DATA_DIR: dataDir, MEMORIX_EMBEDDING: 'off' },
    })}\n`;

    // Warmup
    for (let i = 0; i < 5; i++) await sendIpcDirect(endpoint, wirePayload);
    const wireSamples = [];
    for (let i = 0; i < 50; i++) {
      const res = await sendIpcDirect(endpoint, wirePayload);
      wireSamples.push(res.elapsedMs);
    }

    // 2. End-to-end CLI hook launcher WITH resident IPC (10.7 KB stub)
    const ipcProcSamples = [];
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      const res = spawnSync(process.execPath, [hookEntry, '--agent', 'claude', '--event', 'PostToolUse'], {
        input: hookStdin,
        encoding: 'utf8',
        cwd: projectRoot,
        env: daemonEnv,
        windowsHide: true,
      });
      if (res.status !== 0) throw new Error(`IPC hook process failed: ${res.stderr}`);
      ipcProcSamples.push(performance.now() - t0);
    }

    // 3. End-to-end CLI hook launcher WITHOUT IPC (cold-start 7.7 MB runtime)
    const coldProcSamples = [];
    const coldEnv = { ...daemonEnv, MEMORIX_HOOK_IPC: '0' };
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      const res = spawnSync(process.execPath, [hookEntry, '--agent', 'claude', '--event', 'PostToolUse'], {
        input: hookStdin,
        encoding: 'utf8',
        cwd: projectRoot,
        env: coldEnv,
        windowsHide: true,
      });
      if (res.status !== 0) throw new Error(`Cold hook process failed: ${res.stderr}`);
      coldProcSamples.push(performance.now() - t0);
    }

    const wire = summarize(wireSamples);
    const ipcProcess = summarize(ipcProcSamples);
    const coldProcess = summarize(coldProcSamples);

    return {
      transport: process.platform === 'win32' ? 'Windows Named Pipe' : 'POSIX Unix Domain Socket',
      residentIpcWire: wire,
      cliHookWithIpc: ipcProcess,
      cliHookColdStart: coldProcess,
      endToEndSpeedupX: Number((coldProcess.p50Ms / Math.max(0.1, ipcProcess.p50Ms)).toFixed(2)),
    };
  } finally {
    daemon.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function main() {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const sandbox = await mkdtemp(path.join(tmpdir(), 'memorix-bench-suite-'));
  try {
    const part1 = await runRetrievalAndBiTemporalBench(sandbox);
    const part2 = await runAutopilotAndProjectionBench(sandbox);
    const part3 = await runHookIpcBench(sandbox);

    const report = {
      version: pkg.version,
      timestamp: new Date().toISOString(),
      environment: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
      },
      ...part1,
      ...part2,
      hookIpc: part3,
    };

    if (emitJsonOnly) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    console.log(`\nMemorix v${report.version} Reproducible Benchmark Suite (${report.environment.platform}/${report.environment.arch}, Node ${report.environment.node})\n`);
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[memorix benchmark:suite] failed:', err);
  process.exit(1);
});
