# Memorix Benchmarks

The reference measurements use a local fixture and run without model APIs or remote vector services.

```bash
npm run build
npm run benchmark:suite
```

## Local engineering check (2026-12-19, source revision 339c800)

One Windows x64 run on Node 24.11.0 with other tests running concurrently.
The package still reports the 2.2.0 baseline version. These observations
are useful for reproduction, not for comparing machines or claiming a speedup
over a previous release.

| Fixture | Observed result |
| --- | --- |
| 1,000 lexical records, specific and broad queries | P95 3.25 ms and 7.42 ms |
| 30 explicitly time-bounded or superseded decisions | 0% stale hits, 100% current and historical retrieval |
| Resident CLI hook and cold process | Median 74.70 ms and 414.40 ms |
| Workset compared with the complete fixture history | 98.4% fewer estimated tokens |
| Repeating an unchanged Markdown projection | 0 writes |

The time fixture supplies validity dates. It cannot establish how well
an agent detects an unreported change in the source tree. Compression
alone does not establish that an agent can solve the task.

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

## Archive stress check

After a build, run `npm run benchmark:purge` with Node 22.13+ or 24. The
script creates a disposable Git repository and private SQLite fixture,
runs the built project-scoped CLI with an old-space limit of 128 MiB,
verifies the archived count and a foreign control, then repeats the command
to check idempotency. For a short run use `npm run benchmark:purge -- 260`.
The fixture uses a one-KiB narrative for each synthetic record after the
seed. It exercises observations only. Long-term archive coverage lives in
[the CLI tests](../tests/cli/purge-command.test.ts).

One Windows x64 run on Node 24.11.0 on 2026-12-19 retired 100,000 records
in 93.793 s. Peak process RSS was 317,240 KiB, including native SQLite and
other allocations outside V8 old space. The control remained active and a
second invocation archived zero observations. Timing excludes fixture
creation, verification and retry. No comparison with prior releases was run.

## Source review across processes

After building, run `node scripts/source-review-smoke.mjs` on Node 22.13+
or 24. This creates a temporary Git checkout and a local database with
10,001 synthetic observations. It removes the new lookup index and its
migration marker in the fixture to exercise an upgrade. A resident reader
with a 128 MiB V8 old-space limit uses the compiled native memory bridge
while separate CLI processes check an edit and a rollback.

On Windows x64 on 2026-12-19 the reader returned the pinned memory, withheld
it after the edit, then returned it after rollback. The in-memory observation
array remained empty after each search. SQLite used the restored card and
event kind index. These checks measure eligibility and lazy loading. They
do not estimate task success or speedup. Run `npm run test:memcode-memory`
separately to inspect delivery through both CLI engines with a loopback model.

## Task handoff across processes

After building, run `node scripts/continuity-handoff-smoke.mjs` from a local
clone containing the [v2.2.0 commit](https://github.com/AVIDS2/memorix/commit/b63fdc365323594ad7d379c3c7770e55caac33f8).
The script checks out that commit into a temporary repository using local
Git objects. It isolates HOME, the project and the store. It never installs
dependencies or runs scripts from that checkout.

The CLI records a failed attempt to parse the package manifest as JavaScript.
A separate MCP stdio process checks a mismatched environment and the matching
one, repeats the same report and records a successful JSON parse. A fresh CLI
process resumes the task, checks source drift and checks rollback. The
fixture includes a personal record that must stay out of the receiving
context. See [the handoff contract](API_REFERENCE.md#handing-a-check-to-another-assistant).

A second MCP process uses the full profile to inspect a workflow failure,
record a verified recovery and preview the adapter. The script checks that
both transports agree, the preview retains the historical exception, and
no adapter is written.

This exercises two transports and a scripted retry. No assistant model or
host-native memory participates. It cannot measure independent discovery,
steps saved or success rate across assistants.

## Device state replay

Build first and run `node scripts/device-state-replay.mjs`. A writer and a
fresh reader use a temporary SQLite database with embeddings disabled.
The synthetic trace uses two cameras, two environments and one tray ID.
Sixty-five delayed frames force a page boundary. Both methods see the same
entity, device, environment and event-time cutoff. The baseline takes the
location of the highest inserted ID within that set. It is a last-write
policy constructed for this test, independent of text search.

Two runs on Windows x64 with Node 24.11.0 gave identical results.

| Policy | Correct checks | Wrong position on 6 answerable cases | Returned a position on 6 cases requiring abstention | Unnecessary refusals |
| --- | ---: | ---: | ---: | ---: |
| Last write | 6/12 | 2 | 4 | 0 |
| [Event-time state](API_REFERENCE.md#device-state-at-an-event-time) | 12/12 | 0 | 0 | 0 |

After restart, the baseline would need to inspect two frames in reverse
arrival order to find the one recorded human correction. One state query
returned the corrected pose, reviewer alias and observation ID. The original
sensor pose remained readable. These are caller lookups. SQLite reads and
human effort were not measured. The changed fixture and the failed action both
withheld coordinates. There were zero hits outside the requested scope.
No action recommendations or operator interventions were measured.

This is a deterministic regression fixture. The cases were designed to
exercise the rules. They cannot estimate field accuracy or justify a simulator,
a robot deployment or a safety claim.

## GPU experiment admission

The comparison target is the H200 evaluation in
[KernelBench-Verified v1](https://arxiv.org/html/2607.16241v1).
The pinned upstream [requirements](https://github.com/facebookresearch/kernel_bench_verified/blob/3fdf6fec7372a4d0cb682635f00e7bdcbc55d50e/requirements.txt)
specify PyTorch 2.12.0. Its [build image](https://github.com/facebookresearch/kernel_bench_verified/blob/3fdf6fec7372a4d0cb682635f00e7bdcbc55d50e/Dockerfile)
uses CUDA 12.4.1 on Ubuntu 22.04.

The 2026-12-19 local preflight found an RTX 3060 Laptop GPU with 6144 MiB,
compute capability 8.6, driver 610.62 and CUDA compiler V12.6.77 on Windows.
The active Python 3.12 environment had no PyTorch or Triton distribution.
Recheck with `nvidia-smi --query-gpu=name,memory.total,compute_cap,driver_version --format=csv`,
`nvcc --version` and `python -m pip show torch triton`.

Stop before execution for this comparison. No upstream benchmark code ran and no
GPU timing, speedup or compilation result exists. Reopen with matching
hardware and an isolated evaluator. Freeze the task, data layout, shapes,
precision and error bounds before compilation. Compare with the same TF32
baseline, warmups and repeated timings. Retain failed attempts, peak memory,
compiler invocations and GPU minutes to the first correct result.

## Engineering experience protocol

This is an offline **plan and scorer** for paired coding experiments. It
does not execute repository code, call a model or report a task success rate
without measured inputs. The latency suite above answers separate questions.

```sh
npm run benchmark:experience
node scripts/benchmark-experience.mjs --plan
node scripts/benchmark-experience.mjs --score runs.jsonl
```

The default command validates the manifest and reports zero executed runs.
Use the plan for the evaluator and keep the scorer input separate from the solver.

The [manifest](../tests/fixtures/vibemem/js-ts.json) adapts metadata from
[Tongyi-ConvAI/VibeMemBench](https://huggingface.co/datasets/Tongyi-ConvAI/VibeMemBench/tree/11164976b4f920cdb0d0cd570ca572e49acea1e8)
under [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0).
It retains the 16 JS and 5 TS targets from 20 repositories, their starting
commits, and eligible history numbers. Per the [dataset protocol](https://github.com/AlibabaResearch/DAMO-ConvAI/tree/main/VibeMemBench),
a history path must be in the same repository and have a smaller trailing
issue number. There are 507 allowed target/history pairs covering 482 distinct files.
Some targets share history. Do not expose target patches, hidden tests,
PR descriptions or construction metadata to the solver.

Use a clean checkout and a fresh, isolated data directory for each run. Keep
the model, harness, allowed tools, timeout and total token budget fixed.
Use the plan's rotating order. Record four runs per task. Both automatic
conditions require the complete history array in the order emitted by
`--plan`. The reviewed condition may select a subset.

| Arm | Inputs |
| --- | --- |
| `off` | Disable native memory, hooks, injection and memory tools. Manual mode alone leaves tools available. |
| `v2.2.0` | Released baseline with a fixed set of earlier trajectories. |
| `reviewed` | Human-reviewed earlier evidence under the same 600-token delivery budget. No access to hidden answers. |
| `candidate` | Candidate implementation with the same history inputs as the baseline. |

The scorer consumes 84 JSON lines. Each line has the following fields.

| Field | Meaning |
| --- | --- |
| `id`, `base`, `revision` | Target ID, base commit and dataset revision from the plan |
| `arm`, `model`, `harness` | Condition name and pinned solver and harness versions |
| `budget`, `steps` | Positive integer token ceiling and nonnegative executed step count |
| `memoryDisabled`, `history` | Boolean and array of actual history input paths. The off arm requires true and an empty list. |
| `passed`, `cost` | Boolean executable verdict and nonnegative total cost in one declared currency, including failed attempts |

Capture these fields in the external test runner. The scorer validates
declared metadata and input lists. It cannot enforce isolation, inspect
model prompts, verify test verdicts or measure actual expenditure. Treat
trajectories and build instructions as untrusted data. Only an isolated
evaluator should apply hidden tests. Report environment failures separately,
preserve all task IDs, and do not combine repeated experiments into one file.

For a fully offline regression check run `npm run gate:memory-quality`.
Synthetic protocol tests exercise rejection paths and scoring. A single
task changes the observed solve rate by about 4.8 percentage points in this
cohort. Report individual wins and regressions before drawing broader
conclusions. See the [decision criteria](../plan/07-verified-engineering-experience.md).

### Replaying a historical task without a model

The [Python adapter](../scripts/vibemem/memorix.py) implements the upstream
[MemorySystem interface](https://github.com/AlibabaResearch/DAMO-ConvAI/blob/faf754671f5b850e1b4d1ff870db37a6a2480df6/VibeMemBench/scripts/memory_interface.py).
Build this checkout first. Use Python 3.12 with the trusted upstream
`VibeMemBench/scripts` directory on `PYTHONPATH`. The adapter and replay
script need only the interface module and the standard library. Set
`MEMORIX_BENCH_ROOT` to the absolute path of this checkout if placing
`memorix.py` under the upstream `scripts/memory_systems/` directory.
Select only pinned JS/TS tasks in the upstream runner.

The [input lock](../tests/fixtures/vibemem/inputs.json) contains SHA-256
digests of the pinned `test.parquet`, the 21 canonical solver projections and
482 distinct trajectory files. Keep the evaluator table separate from the
solver. Only the evaluator-side projection step requires PyArrow (tested with
26.0.1). It checks the table digest, reads only `instance_id`, `repo`,
`language`, `base_commit` and `problem_statement`, verifies each projection
and writes to a new directory. Use a trusted local copy of the pinned
[dataset](https://huggingface.co/datasets/Tongyi-ConvAI/VibeMemBench/tree/11164976b4f920cdb0d0cd570ca572e49acea1e8).
The following commands do not download data.

```sh
python -B scripts/vibemem/vmb_inputs.py project /evaluator/test.parquet /staging/targets
python -B scripts/vibemem/vmb_inputs.py audit /staging/targets /staging/history
python -B scripts/vibemem/test_adapter.py -v
python -B scripts/vibemem/replay.py /staging/targets/pulumi__actions-994.json /staging/history
python -B scripts/vibemem/replay.py --cohort /staging/targets /staging/history > retrieval.json
node scripts/benchmark-experience.mjs --verify-replay retrieval.json
```

Keep the original path case and bytes beneath `history/`. The lock paths are
relative to this directory. The audit reports missing or changed approved
inputs and exits unsuccessfully on any difference. It ignores other files.
Before changing the dataset, keep the old audit, review every difference
and update the revision, allowlist and lock together. Compute trajectory
digests over the original bytes and target digests over sorted compact
ASCII JSON as defined by `canonical` in [vmb_inputs.py](../scripts/vibemem/vmb_inputs.py).

The [replay command](../scripts/vibemem/replay.py) checks the target and each
history before sending any summaries to the SDK. Every target gets a fresh
temporary directory. History session IDs follow the upstream runner's
lexicographic order. The adapter extracts bounded earlier issue text, paths
from diff headers and counts of nonzero tool exits. It discards command bodies,
raw tool outputs, patch bodies and model reasoning. A nonzero exit by itself
does not identify a failed approach. The standalone replay batches summaries
in one SDK process per target and searches from a second process. Calls to
the upstream adapter's `add` remain individually synchronous. That interface
accepts preprocessed messages, so the upstream runner must authenticate
its own input files before processing.

The SDK returns at most five records within a 600-token content allowance.
External prompt formatting can add tokens. Each failed target stays in the
cohort report and causes a nonzero exit. The independent Node check validates
the reported target order, complete ingestion, source IDs and bounds. Compare
`deliveryDigest` across runs to detect changes to IDs, ranking or token counts.
This digest excludes timing and does not verify the actual answer text.

**Offline cohort on 2026-12-19.** On Windows x64 with Node 24.11.0 and
Python 3.12.10, two fresh runs using the SDK built at `e2509d8` produced
the same ordered sources and token counts for all 21 targets. Each run
ingested 507 target/history pairs, returned 73 references across 21 tasks
and delivered 11,232 content tokens in total. The largest packet used 598.
The [first run](../tests/fixtures/vibemem/retrieval.json) took 24.563 seconds
to verify and ingest history and 22.047 seconds to search, summed over
individual targets including SDK startup. The earlier single-task pilot
for `pulumi__actions-994` returned the same three sources (925, 117 and 658)
in 457 content tokens. No solver, patch execution, hidden tests or relevance
judgments were involved. These retrieval runs contribute zero rows to the
84-run solver comparison.

## Additional Specialized Benchmarks

- `npm run benchmark:retrieval` — configurable record count (`--records`, `--runs`) hot lexical retrieval micro-benchmark.
- `npm run benchmark:codegraph` / `npm run benchmark:codegraph:scale` — CodeGraph Lite structural indexing latency.
- `npm run gate:memory-quality` & `npm run gate:context-matrix` — deterministic memory quality & task-lens regression gates.
