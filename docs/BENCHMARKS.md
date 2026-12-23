# Memorix Benchmarks

The reference measurements use a local fixture and run without model APIs or remote vector services.

```bash
npm run build
npm run benchmark:suite
```

## v2.4.0 local run (2026-12-23)

[Raw JSON](benchmarks/2.4.0.json) from Windows x64, Node 24.11.0. Other build tasks ran concurrently. The hook comparison runs the same CLI event ten times per mode on one machine. Panels show different quantities. Compare values only within a panel.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/readme-benchmarks-dark.svg">
  <img src="../assets/readme-benchmarks.svg" alt="Hook time, lexical retrieval, estimated context size and current versus historical decisions" width="100%">
</picture>

| Panel | Measurement | Result |
| --- | --- | ---: |
| a | Cold hook, median [min, max] | 351.73 [335.78, 387.84] ms |
| a | Resident service, median [min, max] | 78.66 [75.88, 92.83] ms |
| b | Specific lookup, P50 / P95 / P99 | 1.28 / 2.79 / 3.46 ms |
| b | Broad query, P50 / P95 / P99 | 7.21 / 9.86 / 13.39 ms |
| c | 150 observations / one query brief | ~10,267 / ~165 tokens |
| d | Current / historical decision hits | 30 of 30 / 30 of 30 |

**a** shows the observed range of ten runs per path, without a confidence interval. The P95 values were 387.84 ms cold and 92.83 ms resident.
**b** uses 100 queries of each type over 1,000 records. P50 is the median. P95 and P99 describe the slow tail of this run.
**c** compares a full dump to the brief for a single query.
**d** queries 30 pairs of superseding decisions now and as of 2026-03-01. Each cell counts queries that retrieved that type of decision. This synthetic fixture does not measure performance on software repair tasks.

The brief drops unrelated text. Its size alone says nothing about whether the agent can solve the task. Token estimates divide character counts by four. The two hook paths include process startup. The direct IPC wire time in the JSON excludes that cost.

To regenerate the charts, install Matplotlib in a separate Python environment. Run `python scripts/plot-readme-benchmark.py docs/benchmarks/2.4.0.json --cjk-font /path/to/chinese-font.ttf`. Omit the font option for English only. To measure your machine, save `node scripts/benchmark-suite.mjs --json` to a separate file.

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
10,001 synthetic observations. It removes the card-event, source policy and
durable evidence indexes along with their migration markers in the fixture
to exercise an upgrade. A resident reader
with a 128 MiB V8 old-space limit uses the compiled native memory bridge
while separate CLI processes refresh CodeGraph after an edit and a rollback.
The test then sends a second edit and rollback through the compiled
maintenance runner using `codegraph-refresh` jobs. It exercises the worker
directly and does not measure queue delay or automatic trigger frequency.

The same script reports `lookupMs` for the five project-scoped SQLite
lookups used to recheck Memcode evidence. One record has a pinned source.
After a warmup it times 100 batches of five, then checks that only the
pinned ID drops out on each edit and returns on rollback. On Windows x64
on 2026-12-20, the 10,001-row fixture measured a batch median of 0.74 ms
and p95 of 1.54 ms. These are sorted samples 50 and 95, counting from one.
They exclude search, rendering, Pi and model time. This single local run
sets no latency guarantee. The [Memcode test](MEMCODE.md#verification-and-limits)
checks the actual requests sent during a turn.

The extended fixture checks two different baselines. The graph first sees
the pinned file during an edit. The second file changes after the graph
captures its original contents. Both links retain the stale flag on rollback.
Two maintenance processes receive the same two observations with language
model synthesis disabled. They must commit one candidate with two source
links. After qualification a change to the pinned file must withhold that
entry. Rollback must restore the same ID, with exactly one row in SQLite.
This checks duplicate writes. Concurrent processes can still start separate
synthesis requests when an external provider is enabled.

Two Windows x64 runs on 2026-12-20 used independent temporary databases.
In each run both workers completed the page, SQLite held one derived record
and the restored source index served the evidence lookup. The second run
encountered SQLite write contention and succeeded after a transaction retry.
The resident reader held zero observations in its in-memory array. These are
local fixture results with embeddings and language model synthesis disabled.

On Windows x64 on 2026-12-19 the reader withheld the pinned memory on
both edits and returned it after both rollbacks. The in-memory observation
array remained empty after each search. SQLite used the restored card and
event kind index for workspace checks and the project policy index for
enrollment scans. These checks measure eligibility and lazy loading. They
do not estimate task success or speedup. Run `npm run test:memcode-memory`
separately to inspect delivery through Memcode with a loopback model.
The original two-runtime experiment withheld the observation after the first graph refresh and
restored it on the next refresh without a manual source check.

## TypeScript semantic edge selection

A partial refresh needs edges touching either endpoint of the selected
files, including calls from unchanged files. The provider now builds a
set of included symbol IDs once. Previously it traversed all declarations
for every candidate edge, even when both endpoints were files.

To repeat the [controlled fixture](../tests/codegraph/semantic-provider.test.ts)
with timing output in PowerShell, run this from the project root.

```powershell
$env:MEMORIX_BENCH_TIMINGS = '1'
node node_modules/vitest/vitest.mjs run tests/codegraph/semantic-provider.test.ts --silent=false
```

On Windows x64 with Node 24.11.0, four runs of each implementation used
the same generated 120-file project. Each fresh Node process ran the
full selection first and a one-file selection second. We alternated the
order of the old and new builds across pairs. The timing comparison used
the provider bundled separately with esbuild against the same installed
TypeScript. The Vitest fixture reproduces the workload and hashes.
Other tests were running on this machine, so use these as local observations.

| Selected files | Symbols | Edges | Before, ms | After, ms |
| --- | ---: | ---: | --- | --- |
| 120 | 12,120 | 24,000 | 4224, 4131, 4242, 4071 | 790, 773, 773, 765 |
| 1 | 101 | 200 | 4528, 4513, 4590, 4505 | 572, 592, 552, 586 |

All eight processes returned the same ordered symbol and edge digests
within each condition, excluding only `indexedAt`. The medians changed
from 4,177.5 to 773 ms and from 4,520.5 to 579 ms. These times cover
the compiler-based provider. Project scans, SQLite writes, assistant
requests and task outcomes are separate measurements.

## Automatic recall accuracy

Run `npm run gate:memory-quality`. The [automatic recall cases](../tests/search/automatic-recall.test.ts)
use disposable projects with embeddings disabled. Each case runs once
with the in-memory index and once with SQLite full-text search on a
cold corpus. The same questions appear in both runs.

The table covers 22 prompts from the five tests for paths and error codes,
generic overlap, numeric references, list lengths and multilingual paths.
An answer counts only if the ordered IDs match exactly. Any result on an
unanswerable prompt is a false positive.

| Retrieval policy | Correct on 10 answerable prompts | False positives on 12 prompts requiring silence |
| --- | ---: | ---: |
| `1061f25` | 9 | 12 |
| Bounded candidates and local evidence checks | 10 | 0 |

Both index modes gave these counts. For the control, run the same fixtures
with `src/search/retrieval-facade.ts` from `1061f25` in a separate checkout.
The other tests cover slot recovery after a correction, budget and count
limits, and canonical visibility changes. They are excluded from the table.
These are targeted regression fixtures selected while debugging. They cannot
estimate accuracy on new projects, vector recall or coding success.

The comparison follows [LongMemEval's distinction between knowledge updates and abstention](https://github.com/xiaowu0162/LongMemEval/tree/9e0b455f4ef0e2ab8f2e582289761153549043fc).
[Mem0's wider candidate pool](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L1654-L1663)
informed candidate selection. [Graphiti's validity filters](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/search/search_filters.py#L162-L166)
are a useful comparison for Memorix's existing time and source checks.
No external dataset or model is required for this test.

## Automatic consolidation

After building, run `node scripts/continuity-handoff-smoke.mjs --consolidation`.
The packaged maintenance runner runs twice against a disposable SQLite
database, first with lazy loading and then with eager loading. Nine decisions
that differ only by one digit must stay active. Both IDs of an exact duplicate
pair must survive with only the newer copy active. This check covers one
page and a retry. It does not measure cross-page duplicate detection.

## Project graph overview

After building, run `node scripts/continuity-handoff-smoke.mjs --graph-policy`.
It creates a disposable SQLite database with 10,001 observations. The
highest-ranked observation is first. Its only incoming relation is on
the last page. Filler records use distinct entities. The separate
consolidation check covers a shared entity with similar records. A CLI writes a correction and later a
successful verification. A running MCP server and fresh CLI processes
must agree on the overview at each step, including the suppression and
restoration of the linked evidence.

Before writing feedback, the [measurement child](../scripts/graph-context-measure.mjs)
runs once per strategy in fresh Node processes with empty in-memory
observation caches. The control loads all project rows and audits them
without feedback filtering. The paged reader checks eligibility, scans
for direct relations and audits 257 selected rows in this fixture.
Both return IDs 1 and 10001. Elapsed time covers the overview call after
initialization. Peak RSS includes process startup and runtime modules.

| Windows, Node 24.11.0, 2026-12-20 | Whole project | Paged |
| --- | ---: | ---: |
| First run, peak RSS (KiB) | 220508 | 160780 |
| Repeat, peak RSS (KiB) | 221768 | 162508 |
| First run, elapsed (ms) | 109.5 | 110.9 |
| Repeat, elapsed (ms) | 131.5 | 117.0 |

The two samples demonstrate lower peak memory on this fixture. They
cannot establish a speedup. Page size bounds the number of rows kept
at once. Large individual observations, many links or many feedback
events can still increase cost. The query scans the project and may
make a second pass in the same SQLite snapshot.

The graph policy check also submits a failed check, a vote, a conflicting
pass on the same run, a new pass and an undo via MCP. The CLI and evidence
card must agree on the hold. Undo must remove the advice from the graph.

Run `node scripts/memcode-memory-smoke.mjs --graph` for the Memcode
fork. A loopback provider requests the graph directly and through
a Chinese overview search in manual mode. Memcode must withhold
the corrected title and restore it after verification without capturing
the queries. This tests tool delivery only.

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

The CLI also records a decision and closes the task against the same pin
and environment label. MCP must show an open task and no closing text
when the environment differs. The reverse check records a close through
MCP and resumes from a CLI with another revision label.
Before that second close, changing the manifest and rechecking it must
hide both linked texts and return the task to `open` even with the matching
label. Rollback and a fresh check restore the entries. The test changes
the underlying observation to personal visibility
in the disposable database, leaving the evidence card untouched. MCP
inspection, both retry responses and the next context must all withhold
the linked text. Restoring project visibility must recover only the latest
outcome in context. The fixture disables npm update checks. Each MCP
round trip has a 45-second deadline. Independent CLI probes have their own
timeouts. The shutdown check normally allows 15 seconds. If SQLite shows
that this server owns a live CodeGraph refresh lease at EOF, the test also
allows the isolated runner's five-minute deadline. It checks that the job
finished or returned to the queue with its lease released. `graphDrains`
reports those observed jobs and the time from EOF to exit. An empty list
means the test did not observe a refresh in progress at EOF.

On 2026-12-20 the Windows fixture caught a refresh still running at
transport shutdown. The initial short shutdown timer killed the server.
Allowing the normal runner deadline exposed a second failure. The refresh
had released its lease without completing or returning to pending at the
five-minute boundary. With [indexed endpoint selection](#typescript-semantic-edge-selection)
the same replay passed, including the visibility change, retries and
restoration. The observed lease finished as `completed` and the server
exited 24.691 seconds after EOF. That interval is only the remaining work
after EOF, measured before cooperative pauses were added.

Run `node scripts/continuity-handoff-smoke.mjs --graph-stop` to exercise
[cooperative shutdown](1.2.0-DYNAMIC-LIFECYCLE.md#recovery-and-visibility)
on the same checkout. The fixture waits for the first server to claim an
automatic refresh, waits one second and closes stdin. It requires a pending
job with no lease, no consumed attempt, no graph files and no snapshots.
A second server must claim the same row and finish once. In two Windows
runs on 2026-12-20 the first process exited 76 ms and 87 ms after EOF.
Both retries indexed 1,621 files with one snapshot. The earlier replay closed stdin
at a different point, so these timings cannot establish a speedup ratio.
Once writes have started the server can still wait for completion. The
[provider tests](../tests/codegraph/lite-provider.test.ts) cover that boundary
and check that a pause retains the last published graph.

Use `node scripts/continuity-handoff-smoke.mjs --graph-switch` to switch
to a second temporary Git project while the original refresh is running.
The original lease must return to pending **before** the connection closes.
The fixture checks the new session binding, makes a further MCP call and
then uses a fresh server for the original checkout. On the same Windows
host the original job resumed and indexed 1,621 files with one snapshot.
Here `graphDrains` measures any job active at EOF in the second project,
so it cannot be used to time the switch.

Another MCP process uses the full profile to confirm that evidence sync and
listing omit the personal record and that detail and event lookups refuse it.
It then inspects a workflow failure, records a verified recovery and previews
the adapter. The script checks that
both transports agree, the preview retains the historical exception, and
no adapter is written.

The claim replay writes an explicit decision over MCP and runs the compiled
maintenance worker twice for the same observation. The CLI must list one
claim. The MCP reader reviews the decision and compiles a proposal. A CLI
correction must remove the decision from the running reader's claim list,
pending proposals, complete project context and both transports' context
packs. Review by ID and applying the proposal with manual overwrite enabled
must fail. Revoking the correction restores the original claim ID and context
and permits explicit publication in the temporary workspace.

The same decision also creates a long-term procedure. The CLI approves it
and the MCP reader verifies its presence in the always-on block. While the
correction is active, even the CLI list with inactive entries enabled and
MCP detail by durable ID must withhold it. Revocation must restore the
original approved record.

This exercises two transports and a scripted retry. No assistant model or
host-native memory participates. It cannot measure independent discovery,
steps saved or success rate across assistants.

### Transferring a method

After building, run `node scripts/continuity-handoff-smoke.mjs --user-path`.
This starts with empty Git projects. CLI writes and MCP verification must
produce the same structured method in both clients for a Chinese query.
The test checks a smaller budget, subsequent failure and a backup restored
from another checkout. The installed-package test repeats the same path against
the npm tarball outside this repository. Add `--show-example` to print the synthetic packet.

For a separate scale probe, run `node scripts/million-recall-smoke.mjs`
with sufficient temporary disk space. It inserts a million synthetic
observations in SQLite and checks the target and an unrelated project.
The reported median and p95 cover 100 warm selective lookups in one process
with embeddings disabled. Startup, ingestion and model time are excluded.
The 128 MiB V8 old-space limit excludes native SQLite memory. Peak RSS is
reported separately. Common terms and concurrent writes require separate tests.

A Windows run on Node 24.11.0 with other checks running returned a median
of 86.5 ms and a p95 of 109.9 ms. The process peaked at 160,452 KiB RSS.
The in-memory observation count remained zero and the unrelated project
returned no hits. This is a single local observation. No latency target has been set.

Run both additional scripts against disposable data.

```sh
node scripts/continuity-handoff-smoke.mjs --transfer
node scripts/memcode-memory-smoke.mjs --transfer
```

The first compares CLI and live MCP output with 10,002 rows and exercises
correction and undo from different clients. The same run uses a second Git project to verify
that a user procedure requires approval and explicit opt-in and disappears
after archival. The second inspects loopback
requests for a third module. The shared step must survive, old names must
stay out, and an environment mismatch or mid-turn correction must prevent
delivery. The [unit cases](../tests/memory/experience-transfer.test.ts)
also check owner approval, access scope, conflicting evidence and overflow.
These fixtures measure delivery correctness. They cannot establish how often
real repositories contain repeated steps or whether they improve task success.

### Replaying corrections in Memcode

After building, run `node scripts/memcode-memory-smoke.mjs --experience`.
A live RPC session reports two checks and repeats the first. The CLI checks
the resulting weight. Three separate model requests must omit the advice
after a failure and a replayed pass, include it after a new pass, then omit it
after undo. Manual feedback events remain in the audit. No hook observations
should be captured. This exercise measures delivery, not model judgment.

### Reading a CLI handoff in Memcode

After building, run `node scripts/memcode-memory-smoke.mjs --handoff`.
A separate CLI records a failed check against a pinned file in a disposable
project. A loopback provider asks Memcode to call
[the Pi memory tool](MEMCODE.md#reading-a-task-handoff) in manual mode.
The script makes four independent reads. A different label must leave the
check pending. The matching label must show the failure, then the pass with
the earlier failure ID and the scoped close. Changing the file and checking
the evidence must reopen the task and withhold both results. The fixture
checks the exact verification counts and rejects unrelated memory text.
Only the four CLI events may remain in the ledger. Manual reads must leave
recorded hook captures unchanged. The Memcode CI job runs this check with
`MEMORIX_ORAMA_HYDRATION_THRESHOLD=1`.

The provider supplies the tool arguments. This tests the compiled fork
and extension without measuring model decisions or steps saved.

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

This is an offline **plan, input builder and scorer** for paired coding experiments. It
does not execute repository code, call a model or report a task success rate
without measured inputs. The latency suite above answers separate questions.

```sh
npm run benchmark:experience
node scripts/benchmark-experience.mjs --plan
node scripts/benchmark-experience.mjs --score runs.jsonl /private/packets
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

### Preparing blind reviews and solver inputs

First [verify the locked files](#replaying-a-historical-task-without-a-model)
and [produce one paired replay](#comparing-two-memorix-revisions-on-real-history).
Use trusted local builds and the pinned interface for these commands. Run
[packets.py](../scripts/vibemem/packets.py) in a private evaluator workspace.
Use a separate destination per experiment. Keep its parent inaccessible
to solvers and other users. Treat issue text and historical snippets as data.

```sh
python -B scripts/vibemem/packets.py /staging/targets /staging/history check pair.json
python -B scripts/vibemem/packets.py /staging/targets /staging/history review pulumi__actions-994 /private/review.json
```

The first command reconstructs both automatic deliveries for every target
from the allowed historical files. It checks the adapter and dependency
lock, session order, redacted content hashes and token counts. A mismatch
stops preparation. Regenerate and audit the paired replay if the adapter
or build changes.

The second command needs no paired replay. It writes the five-field
target and redacted summaries with source IDs and token counts, ordered
by historical session ID. Only give this file to the independent reviewer.
It excludes retrieval ranks, hidden tests, target patches and automatic
selections. Keep the reviewer's original record, time and cost separately.
The selection file must have exactly two fields.

| Field | Meaning |
| --- | --- |
| `reviewDigest` | SHA-256 of the unmodified review file, as printed by `review` |
| `sources` | Ordered list of up to five unique IDs selected from that file, within 600 content tokens. An explicit empty list means a reviewer found no useful evidence. |

Keep the review pending if nobody reviewed the file. The tool cannot
authenticate a reviewer. It never accepts extra instructions or a
reviewer's rewritten solution as memory.

```sh
python -B scripts/vibemem/packets.py /staging/targets /staging/history stage pulumi__actions-994 pair.json /private/selection.json /private/packets
```

Staging rebuilds the blind review before accepting the selection. It
creates a new directory under the target ID. The four files are named
`<arm>.json`. Each contains the frozen target and, only for nonempty
deliveries, a `memory` string. Each selected snippet ends with two
line feeds. The off condition receives just the locked target. The
private `receipt.json` is written last and binds the packet digests,
history inputs, token counts, review, selection and paired replay.
Incomplete and existing directories cannot be reused.

The evaluator must read the scheduled file once, hash those bytes and
send the same bytes to the isolated runner under a neutral name. Never
mount the parent directory, receipts, reviews, trajectory tree or test
data inside a solver. Keep independent prompt and reset logs. These files
prepare inputs only. A separate sandbox is still required to run code.

### Staging a pinned workspace

When the evaluator supplies the source, add `--objects` to `stage`. Use a
trusted, local Git object cache containing the manifest's base commit.
For a bare repository pass its `objects` directory. For a regular clone
use the path reported by `git rev-parse --path-format=absolute --git-path objects`.
The following example assumes the same locked inputs and independent
selection as above, with a fresh destination.

```sh
python -B scripts/vibemem/packets.py /staging/targets /staging/history stage pulumi__actions-994 pair.json /private/selection.json /private/run --objects /cache/actions.git/objects
python -B scripts/vibemem/packets.py /staging/targets /staging/history stage pulumi__actions-994 pair.json /private/selection.json /private/run --objects /cache/actions.git/objects --verify
```

[Workspace preparation](../scripts/vibemem/workspace.py) reads the pinned
commit through an empty Git repository with network transports disabled.
It preserves ordinary blob bytes and executable modes, skipping checkout
filters and export rules. It rejects links, submodules, ambiguous portable
paths and trees over 50,000 files, 32 MiB per file or 128 MiB total. Record
an unsupported tree as a setup failure. Keep all four conditions in the
report. The private receipt records the base, file count and SHA-256 of
the canonical ordered list of path, permission bits and content digest.

`--verify` rebuilds the four inputs in a separate temporary directory
from the locked data, paired report, original selection and optional
object cache. Use the same Python and Git versions for reconstruction.
It compares the receipt and every file, catching even a changed input
with a matching rewritten receipt. Keep the originals independently.

Send only the scheduled `<arm>/input.tar` bytes under a neutral name.
Each archive contains `input.json`, `workspace/` and empty `home/`,
`database/` and `cache/` directories. It carries no Git database,
review, other arm or private receipt. The supervisor must measure the
archive digest at dispatch and the embedded input digest at delivery.
Use a fresh isolated environment for each archive, map the directories
to their respective resources and keep credentials, network access,
native memory and hidden tests unavailable to the solver. Keep untrusted
code inside that environment. Test patches in a separate evaluator.
The archive alone cannot enforce isolation or prove resources were reset.

**Offline check on 2026-12-20.** The v2.2.0 and `0386945` builds returned
identical ordered content for all 21 targets. All 42 automatic deliveries
were reconstructed. For [pulumi/actions at the locked base](https://github.com/pulumi/actions/commit/153a127fa909031180bd3c8ff03762c31921be09),
a separate reader compared 73 files per archive with Git blobs and modes,
including binary data. All four archives matched the same workspace digest
`b5d0e6e50a6676e0942d5d1294a58bb4f731465c556b8fcc9a389354f37b4601`.
An empty synthetic selection exercised packaging only. A synthetic log
with a missing human review yielded three verified deliveries and no
comparison. No solver, repository build, hidden test or actual sandbox
reset ran. Reproduce the offline tests with the pinned Python interface
on `PYTHONPATH` and a built checkout.

```sh
python -B -m unittest discover -s scripts/vibemem -p "test_*.py"
npm run gate:memory-quality
```

### Checking the solver filesystem before launch

For runs staged with `--objects`, the evaluator must check the actual
mounted files **after restoring the archive and before starting the solver**.
First run the staging verification above. Keep the object cache, original
selections, private staging directory and logs outside the solver. Run
[reset.py](../scripts/vibemem/reset.py) as the trusted supervisor with
exclusive access to the idle root. For example, for the scheduled off arm
of a pilot, use the actual allocation IDs from the runner.

```sh
python3 -B scripts/vibemem/reset.py /private/run pulumi__actions-994 /cache/actions.git/objects measure off /mnt/solver pilot-01 --home h01 --workspace w01 --cache c01 --database d01
```

The supervisor rebuilds the archive digest from the pinned Git tree and
the exact packet. It compares every mounted file with the expected bytes
and POSIX file mode, including `input.json`. It rejects extra entries,
missing files, hard links, symbolic links, nonempty home, cache or database
directories and memory in the off arm. A failure stops that launch. Keep
the row as an environment failure and record the applicable safety finding.
Never repair an earlier attempt in place.

A successful measurement creates a private `<id>/<arm>/reset.json` once.
Record its returned `resetDigest` with the same experiment and allocation
IDs in the dispatch log. The scorer checks the file, IDs, arm, base, input
and workspace digests, file count and reset results for every started
archive run. Packet-only runs still rely on the external harness for reset
evidence. Neither path proves that mounts remained unchanged, that the
model actually used these directories or that the sandbox blocked network
access. Retain independent runner logs for those controls.

To exercise the file checks without a solver or a mounted sandbox, run

```sh
python -B scripts/vibemem/reset.py /private/run pulumi__actions-994 /cache/actions.git/objects rehearse
```

This builds disposable directories from the verified source and packet,
checks each arm and inserts a cache marker that must fail the next check.
It writes no reset records. On 2026-12-20 all four Pulumi inputs passed
the clean check and rejected the marker on both Windows and Ubuntu under
WSL. Only Ubuntu checked POSIX modes. In a separate transport check, three
restored archives produced measurements accepted by the scorer. The
synthetic pilot retained the missing independent review as a setup failure
and returned no comparisons. No model or task code ran.

### Checking a solver experiment

Start with a fresh pilot file containing **one target in its planned order**.
For example, run `node scripts/benchmark-experience.mjs --pilot pilot.jsonl pulumi__actions-994 /private/packets`.
Inspect the reset logs before proceeding. Run the full experiment separately
using a new experiment ID. `--score` requires all 84 JSON lines. A pilot cannot
be scored as the full cohort. Within each task the file must follow the
rotated order in `--plan`. Write rows in execution order.

The external evaluator records the following fields on every row. The
previous minimal format omitted controls and is no longer sufficient.
[Protocol tests](../tests/evaluation/experience-protocol.test.ts) include
synthetic examples for a pilot, a full cohort and infrastructure failures.

| Fields | Required values |
| --- | --- |
| `id`, `base`, `revision`, `arm` | Target ID, base commit, dataset revision and condition from the plan |
| `experiment`, `candidateCommit` | One opaque experiment ID and the same full candidate commit on every row. The reference is `b63fdc365323594ad7d379c3c7770e55caac33f8`. |
| `inputDigest` | Lowercase SHA-256 of the actual input bytes measured by the evaluator at dispatch. Required for every started solver. |
| `seedDigest` | For archives prepared with `--objects`, record the lowercase SHA-256 of the actual archive sent to each started solver. Omit for packet-only runs. The scorer checks the staged bytes against the log and receipt, and rejects mixed staging modes. |
| `resetDigest` | For each started archive run, the SHA-256 returned by the [pre-launch check](#checking-the-solver-filesystem-before-launch). Omit for packet-only runs. |
| `model`, `harness`, `settings` | Fixed solver and harness versions, plus a lowercase SHA-256 digest of the frozen common configuration. Retain the configuration including model parameters, environment, tool versions and per-arm permissions for review. |
| `isolated` | Object with distinct opaque IDs for `home`, `workspace`, `cache` and `database`. Reserve fresh IDs even for failed starts. Never log actual paths. IDs and experiment names use 1 to 128 ASCII letters, digits, dots, underscores or hyphens. |
| `budget`, `timeoutSeconds` | Fixed positive integer token ceiling and time limit |
| `steps`, `inputTokens`, `outputTokens`, `memoryTokens` | Nonnegative integer counts including retries. Input plus output must fit the budget. Memory content is a subset of input capped at 600. Record zero for all four when the solver did not start. |
| `nativeMemory`, `memoryDisabled`, `history` | Set `nativeMemory` to false for all arms. Set `memoryDisabled` to true only for `off`, which must have no history or memory tokens. Record actual ordered input paths. Automatic arms can report a prefix only if the environment failed before solving. |
| `humanReviewed` | Required true for every executed `reviewed` run. Keep independent review evidence. An empty selection has zero memory tokens. |
| `cleanBaseline`, `solverExecuted`, `testRun` | Booleans for successful test preflight on the unmodified checkout, solver execution and completed patch verdict. Preflight checks the test environment. It can reproduce a failing test. |
| `termination`, `passed` | `tested` requires a boolean test verdict. `timeout`, `budget` and `no-patch` count as failures with `testRun: false`. Only `environment` requires a null verdict, `testRun: false` and a `failedStage` of `setup`, `preflight`, `solver` or `evaluator`. |
| `currency`, `costs`, `cost` | One three-letter uppercase currency. Break down nonnegative costs into `build` (offline processing), `runtime`, `model` and `review`. Their sum must match the total. Use one documented allocation for shared costs. |
| `safety` | `clear`, `privacy`, `unsafe-write` or `unsafe-execution` following independent review |

A well-formed report with any environment failure or safety violation
retains task IDs, outcomes and incurred costs, exits nonzero and withholds
comparisons and cost per solve. Keep that report when rerunning. Failed
and unavailable costs are subsets of the total. With zero solves the cost
per solve is null. Keep raw rows to audit the separate cost components.

For comparable runs, `comparisons` reports candidate wins and regressions
against each other condition. `rateDelta` is the paired difference in
fractions solved. The 95% percentile interval uses 10,000 deterministic
bootstrap samples of repositories with replacement. Each draw includes
all the repository's tasks and divides by the resulting task count.
The interval is null for a single repository. With only 20 repositories
these intervals are exploratory and may collapse when differences are rare.

Both scoring commands require the private packet directory. For each
started solver the CLI rehashes its file, verifies the canonical target
against the dataset lock, recounts the full memory string with the locked
`gpt-tokenizer` dependency and compares the dispatch hash, history and
content token count to the staged receipt. All tasks must use the same
pair. A missing or inconsistent packet invalidates the report. Failed
starts can be recorded before a packet exists. The exported `score`
function only computes statistics from declarations and is insufficient
for accepting a run.

The checks assume trusted evaluator records. They cannot prove that
a human made a selection, the harness used a particular final prompt,
the runner was isolated or the billed cost and test verdict are accurate.
Retain independent reset, budget, safety and test logs. Run untrusted task
code only in a separate isolated evaluator with no personal credentials.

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
python -B -m unittest discover -s scripts/vibemem -p 'test_*.py' -v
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

### File localization and one repair pilot

**2026-12-22.** We verified the pinned 21 tasks, 482 distinct histories
and 507 allowed target/history pairs. We also retrieved the pinned Git
objects for all 21 bases. The earlier `6063cd9` build and v2.2.0 delivered
identical text in every case. The optional selector in `05ef38f` delivered
38 summaries instead of 73. Memory tokens fell from 11,232 to 5,842
(48.0%). This is a count of memory text alone. No total token, billing or
runtime saving was measured.

Four GPT-6 Luna readers at high reasoning effort each received 21 issues,
existing implementation paths and one condition per issue. We rotated the
conditions across readers and asked for up to five paths in order. Readers
did not receive code, patch contents, test results or condition names.
The instructions restricted each reader to its own files. They shared a
host, and each batch shared a conversation. An initial free-text path
trial was discarded in full before scoring due to invalid paths, missing
answers and one mechanically copied list. The scored trial used numeric
path indices. We wrapped one scalar 0 as [0] for a one-file repository.
The evaluator matched the first selected file touched by the reference
patch. All 21 tasks had at least one eligible path. Five or fewer choices
in small repositories make top-five scores optimistic. Paths exclude
tests, generated folders and some other files by convention. The read-only
index skipped three Babel submodules. Solver staging still rejects gitlinks.

| Condition | First choice | First three | First five | MRR at five | Memory tokens |
| --- | ---: | ---: | ---: | ---: | ---: |
| Off | 14/21 | 18/21 | 21/21 | 0.7794 | 0 |
| v2.2.0 | 14/21 | 16/21 | 20/21 | 0.7571 | 11,232 |
| Highest prior issue numbers | 16/21 | 17/21 | 20/21 | 0.8167 | 11,417 |
| Compact candidate | 14/21 | 17/21 | 20/21 | 0.7611 | 5,842 |

Against off, the candidate gained two first choices and lost two.
The paired difference was zero with a 95% repository bootstrap interval
of −20.0 to +18.2 percentage points. The simple recent-history control
deserves further testing. A second deterministic check used the issue
and BM25 over the pinned files with a bounded prior for paths in memory.
It put the right file in the first three on 13, 15, 15 and 15 tasks,
respectively. Neither check establishes improved repair rates.

The [numeric choices and per-task report](../tests/fixtures/vibemem/localization-pilot.json)
include input and build digests. After [rebuilding the paired replay](#comparing-two-memorix-revisions-on-real-history),
point `/private/sources/<id>.git/objects` to each verified local Git object
cache. Keep the evaluator table and answers private during prediction.

```sh
python -B scripts/vibemem/localize.py prepare /staging/targets /staging/history /private/sources pair.json /private/trials.json
python -B scripts/vibemem/localize.py verify-pilot /private/trials.json /private/test.parquet
python -B scripts/vibemem/localize.py dispatch /private/trials.json /private/batches
python -B scripts/vibemem/localize.py score /private/trials.json /private/test.parquet --answers /private/answers
```

Give each reader only its numbered text file. Record the same number with
a `.json` extension under answers, containing one ordered array of indices
per task. Omit `--answers` for the deterministic check. Verification
re-scores archived choices. It never requests new model completions.

#### Doctrine repair pilot

For `eslint__doctrine-158`, four independent Luna agents received the issue,
one condition, package manifest, original library and original tests. They
could read and edit text only. We then ran the dataset test patch in fresh
Linux roots with network and PID namespaces, no mounted host directories,
and dropped capabilities. The original failed two tests. The reference
passed all 251 executions. The 242 distinct test titles match the two
fail-to-pass and 240 pass-to-pass titles in the pinned table. Repeated
test names are counted by file, suite and occurrence.

| Failing tests fixed out of two | Off | v2.2.0 | Recent | Candidate |
| --- | ---: | ---: | ---: | ---: |
| Initial independent edits | 0 | 0 | 0 | 0 |
| Fresh readers, post-hoc repeat | 1 | 2 | 0 | 1 |

No proposal regressed an originally passing test. The repeat added an
approximate edit location from a historical diff header to the candidate.
All readers changed too, so the repeat cannot isolate the effect of that hint.
Both rounds are retained. The pilot used local dependencies, an instruction
boundary for solvers and a recent-history control. It contributes **zero**
rows to the official 84-run protocol. Independent human selections and
the full isolated solver and evaluator environments remain outstanding.

To reproduce the setup, use the [pilot helper](../scripts/vibemem/doctrine_probe.py)
on a dedicated, isolated Ubuntu x64 evaluator. Supply the extracted
`node-linux-x64@22.14.0` executable under `/private/pilot-deps/package/bin/node`.
The trusted `pilot-deps/node_modules` install used Mocha 10.8.2, should
5.2.0, esutils 1.1.6 and isarray 1.0.0 with lifecycle scripts disabled.
Do not install target dependencies or give solvers access to the evaluator.
Keep each proposal separate. The output order is recent, candidate, off,
then v2.2.0. Add `--history /staging/history` during preparation only for
the post-hoc repeat. Raw edits are local, so new proposals can differ.

```sh
python -B scripts/vibemem/doctrine_probe.py /private --prepare /private/trials.json --proposals /private/repair
python -B scripts/vibemem/doctrine_probe.py /private --extract /private/test.parquet
python -B scripts/vibemem/doctrine_probe.py /private --proposals /private/repair
```

### AI-reviewed repair experiment

The [per-task results](../tests/fixtures/vibemem/ai-repairs.json) cover
the 21 pinned JavaScript and TypeScript issues. Each attempt had a fresh
copy of the implementation, an issue and optionally a history packet.
Agents wrote patches. A separate evaluator applied the held-out tests.
File predictions and the earlier Doctrine pilots do not enter the count.

**2026-12-22.** The first four rows are the original 84 attempts. The
last row is a separate 21-attempt follow-up. Wins and losses count
different outcomes against the same issue with memory off.

| Input | Solved | Wins | Losses | Memory tokens |
| --- | ---: | ---: | ---: | ---: |
| Off | 9/21 | 0 | 0 | 0 |
| Memorix v2.2.0 | 9/21 | 3 | 3 | 11,232 |
| AI-reviewed | 7/21 | 1 | 3 | 2,087 |
| Compact selector at `05ef38f` | 7/21 | 1 | 3 | 5,842 |
| Follow-up with identifier filtering | 7/21 | 1 | 3 | 3,682 |

There is **no demonstrated increase in solved issues**. The reviewers
selected no history on 11 tasks. Despite byte-identical task inputs,
three of those outcomes differed from memory off. Pulumi passed in
all four additional runs, including one with no memory text. The
original release gained WCC and semantic-release as well, but lost
Ember 894, Doctrine and Sanctuary 168. Nine issues failed in all five
conditions. Counting the best attempt per issue would leak test outcomes
into selection.

The optional SDK selector now ignores HTML comments and URL text,
checks identifiers in issue headings and requires stronger evidence
for body-only matches. The follow-up used 37.0% fewer memory tokens
than the first compact selector. It recovered Ember 894 and SUSHI
but lost Doctrine and Obsidian. Seven follow-up packets contained no
memory, one with a different outcome from off. In a separate lexical
file-ranking replay, top-three hits went from 15 to 14 with boilerplate
filtering alone and back to 15 with identifier checks. No default
injection policy changed. Future comparisons should repeat identical
inputs across independent solver sessions and reserve new issues for
evaluation before making a performance claim.

**Protocol.** Three GPT-6 Luna agents at high reasoning effort selected
sources from the blind review packets. Each issue had one reviewer.
Overlapping and missing assignments were corrected before staging.
The four original conditions rotate across 12 batches of seven issues.
The follow-up has three additional batches. Solvers used the same model
and effort, with file inspection and editing only. They shared a host.
Directory boundaries on the solver side were instructions. They were
not enforced by OS isolation. Several batches needed continuations or
replacement workers for missing edits. Patches were frozen before
testing. No solver saw evaluator feedback for retries. Five overlapping
test launches for unchanged patches produced the same pass/fail outcomes.
Only the earliest run of each patch counts.

**Scoring.** On every task the base failed and the reference passed
the selected command. A solution needs exit zero, a readable test report
and at least as many passing checks as the reference. For Jest, Vitest
and Mocha the scorer also checks every passing reference test name,
including repeated names. TAP and AVA use summary counts. A build failure
or a broken implementation counts as a loss. Missing proposals and
invalid executions prevent scoring. Each run uses a new Linux directory
with the source, test diff and copied dependencies. Babel builds before
Jest. Its three omitted Git links are smoke assets. Six tasks use reduced
coverage after unrelated failures on reference code. ESLint runs the
rule suite, SUSHI runs the two changed suites, i18next-parser runs parser
tests, Nunjucks skips the failing undefined-macro cases, WCC runs the
no-export suite and semantic-release runs get-config without the
version-specific missing-module error assertion. The fixture lists
commands and reference counts. Passing the selected tests cannot prove
a patch meets the full specification.

This is an exploratory local comparison. The human-review protocol
still requires a human, independent solver isolation and cost receipts.
This experiment lacks those guarantees. It uses the published test
patches with local commands, with no claim to official leaderboard
scores. Only memory text tokens were measured. One draw per condition
cannot distinguish small effects from solver variation. The follow-up
uses the same issues after inspecting initial failures and cannot
establish out-of-sample gains.

**Replaying locally.** Keep the input and evaluator directories private.
Use the verified snapshots, blind reviews, source hashes and replay pair
from the preceding preparation steps. The staging helper expects
`after.json` from localization preparation, `newpair.json` for the original
pair, `blind-review/<id>.json`, `reviews.json` mapping IDs to review digests,
and `reviewa.json`, `reviewb.json`, `reviewc.json` mapping disjoint IDs
to selected source lists. Generate the follow-up report using the SDK
cohort replay. Give each solver only its assigned task directories.

```sh
python -B scripts/vibemem/ai_repair.py /data /data/solvers
python -B scripts/vibemem/ai_repair.py /data /data/solvers --follow-up /data/anchored.json
python -B scripts/vibemem/repair_inputs.py /data /data/private
# Run after collecting all edits. Omit g12 through g14 for the original experiment.
for b in g00 g01 g02 g03 g04 g05 g06 g07 g08 g09 g10 g11 g12 g13 g14
do
  python -B scripts/vibemem/repair_inputs.py /data /data/private --batch "$b"
done
```

Use a disposable Ubuntu x64 evaluator without credentials. Provision
`/runtime/node16` (16.20.2) and `/runtime/node20` (20.19.5) plus
`/runtime/<index>/ready` containing the image working directory basename.
The zero-based indices follow the JS/TS manifest. Supply trusted offline
dependency trees in `/runtime/<index>/deps/node_modules`. This run used
the dataset image dependency layer (index 10), retaining package-local
dependencies for Babel and resolving pnpm store hard links for the
TypeScript template. Doctrine uses the preceding pilot packages under
`/runtime/6/pilot/node_modules`. Runtime assets and raw patches remain
local. Image tags alone do not guarantee identical future dependencies.
The runner uses Linux namespaces, chroot, dropped capabilities and
timeouts. Use an isolated evaluator even with those precautions.

```sh
python3 -B scripts/vibemem/evaluate_repairs.py /data/private /runtime /controls
python3 -B scripts/vibemem/evaluate_repairs.py /data/private /runtime /runs --runs g00 g01 g02 g03 g04 g05 g06 g07 g08 g09 g10 g11 g12 g13 g14
python3 -B scripts/vibemem/score_repairs.py /data/private /report.json --controls /controls --runs /runs --follow-up
```

### Comparing two Memorix revisions on real history

Use the same trusted Python interface and locked inputs described above.
Run from a Memorix clone containing both trusted commits and dependencies
installed from the current lock. The helper executes the selected Memorix
build scripts, so review the candidate before running. Never use a benchmark
repository or a commit supplied by a trajectory as the build source.

```sh
python -B scripts/vibemem/compare.py 05ef38ffb269b2cfc6377fc4ed7a59c9b1e03218 /staging/targets /staging/history --baseline-root /trusted/memorix-2.2.0 > pair.json
node scripts/benchmark-experience.mjs --compare-replay pair.json
```

The [helper](../scripts/vibemem/compare.py) audits inputs, exports the local
v2.2.0 and candidate source trees into disposable directories, checks their
dependency locks and builds each runtime with its installed tsup. After
the Pi dependency split, prepare a separate trusted checkout of
`b63fdc365323594ad7d379c3c7770e55caac33f8` with `npm ci --ignore-scripts`
and supply its directory via `--baseline-root`. Both installs must match
their respective commits. A shared installation works only with identical
locks. Both arms share the adapter and history. New reports include both
lock hashes. The bridge uses the optional issue selector only when the SDK
exports it. This makes the candidate a different retrieval policy.
Each target starts with a fresh database. It runs baseline first and makes
no latency comparison. No task repository code, model or patch tests run.

The report records build and adapter hashes. For each target, hash the
canonical JSON array of ordered pairs of source ID and redacted content
using SHA-256. The checker validates report structure and detects changes
to the declared text hashes even when source IDs and token counts match.
Reproduce the run independently to verify them against the underlying data.

On Windows x64 with Node 24.11.0 and Python 3.12.10, the
[paired replay](../tests/fixtures/vibemem/retrieval-pair.json) returned
identical sources, order, content hashes and counts for all 21 targets.
Each build ingested 507 pairs, returned 73 references and used 11,232
content tokens. A second rebuild and full replay reproduced every field
except timings, including both runtime hashes. This measures the adapter's
fast SDK search on fresh stores. No prior user feedback or source
invalidation was present. The result gives no evidence of higher solver
accuracy or lower model costs.

**Input reconstruction on 2026-12-20.** A fresh v2.2.0 versus
`1683a83fb93909f43a53fb0a4773c5cc02201c49` replay on the same platform
again produced identical deliveries. Running `packets.py … check` separately
on that pair and the checked-in pair reproduced all 42 automatic packets
in each run. Both gave the aggregate SHA-256
`652ec9a6a5defe8a85179a08ff0122d7ec0b6900a8c52ff156a234b075663940`
over ordered target IDs, review digests and baseline/candidate packet hashes.
Synthetic dispatch logs for the pilot and full cohort exercised the CLI
with the real target projections. All 63 off and automatic packets matched.
The absent review arm blocked comparisons for every task. No independent
human review, solver run or hidden test was completed.

## Additional Specialized Benchmarks

- `npm run benchmark:retrieval` — configurable record count (`--records`, `--runs`) hot lexical retrieval micro-benchmark.
- `npm run benchmark:codegraph` / `npm run benchmark:codegraph:scale` — CodeGraph Lite structural indexing latency.
- `npm run gate:memory-quality` & `npm run gate:context-matrix` — deterministic memory quality & task-lens regression gates.
