# Memorix Benchmarks

All numbers below are produced offline by running the reproducible suite shipped in this repository — zero external LLM APIs, zero remote vector services, zero cherry-picking:

```bash
npm run build
npm run benchmark:suite
```

## Reference Run (`v1.12.0` · Node `v24.11.0` · `win32 x64`)

### 1. Hot In-Process Lexical Retrieval (1,000 Records)

| Workload | Min | P50 | P95 | P99 | Max |
| --- | --- | --- | --- | --- | --- |
| Specific token lookup (100 runs) | 2.91 ms | **3.83 ms** | 12.49 ms | 13.95 ms | 15.73 ms |
| Broad multi-term query (100 runs) | 12.77 ms | **15.03 ms** | 18.77 ms | 21.11 ms | 23.54 ms |
| Seed + SQLite + Orama index (1,000 records) | — | **1,797 ms** | — | — | — |

### 2. Bi-Temporal Invalidation & Time-Travel Accuracy (30 Evolved Decision Pairs)

Dataset contains 30 historical-to-current decision pairs (15 resolved + `supersededBy`, 15 `status='active'` with expired `validUntil`).

| Metric | Status-Only Baseline (`includeExpired: true`) | Memorix Bi-Temporal Default |
| --- | --- | --- |
| Expired / Superseded Stale Leakage | 33.3% | **0.0%** |
| Current Fact Recall | 100.0% | **100.0%** |
| Point-in-Time (`asOf`) Historical Accuracy | N/A | **100.0%** |

### 3. Resident Local Hook IPC vs Cold-Start Hook Process

Measured against a live local `memorix serve-http` daemon over Windows Named Pipe (`POSTToolUse` payload).

| Path | P50 | P95 | Notes |
| --- | --- | --- | --- |
| Resident IPC wire round-trip (50 runs) | **0.67 ms** | **1.10 ms** | Sub-millisecond socket round-trip inside warm daemon |
| CLI `dist/cli/hook.js` **with** Resident IPC (10 runs) | **74.56 ms** | **81.11 ms** | Includes full Node process spawn; 10.76 KB stub skips 7.76 MB runtime |
| CLI `dist/cli/hook.js` **without** IPC (`MEMORIX_HOOK_IPC=0`, 10 runs) | 573.53 ms | 666.66 ms | Cold-starts full 7.76 MB `hook-runtime.js` |
| **End-to-End CLI Hook Speedup** | **7.69×** | **8.22×** | Seamless zero-loss fallback when daemon is offline |

### 4. Memory Autopilot Workset Token Compression (150 Project Observations)

| Delivery Strategy | Approx. Tokens (`chars / 4`) | Reduction |
| --- | --- | --- |
| Full project history dump | 10,267 | — |
| `memorix context "..." --brief-json` Workset | **165** | **98.4%** |

### 5. Auditable Markdown Projection Idempotency (167 Projected Files)

| Run | Files Created / Updated | Files Skipped (Unchanged) |
| --- | --- | --- |
| First run (`project-md`) | 167 written | 0 |
| Repeat run (identical SQLite state) | **0 writes** | **167 / 167 (100% idempotent)** |

## Additional Specialized Benchmarks

- `npm run benchmark:retrieval` — configurable record count (`--records`, `--runs`) hot lexical retrieval micro-benchmark.
- `npm run benchmark:codegraph` / `npm run benchmark:codegraph:scale` — CodeGraph Lite structural indexing latency.
- `npm run gate:memory-quality` & `npm run gate:context-matrix` — deterministic memory quality & task-lens regression gates.
