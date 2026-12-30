# MCP process memory and lifetime

A client that requests a dedicated stdio transport owns a process. Eight independent clients may keep eight servers connected. Neither process count nor private committed memory by itself proves a leak. In particular, Windows private commit includes pages outside the working set. A heap ceiling is not an allocation.

## What changes in this build

- For the installed CLI, `memorix serve` and piped zero-argument startup use the small stdio entry. The build generates tool descriptions and JSON schemas from the canonical registrars. The official MCP SDK still owns negotiation, protocol errors and tool registration.
- Listing tools does not open the observation store. A real call or project switch acquires the business runtime, shared by concurrent first calls in that connection. Tool dispatch still uses the original profile filter, Zod parsing and project binding. The five-second maintenance delay starts at first use. An idle discovery-only client does not trigger background maintenance or Git hook setup. The first actual call pays the loading cost.
- A dropped input stream closes the gate even if it never emitted an orderly end. A connected but idle editor is not timed out. With sharing disabled, active servers have separate caches and indexes.
- The serialized call queue discards its completed result. A bridge construction failure no longer increments the runtime pool reference count. Concurrent HTTP opens of the same team or dashboard store share a pending acquisition, which drains before leases are released at shutdown.

## Resource controls

Run these commands from the same working directory and launch environment as your clients. Match their `--cwd` setting if present. The report probes an existing compatible host without starting one or opening the memory database. It lists logical file sizes. External packages, NTFS compression and the npm download cache are outside the package total.

```sh
memorix resources
memorix resources --json --installation
memorix resources --clean --dry-run
memorix resources --clean
```

Set a host-wide profile in `~/.memorix/config.toml` and restart the clients. Leaving the section out uses these defaults.

```toml
[resources]
profile = "auto"
auto_clean = true
```

| Profile | Hot vector payload per provider | Idle cache interval | Idle local model unload |
|---|---:|---:|---:|
| low | 16 MiB | 1 min | 5 min |
| auto | 64 MiB | 5 min | 30 min |
| performance | 256 MiB | 30 min | disabled |

Optional overrides in the same `[resources]` section

| Setting | Default | Effect |
|---|---:|---|
| `standby_seconds` | 600 | Shared runtime idle delay. Low uses 60 and performance uses 0. Zero disables standby. Positive values have a six-second floor. |
| `log_mib` | 8 | Rotation threshold per managed console log, from 1 to 256 MiB. |
| `vector_disk_mib` | 1024 | Write budget per vector cache file, from 1 to 16384 MiB. FastEmbed also enforces its own 128 MiB limit. |

Shared standby waits for queued tools and defers while maintenance is busy. It asks SQLite to release unused pages. If the text corpus is in memory, SQLite has a lexical index and embeddings are explicitly off, the host can also drop cached rows and the in-memory search index. The next call rebuilds them from storage and may take longer. Sessions, bindings and access statistics survive. Vector-enabled projects keep their search index. Large text projects already using on-demand reads have no full corpus to unload. Check `host.standby` and `host.parkedRows` in `memorix resources --json` for a connected host. These measure parked rows, not freed OS pages.

SQLite vector coverage checks page through project IDs in groups of 1,024. Backfill reads the selected records by ID. The missing-ID queue still grows with the number of gaps. Run the synthetic 100,000-row check with `MX_LARGE_STORE=1` and `npm test -- tests/memory/large-store-resources.test.ts`. It uses a test embedding provider and checks five exact lookups.

The vector write budget leaves existing oversized snapshots in place and can cause later cache misses. It does not cap the primary database, the semantic index, total disk use or temporary space for atomic writes.

### Vector-enabled clients

Shared standby keeps the in-memory vector search schema and releases idle local inference sessions and LanceDB handles. Active inference, table reads, pending writes and index builds are protected. The next request can reopen the same durable vectors. An explicitly configured, installed local provider supplies its schema before model initialization. Automatic provider selection still waits for a real provider. No credentials or model switches are required.

For MiniLM, the low profile disables the ONNX CPU arena. The performance profile keeps it enabled. Auto starts with the arena disabled and uses one intra-op thread for ordinary Windows queries. A batch of at least 16 cache misses can switch auto to a parallel import session with the arena enabled when the OS reports at least 2 GiB free. The old session is disposed first. Two seconds after the last bulk call finishes, retirement joins the inference queue. Queries cannot indefinitely extend the bulk timer. The next cache miss can reload the model.

The import path trades higher temporary peak memory for speed. Free system memory is a heuristic, particularly in containers. Choose low for constrained hosts. Releasing the session cannot force the system allocator to return all pages immediately.

Cache entries retain the model's native float32 values. Input order is preserved and long inputs are passed intact to the tokenizer. A native batch is limited to 128 items and a padded estimate of 65,536 characters, with single long inputs allowed. Splitting a previously unbounded batch may change dynamic quantization slightly. Concurrent calls share a queue. Native Gemini document requests run in groups of at most four per batch.

After eight MiniLM session loads within a provider, subsequent sessions run in a disposable child process. The parent still owns the queue and cache. The child receives model settings and the current text batch over Node IPC and returns float32 values. On unload the parent waits for the child to exit. This bounds repeated in-process model creation and adds startup latency and a temporary process while inference is active. For process-wide measurements count the child during inference. Custom Transformers.js caches and third-party bundles missing the worker retain the in-process path.

### Offline vector soak

Use a disposable data directory on a volume with space for the model and index. Install the optional Transformers.js and LanceDB dependencies in the checkout. Set `MX_VEC` to an absolute directory containing the cached Xenova/all-MiniLM-L6-v2 q8 files under `Xenova/all-MiniLM-L6-v2/` and the [BANKING77](https://github.com/PolyAI-LDN/task-specific-datasets/tree/master/banking_data) training and test CSVs. Convert each CSV to a JSON array of text/intent pairs in that directory.

```python
import csv, json, os, pathlib
root = pathlib.Path(os.environ["MX_VEC"])
for name in ("train", "test"):
    with (root / (name + ".csv")).open(encoding="utf8", newline="") as f:
        rows = [[r["text"], r["category"]] for r in csv.DictReader(f)]
    (root / (name + ".json")).write_text(json.dumps(rows), encoding="utf8")
```

Run from the checkout with Node 24 and Jiti installed.

```sh
node --expose-gc scripts/semantic-soak.mjs
node scripts/shared-stdio-smoke.mjs --vectors --standby --heap --burst
```

Additional controls for the first command:

- `--ingest-only` records elapsed import time and samples RSS again after five seconds. `MX_VECTOR_DIGEST` checks every imported float32 byte in input order.
- `--single` hashes all 3,080 single-query outputs. Use `MX_SINGLE_DIGEST` to enforce equality.
- `MX_CYCLES=500` rotates one record in another project alongside the 10,003 source vectors. Each cycle checks the replacement, performs 16 scoped searches and closes both the table and the model. One in five cycles includes a burst. `MX_MODEL_CYCLES=300` isolates cold model sessions without opening the index.
- On Windows, cycle samples include process private commit, threads and handles. Compare warmed samples as well as peaks. Private commit includes more than the JS heap and cannot identify a leaking allocator by itself. Forced collection is optional and confined to this diagnostic script.

The first command uses exact vector search by default. Set `MX_ROUNDS` to repeat, `MX_EXPECT_DIGEST` to check a known ordered top-five ID digest, or `MX_ANN=1` for HNSW/SQ. Omit `--expose-gc` to measure natural garbage collection. The script embeds the texts once, then reuses query vectors while exercising index search and model unload/reload. The optional `--hybrid` check cold-opens SQLite and the persisted index and issues one query per intent through the search layer. The second command instruments model calls only inside a disposable shared host. It requires successful inference, disposal and fresh inference after standby.

In a pre-release comparison before import burst handling, on one Windows machine with 10,003 indexed utterances and 3,080 held-out queries, exact search returned the same ordered top five for every query before and after the change. Matching intent appeared first 2,830 times and within five 2,985 times. RSS at the end of ingestion measured 752.9 and 356.3 MiB respectively. Ingestion took 19.0 and 35.5 seconds. These are single-run observations under varying machine load. A separate eight-round HNSW/SQ run without forced GC returned the same ordered results on every round within that index. Rebuilding an approximate index can change ranking. Intent agreement is a retrieval proxy. It does not measure personal-memory correctness, downstream task completion or months of uptime.

The cold hybrid probe runs in a fresh child process with a bundled module graph. The test inserted the 10,003 source texts into SQLite with the same IDs as the persisted vectors. The first coverage check reported zero missing vectors without loading model weights. The last held-out question per intent yielded 74/77 top-one and 76/77 top-five intent matches. All 77 queries used semantic retrieval. This small diagnostic subset overlaps the main test set.

On the installed Windows build, eight native clients shared one model host. Across 20 and 100 extra reconnects its retained JS heap measured 90.0 and 87.4 MiB, with eight active handles at both points. Private commit for the host measured 348 and 352 MiB. Forced GC was confined to the disposable test host. The native allocator and filesystem cache can retain pages independently of the JS heap.

`MEMORIX_EMBEDDING_CACHE_MAX_BYTES` overrides the payload budget. Process RSS also includes JS objects, model weights, native libraries and indexes. In-flight operations keep their model. Reloading a cold model can add latency. API vectors evicted from RAM can be read by byte offset from the existing JSONL cache. The reader checks the key, dimensions and finite values before reuse. These settings do not change the embedding model or ranking weights.

The managed background console rotates at 8 MiB with one previous generation. Native diagnostics use a separate file reset at startup. Automatic expiry removes the retired console log after 30 days and can be disabled with `auto_clean = false`. Size rotation still applies. Test startup can reclaim abandoned test runs in the designated `MEMORIX_TEST_TMPDIR` with an ownership marker, a dead process and at least 48 hours of inactivity. Legacy unmarked directories are left alone.

Explicit cleanup uses the same restricted targets. Preview with `--dry-run`, which takes precedence over `--clean`. Cleanup excludes memory databases and their WAL/SHM files, semantic indexes, embedding snapshots, model weights, exports and backups.

### Windows measurements for the source build

In a local 2.7.0 development build with the native Windows relay, eight clients and one synthetic note, total private commit measured 316 MiB after search and 242 MiB at standby. Summed working sets measured 231 and 181 MiB. With a nine-second test delay, the same host served all eight wake-up queries in 22 ms. On Ubuntu under WSL, summed RSS stayed at 250 MiB even though the cached row was released and all eight queries succeeded. These are point samples with embeddings off. Normal garbage collection and OS paging can also change memory between samples.

The separate 100,000-row SQLite run used 98 ID pages and zero full corpus reads. A backfill limited to seven rows made seven detail reads and succeeded seven times. This checks the access pattern with synthetic vectors. It does not measure semantic ranking quality.

An ordinary npm installation from the local tarball measured 174.3 MiB. With eight synthetic clients and the same workload, total private commit fell from 718 to 293 MiB idle and from 1,581 to 381 MiB active when sharing. These measurements include all relays and exclude real model inference. In a separate minimal installation, retained host JS heap after forced GC measured 73.5 MiB after 20 reconnects and 72.7 MiB after 1,000. Native allocation and long-term behavior need separate monitoring.

## Optional local sharing

Each stdio client starts a small relay. Compatible relays share one local Node host that loads the MCP SDK, stores, search indexes and models. Eight clients therefore use **eight relays plus one host**, with a lower combined memory cost once several clients are active. For one client the relay can cost extra memory. HTTP clients can instead use an explicitly configured shared HTTP service.

The host starts on demand. There is no TCP listener, login task or Windows service. A local pipe elects the launcher. Each transport authenticates both ends with fresh challenges before passing any MCP traffic. Access to the same private key is a trust boundary. Use separate keys or disable sharing for mutually untrusted clients. Sharing is scoped to a compatible installation, Node runtime, starting directory and recognized environment settings including data and provider configuration. Changes to settings on disk may require restarting all clients. Avoid sharing when clients depend on differing custom environment variables.

Each connection owns an MCP session, tool profile, project binding and actor state. The host serializes calls that use process-wide stores. Maintenance workers are reference counted by project and location. The last disconnect starts a three-second retirement timer. A connected but idle client keeps its host alive. Disconnects never replay a write. A failed handshake falls back to an independent server before any client data is consumed. If an active host fails, its clients must reconnect. Shared clients can queue behind a slow tool.

Status probes and failed connections do not renew the idle timer. A live MCP connection still keeps the host available. The first client to request a profile prepares the schemas it needs. Subsequent clients can reuse those schemas.

### Optional lightweight relay on Windows, Linux and macOS

With several simultaneous editors, each Node relay adds its own JS runtime. The optional adapter uses a short-lived Node helper for project resolution, host election and mutual authentication. After authentication, the helper exits and a small executable copies bytes between stdio and a Windows named pipe or local Unix socket. The shared host runs the official SDK and the same memory tools.

From a source checkout with dependencies installed, enable sharing as described below, then use Go 1.25 or newer. The executable is built locally and excluded from the npm tarball. On Linux or macOS substitute `npm run build:relay:unix` for the Windows build command and omit the `.exe` suffix. Windows and Ubuntu under WSL have runtime smoke coverage. macOS has cross-build coverage only.

```powershell
npm run build:cli
npm run build:relay:windows
node scripts/shared-stdio-smoke.mjs --native --standby --crash --poll-idle
node scripts/stdio-memory-smoke.mjs --profiles --native-fallback
```

Use the absolute path to `dist/cli/memorix-stdio.exe` as your client's MCP command with the same arguments, for example `["serve", "--mode", "lite"]`. Keep the executable next to its matching CLI build. Rebuild it after a clean installation. Node must be on PATH. If sharing is off, a custom heap is requested, or initial setup fails, the adapter starts the normal Node entry. If an established transport fails, the session ends without resending calls. To switch back, use `memorix` with the same arguments. Launching via a shell can add a shell process.

On Windows with Node 24.11, two runs of each transport used the same local npm installation and eight disposable clients. Run order was native, Node, Node, native. Each run listed all four profiles, stored a note and searched from all clients. Values are total private commit in MiB for eight relays plus the host, sampled after startup and after the searches. They exclude transient helper peaks and model inference.

| Sample | Node relays | Windows relays |
|---|---:|---:|
| Connected, before first tool | 322, 321 | 192, 191 |
| After store and search | 410, 409 | 306, 305 |

### Enable

With PowerShell 7 on Windows, run this from the source checkout. Choose a new directory under an existing trusted local parent. The script restricts the directory to the current account. Omit `-Persist` to test in the current shell only.

```powershell
& ./scripts/enable-shared-stdio.ps1 -Directory 'D:\MyTools\memorix-private' -Persist
```

On Linux use a private directory and a 32-byte key created once. On systems using filesystem sockets, keep the path short. A stale socket after a crash can cause a fallback to standalone mode.

```sh
export MEMORIX_SHARED_STDIO="$HOME/.local/state/memorix-ipc/local.key"
(umask 077 && mkdir -p "$(dirname "$MEMORIX_SHARED_STDIO")" &&
 node -e "require('node:fs').writeFileSync(process.env.MEMORIX_SHARED_STDIO,require('node:crypto').randomBytes(32),{flag:'wx',mode:0o600})")
```

Pass the same absolute key **path** to each launcher. Never put the key bytes in a project. Restart clients to pick up changed environment variables. Set `MEMORIX_SHARED_STDIO_DEBUG=1` to see the host PID on stderr. Unset `MEMORIX_SHARED_STDIO` or set it to `off` for direct mode. On Windows, undo persistence with `[Environment]::SetEnvironmentVariable('MEMORIX_SHARED_STDIO',$null,'User')` and remove any per-client override. None of these steps require copying or migrating the memory database.

## Reproduce

Build the CLI, then run these commands from the repository root. Use the normal lab temporary directory on a volume with space. The script creates disposable Git projects with separate homes, turns off updates and embeddings, and removes its own test directory on exit.

```sh
npm run build:cli
node scripts/stdio-memory-smoke.mjs --profiles
node scripts/stdio-memory-smoke.mjs 8 250
node scripts/stdio-memory-smoke.mjs 1 500 --heap
node scripts/http-session-lifecycle-smoke.mjs
node scripts/shared-stdio-smoke.mjs --direct
node scripts/shared-stdio-smoke.mjs --crash
# Set MX_CHURN=100 in the shell before running the retention check.
node scripts/shared-stdio-smoke.mjs --heap
```

The first argument counts clients. The second counts searches per block of four. The heap probe exposes GC only to its disposable test child. The ordinary probe uses normal V8 behavior. A machine-specific byte threshold is intentionally not a CI assertion. No store during discovery, successful write and retrieval, schema parity and clean EOF are assertions.

## Local measurements

Windows, Node 24.11.0, micro profile, empty synthetic projects. Values below are the sum of separately rounded private committed MiB across server processes. The comparison is with the previously built 2.7.0 CLI. Normalized measurements are observations from one machine, not a forecast for live projects.

| Scenario | Previous build | Revised build |
|---|---:|---:|
| Four clients immediately after listing tools | 949 | 355 |
| Four clients idle after eight seconds | 676 | 288 |
| Four clients after one stored a note and ran 300 searches | 674 | 392 |
| Eight idle, including one piped no-argument client | — | 571 |
| Eight connected, one active after 1,000 searches | — | 678 |

All eight servers exited on EOF. In a separate single-process run, JS heap retained after forced GC was 76.2, 76.6, 76.7 and 76.4 MiB after 500, 1,000, 1,500 and 2,000 searches. This short test does not rule out slow native leaks, large-index growth, model memory or other client integrations. A clean installation from the local tarball exposed 8, 21, 29 and 48 tools matching the direct runtime for micro, lite, team and full. The install used npm lifecycle scripts disabled and optional packages omitted.

No user profile, production database or agent auto-start setting is required for these checks.

## Shared service measurements

Windows, Node 24.11.0, eight synthetic clients with two of each tool profile. The same build and workloads were used for both columns. Values include the relays. Working sets can double count shared pages.

| Measurement (MiB) | Direct | Shared |
|---|---:|---:|
| Idle private commit | 701 | 319 |
| Active private commit | 1,573 | 406 |
| Active working sets, summed | 1,209 | 607 |

The churn test keeps six clients connected, opens another client, searches, disconnects it and repeats. A heap snapshot of an early prototype showed the global schema registry holding closed project contexts through metadata and parsing closures. Zod 4.5.2 uses weak keys for this metadata. After forced GC, retained JS heap at 20 and 100 reconnects changed from 186.2 and 507.5 MiB in the affected prototype to 72.5 and 69.4 MiB after the fix. The heap probe checks growth relative to its warm sample. It does not force GC in normal use. These measurements exclude remote model calls, large real corpora and long-running native workloads.
