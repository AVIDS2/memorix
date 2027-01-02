# Memorix Active Work

> This is the single living work-status document for this repository. Read it
> before resuming substantial work, update it after a material decision or
> milestone, and do not create parallel progress logs.

**Last updated:** 2027-01-02

**Global plan:** [plan/README.md](plan/README.md) · **Long-term roadmap:** [docs/ROADMAP-1.9.12-2.0.md](docs/ROADMAP-1.9.12-2.0.md)

**Release cadence** — Bundle compatible changes into patch releases. Reserve larger increments for substantial milestones.

## 2.7.2 release candidate

- Keep private capture exchange, acknowledged relay cleanup and dedicated remote services opt-in. Automatic qualification alone cannot publish a hook draft as project knowledge.
- Verify combined CLI details and unreviewed capture results, project-scoped lazy vector paging, SDK-issued device grants and retry withdrawal. See [upgrade notes](CHANGELOG.md#272---2027-01-02).
- Keep [#591](https://github.com/AVIDS2/memorix/issues/591) and [#592](https://github.com/AVIDS2/memorix/issues/592) open for field evidence. The original detection in #327 still lacks an identified sample.
- Release only after maintainer approval. Publishing a GitHub release starts the npm and MCP Registry workflow.

## Maintenance after 2.7.0

- Verified the [2.7.0 release](https://github.com/AVIDS2/memorix/releases/tag/v2.7.0), npm integrity, MCP Registry, offline replay, and CLI-to-MCP handoff. All nine [main checks](https://github.com/AVIDS2/memorix/actions/runs/52530767986) passed.
- Integrate #530 and #531 in the shared provider catalog. Test generated defaults, credential isolation, and HTTP error handling without live provider keys.
- Keep test data inside disposable directories. Use the supplied CodeBuddy executable for both registration and native verification.

## v2.6.2 release scope

- Ship [everyday notebooks](docs/COMPANION.md) and the opt-in Companion SDK mode. Keep each owner's notes separate from project memory. No migration is required.
- Verify both README examples across restarts, correction of a single field, withdrawal, expiry and independent profiles. Run `node scripts/companion-everyday.mjs` after building and `npm run test:installed` against the package.
- Confirm [GitHub](https://github.com/AVIDS2/memorix/releases/tag/v2.6.2), [npm](https://registry.npmjs.org/memorix/2.6.2) and the [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.AVIDS2%2Fmemorix/versions/2.6.2) refer to the same release.

## v2.6.1 release scope

- Verify installation, upgrade, client setup and removal against disposable projects. See [setup](docs/SETUP.md#try-one-agent).
- Keep personal notes local with checkout-level grants and require evidence for shared repairs. See [local context](docs/LOCAL_CONTEXT_AND_REPAIRS.md).
- Include the [community fixes and configuration migration](CHANGELOG.md#261---2026-12-27). Verify the tag and commit against the [GitHub release](https://github.com/AVIDS2/memorix/releases/tag/v2.6.1), [npm metadata](https://registry.npmjs.org/memorix/2.6.1) and [MCP entry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.AVIDS2%2Fmemorix/versions/2.6.1).

## v2.6.0 release scope

- Preserve bounded SQLite topic history, keep current retrieval isolated from old text and expose owner controls through the SDK. See [topic history](docs/API_REFERENCE.md#topic-history) and [companion](docs/COMPANION.md).
- Cover complementary retrieval, cold local candidates, evidence quotation, host startup and write receipts. Community integration includes #491, #493, #494, #496 and #497. Address #492 and retain #495 as workload-specific feedback.
- A disposable upgrade from 2.5.0 exercised CLI writes, an HTTP MCP session, dashboard history, restore and deletion. Independent research results stay outside the published package.

## v2.5.0 release scope

- Protect existing hook commands and shared instructions across repeated installation and removal. Verify the coordinator retains its own tasks when a heartbeat is delayed.
- [Companion SDK](docs/COMPANION.md) is an opt-in preview for one authenticated owner per dedicated workspace. The package smoke test runs separate processes for recall, isolation, correction and withdrawal. Keep existing capture defaults.
- Recheck portable evidence when reading imported rows. Exercise explicit title search, vector refresh, feedback order and Git merge filtering together. See [changes](CHANGELOG.md#250---2026-12-24). No external benchmark claims.

## v2.4.0 released (2026-12-23)

- [Personal TOML and model settings](docs/CONFIGURATION.md), [client configuration](docs/CLIENT_COMPATIBILITY.md) and independent thinking defaults. Memcode connects through the public agent interface.
- Integrated #462 and #467–#472. HTTP tests cover ambiguous project selection (#473) and restored topic notices (#474). [Local benchmark data](docs/benchmarks/2.4.0.json) is independent of coding task accuracy.
- [GitHub release](https://github.com/AVIDS2/memorix/releases/tag/v2.4.0) and [npm](https://www.npmjs.com/package/memorix/v/2.4.0) point to `d678d2e1af9720259bf609e8ec4f3def7917afbc`. The public tarball matches the [signed upload](https://github.com/AVIDS2/memorix/actions/runs/51250425890) with SHA-1 `78027ec58f4102c85410597502f0d99992af1372`.
- npm visibility took 611 seconds, exceeding the original wait. A [registry-only run](https://github.com/AVIDS2/memorix/actions/runs/51252590621) verified the same tag and published the [official MCP record](https://registry.modelcontextprotocol.io/v0/servers/io.github.AVIDS2%2Fmemorix/versions/2.4.0). Both registries reported 2.4.0 as latest.
- A fresh install from npm passed both README examples, including WorkBuddy setup and archive restoration. Desktop approvals and live provider billing are outside the offline suite.

## v2.3.1 release scope

- [#465](https://github.com/AVIDS2/memorix/pull/465) extends the POSIX socket
  path limit to the Node memory service and Python client. The hook fix in
  2.3.0 covered a separate endpoint.
- [#466](https://github.com/AVIDS2/memorix/pull/466) switches new release tags to
  [npm trusted publishing](docs/DEVELOPMENT.md#one-time-npm-setup).
  Confirm 2.3.0 is public before tagging the patch.

## v2.3.0 on GitHub (2026-12-22)

- [Release v2.3.0](https://github.com/AVIDS2/memorix/releases/tag/v2.3.0)
  points to `89a7368` after [#463](https://github.com/AVIDS2/memorix/pull/463)
  and [#464](https://github.com/AVIDS2/memorix/pull/464). The GitHub package
  and checksum were downloaded and verified. Installed CLI, MCP and manual
  Memcode topic checks passed using the smaller installation.
- Local suite passed 3,713 tests with two skips. Seven jobs passed on
  [main](https://github.com/AVIDS2/memorix/actions/runs/51083478242).
  GitHub could not allocate an ARM Mac. The [Intel Mac run](https://github.com/AVIDS2/memorix/actions/runs/51081044629)
  passed 3,704 tests with 11 skips, including nine native LanceDB cases.
  LanceDB 0.40 has no native Intel Mac binding.

- [Saved project topics](docs/API_REFERENCE.md#saved-project-topics) support
  explicit lookup, updates and retirement across the CLI and MCP. The
  [Memcode extension](docs/MEMCODE.md#reading-a-named-project-setting)
  also reads and updates shared settings in manual mode.
- Integrated and closed #454, #455 and #457–461 with contributor credit.
  See the [changelog](CHANGELOG.md) for migration notes and replay limitations.
- [Staging run](https://github.com/AVIDS2/memorix/actions/runs/51090508894)
  prepared the 2.3.0 package for manual approval on npm. Its SHA-1 is
  `6ce861127e2a80d5e9622b61211fb27331836f5b`. This tag predates the change
  to trusted publishing.

## v2.2.0 release scope (2026-12-19)

- [MemCode memory](docs/MEMCODE.md#automatic-memory-modes) uses one Pi
  extension for both engines, turn-scoped evidence and independent controls
  for automatic recall and capture. See the [changelog](CHANGELOG.md).
- The offline model test covers both engines, four modes, personal candidate
  capture and resolution. It validates delivery and isolation, not the quality
  of generated code. The test also passed with forced SQLite lazy reads.

## v2.1.0 released (2026-12-18)

- [Release v2.1.0](https://github.com/AVIDS2/memorix/releases/tag/v2.1.0)
  points to `972d170`. The [integration run](https://github.com/AVIDS2/memorix/actions/runs/50273424960)
  passed all eight jobs. Local verification passed 3,540 root tests and
  1,164 workspace tests with three skips across both suites.
- Verified npm latest `memorix@2.1.0` with SLSA provenance and SHA-1
  `1a4c64d39d597dc67d370387f6cc863418398d2c`. Registry processing exceeded
  the initial visibility timeout. The [registry-only retry](https://github.com/AVIDS2/memorix/actions/runs/50277487897)
  succeeded and the official MCP Registry returned 2.1.0.
- #453 merged the five contributor PRs and closed #443, #445, #447, #449,
  #450 and #451. Evaluate extension boundaries for #49 and #313 separately.

**Release baseline** — v2.0.2 (`34592bb`) restored the four Pi-derived
workspaces and the default interactive memcode. The v2.0.0 removal entry
below is historical. Verify publication against npm, GitHub and the MCP Registry.

- Integrated #442 and #444 by sama Pyb and #446, #448 and #452 by Ravi Tharuma
  with original commit ancestry. Added regression coverage for
  lazy SQLite reads, IPC, cross-process refresh, hook entry points, Code
  Memory refresh settings, setup and repair.
- The fix for #451 prevents new owner merges by basename. Unverified owner groups
  are excluded from automatic row migration. Prior alias groups remain
  intact and historical row ownership requires independent evidence.
- Native memcode now uses the Pi 1.10.0 terminal source tree. The other
  workspaces retain the 0.79.0 common base with selected upstream changes.
  The shared memory extension registers tools, lifecycle handlers, the
  command, prompt guidance and footer in both bundled modes. See the
  [per-package status and checks](docs/DEVELOPMENT.md#pi-synchronization-and-package-checks).
- Before release integration, build and typecheck passed. Root tests passed 3,537 with 2 skipped.
  The memcode gate passed 1,164 tests across the model catalog, loop,
  proxy, agent integration and TUI. The clipboard mutation test is opt-in
  and was skipped. Live provider calls and remote CI were not run.
- Windows checks used Node 24.11.0, temporary stores and offline agents.
  Verified an installed tarball, hook stdin, the HTTP lifecycle, both RPC
  engines and the native TUI. A 12,000-row SDK gate covered HTTP, hooks
  and reopen. A separate 150,000-row synthetic SQLite fixture exercised
  lazy point reads, resolution, timeline, cross-process writes, TUI status,
  live HTTP search after an external SDK write and project ID isolation
  under a 2 GiB JavaScript heap limit.
- GitHub private vulnerability reporting is enabled. [#441](https://github.com/AVIDS2/memorix/issues/441#issuecomment-7806191094)
  was answered. Keep private follow-up in GitHub's reporting channel.

## v2.0.0 Release: Pure Memory Kernel, Legacy Pi Fork Removed & Community PR Integration (2026-12-16)

- **Public release verified across all 3 channels (`a8b8b57` / tag `v2.0.0`)**:
  - **GitHub Actions CI (Run `49760393739`)**: 7/7 cross-platform checks green (Linux, macOS, Windows, Docker, native-sqlite-node26, typecheck, mcp-registry-metadata).
  - **GitHub Release**: `v2.0.0` (`https://github.com/AVIDS2/memorix/releases/tag/v2.0.0`).
  - **npm**: `memorix@2.0.0` (`latest`, `dist.shasum = 800dab1056fff56744ac62138dd0881047a79403`, unpacked `24.98 MB`, `600` files, Sigstore provenance `logIndex = 4433343186`).
  - **Official MCP Registry**: `io.github.AVIDS2/memorix@2.0.0` (`status: active`, `isLatest: true`, `publishedAt: 2026-12-16T09:23:33Z`, publish Run `49760406340` attempt #2 green in 40s).
- **Removed legacy 200k-line bundled Pi fork (`5b2454c`)**:
  - Deleted `packages/{ai,agent-core,tui,memcode}`, `tsup.memcode.config.ts`, `scripts/copy-memcode-runtime.cjs`, `scripts/pi-upstream-audit.mjs`, `src/types/memcode.d.ts`, and `bun.lock` (`-231,006` lines, audited deps `557` → `393` packages).
  - Upgraded `src/cli/memcode-bootstrap.ts` (`resolveOfficialPiLauncher`) to a zero-coupling official `@earendil-works/pi-coding-agent` (`pi`) thin launcher with automatic Memorix extension injection; bare `memorix` in interactive TTY now opens the built-in Memorix Terminal Workbench by default (piped stdio continues to default to MCP server).
  - Hardened `tests/core/no-packages-coupling.test.ts` to zero allowlist and asserted `packages/` + `package.json#workspaces` removal; simplified `Dockerfile` and `.github/workflows/ci.yml`.
- **Integrated 7 community PRs preserving original authorship (all thanked & closed; `#430` thanked & closed as already addressed in `v1.12.0`)**:
  - `#429` (`a969677`, @Pybsama): normalized provider names for preset key isolation & defaults.
  - `#433` (`9d7dae0`, @Pybsama): `importFromJson` payload validation, batch dedup, ID guards & in-process cache/index refresh.
  - `#436` (`e297774`, @Pybsama): `RulesSyncer` wildcard directory segments, symlinks/junctions & per-adapter deduplication.
  - `#437` (`2a6a2a9`, @sachinkrgarg): optional Atlara memory LLM preset (`ATLARA_API_KEY`).
  - `#438` (`d5b2b40`, @lijiamao1-blip): eliminated per-hit Orama re-indexing in `recordAccessBatch`.
  - `#439` (`0199ef2`, @lijiamao1-blip): persistent-mode SQLite `listRecent()` browse on empty queries.
  - `#440` (`30403f7`, @lijiamao1-blip): companion SQLite FTS5 CJK substring lexical index (`observations_fts_cjk`) with lazy dirty-row sync.
- **Local verification**: full `build`, `lint`, `npm audit signatures`, `check:mcp-registry`, `check:plugin-release`, `gate:memory-quality`, `gate:context-matrix`, `http-session-lifecycle-smoke.mjs`, `test:hook-stdin-file-smoke`, and full Vitest suite (`377` passed, `2` skipped; `3,505` tests passed, `2` skipped).

## v1.13.0 Release: Embodied Memory Core, Cross-Language IPC & Zero-Coupling Slimming (2026-12-13)

- **Public release verified across all 3 channels (`8f7cab1` / tag `v1.13.0`)**:
  - **GitHub Actions CI (Run `48995723600`)**: 7/7 cross-platform checks green (Linux, macOS, Windows, Docker, native-sqlite-node26, typecheck, mcp-registry-metadata).
  - **GitHub Release**: `v1.13.0` (`https://github.com/AVIDS2/memorix/releases/tag/v1.13.0`).
  - **npm**: `memorix@1.13.0` (`latest`, `dist.shasum = 29e964a157012d33a09f8ad59adb886d778a0891`, tarball `10.8 MB` / unpacked `40.2 MB`, Sigstore provenance `logIndex = 4371518709`).
  - **Official MCP Registry**: `io.github.AVIDS2/memorix@1.13.0` (`status: active`, `isLatest: true`, `publishedAt: 2026-12-13T14:11:58Z`, publish Run `48995869465` attempt #2 green).
- **Local verification**: full `build` (`build:runtime` ESM `285ms`), `lint`, `check:mcp-registry`, `check:plugin-release`, `gate:memory-quality`, `gate:context-matrix`, `test:hook-stdin-file-smoke`, `http-session-lifecycle-smoke.mjs`, and full Vitest suite (`376` passed, `2` skipped; `3,469` tests passed, `2` skipped).
- **Included milestones**:
  - **Reproducible Benchmark Suite (`11bec51`)**: added `scripts/benchmark-suite.mjs` (`npm run benchmark:suite`), `docs/BENCHMARKS.md`, light/dark benchmark SVGs in README, and exposed Bi-Temporal options (`validFrom`, `validUntil`, `supersededBy`, `asOf`, `includeExpired`) directly in `memorix/sdk`. Verified offline on Node 24/win32: 3.83 ms P50 lookup (1K docs), 0.0% Bi-Temporal stale leakage (100% `asOf` accuracy), 0.67 ms resident IPC round-trip (7.69× CLI hook speedup), 98.4% Autopilot token reduction, 0-write idempotent Markdown repeat projection.
  - **Route A Pi Decoupling (`cc5c790`, `8c6a192`)**: added official Pi thin-wrapper engine mode (`MEMORIX_MEMCODE_ENGINE=pi|auto|bundled`) in `src/cli/memcode-bootstrap.ts` targeting `@earendil-works/pi-coding-agent@1.10+` with automatic Memorix extension injection; decoupled `src/media/minimax.ts` and `src/cli/commands/media.ts` from `@memorix/ai` and locked zero `src/` → `packages/*` coupling via `tests/core/no-packages-coupling.test.ts` (shrinking core bundles by 66%–85%).
  - **Embodied AI & Edge Hardware Core (`0721a51`, `84c039f`)**:
    - Added domain-agnostic `MemoryAnchor` (`src/core/memory-anchor.ts`) enabling Git-free `createMemoryClient({ deviceId, environmentId, dataDir })` for robotics and edge devices.
    - Added SQLite migration `1.13-embodiment-metadata` persisting `SpatialContext` (`frameId`, `zone`, `location`, `pose`, `anchorEntity`) and `ExecutionOutcome` (`status`, `rewardSignal`, `taskId`, `note`) across SQLite, SDK, Sleep-Time reflection (auto-promoting failure/human-corrected trajectories to `procedural` skills), and Markdown projection.
    - Added cross-language local Memory IPC server (`src/runtime/memory-ipc.ts`, hosted in `serve-http.ts`) and zero-dependency Python/ROS2 client (`clients/python/memorix_ipc.py`, bundled in npm `clients/`) verified end-to-end across Node.js and Python 3.12 over Named Pipe / Unix Domain Socket.
- **Next milestone (awaiting operator go-ahead)**: `v2.0.0` Stage 2.3 — extract `packages/*` into standalone companion `@memorix/memcode` repository/package.

## v1.12.0 Release & Modernized Bilingual README (2026-12-12)

- **Bilingual README modernization (`77fcfe0`)**: refreshed `README.md`, `README.zh-CN.md`, and `llms.txt` to align with `v1.12.0` capabilities; added light/dark Hero banners (`assets/readme-hero.svg` + `assets/readme-hero-dark.svg`), light/dark architecture diagrams (`assets/readme-architecture.svg` + `assets/readme-architecture-dark.svg`), and highlighted the Terminal Workbench TUI (`assets/readme-tui-workbench.png`) alongside the `memorix memory project-md` tree.
- **Public release verified across all 3 channels (`ba7dbe1` / tag `v1.12.0`)**:
  - **GitHub Actions CI (Run `48975005521`)**: 7/7 cross-platform checks green (Linux, macOS, Windows, Docker, native-sqlite-node26, typecheck, mcp-registry-metadata).
  - **GitHub Release**: `v1.12.0` (`https://github.com/AVIDS2/memorix/releases/tag/v1.12.0`).
  - **npm**: `memorix@1.12.0` (`latest`, `dist.shasum = 392d739da7ffaa461018c25e398daf55c7c1119a`, Sigstore provenance `logIndex = 4370250863`).
  - **Official MCP Registry**: `io.github.AVIDS2/memorix@1.12.0` (`status: active`, `isLatest: true`, `publishedAt: 2026-12-12T14:42:00Z`).
- **Local verification**: full `build`, `lint`, `check:mcp-registry`, `check:plugin-release`, `gate:memory-quality`, `gate:context-matrix`, `test:hook-stdin-file-smoke`, `http-session-lifecycle-smoke.mjs`, and full Vitest suite (`373` passed, `2` skipped; `3,459` tests passed, `2` skipped).

## Post-1.11.1 Campaign 3 Completed: Bi-Temporal Invalidation, Markdown Projection & Resident Hook IPC (2026-12-12)

- **Bi-Temporal Invalidation & `RetrievalPolicy` consolidation**:
  - Added SQLite schema migration `1.12-observation-bitemporal` (`validFrom`, `validUntil`, `supersededBy` + `idx_observations_project_validity`) in `src/store/sqlite-db.ts` and persisted full bi-temporal lifecycle through `SqliteBackend`, `observations.ts` (`storeObservation`, `upsertObservation`, `resolveObservations`), and `orama-store.ts`.
  - Consolidated `computeRecencyBoost`, `isValidAtTimestamp`, `applyBiTemporalValidity`, `applyAdmissionPreference`, `applySurfacedDemotion`, `applyTemporalRangeFilter`, and `applyTokenBudget` into `src/core/retrieval-policy.ts` + `RetrievalFacade` (`asOf` time-travel & `includeExpired` opt-in).
  - Updated `src/memory/sleep-reflection.ts` to detect `validUntil <= now` expiration and exclude superseded/expired observations from Stage 1 clustering.
- **Transparent Auditable Markdown Projection (`memorix memory project-md` / `export-md`)**:
  - Added `src/memory/markdown-projection.ts` (`planMarkdownProjection` + `projectMemoryToMarkdown`) and wired CLI actions into `src/cli/commands/memory.ts` (`--out`, `--include-inactive`, `--dry-run`, `--json`).
  - Generates deterministic Obsidian/Git-friendly Markdown files (`INDEX.md`, `entities/`, `observations/`, `long-term/<kind>/`) with YAML frontmatter, Bi-Temporal metadata, Evidence provenance, bidirectional `[[wikilinks]]`, privacy filtering, and `.projection-manifest.json` idempotent incremental writes that preserve user-authored notes.
- **Local Resident IPC Hook Channel (Windows Named Pipe / POSIX UDS)**:
  - Added `src/hooks/ipc-protocol.ts`, `src/hooks/ipc-client.ts`, and `src/hooks/ipc-server.ts`; decoupled `executeHookRequest` in `src/hooks/handler.ts` (with `cwd`-scoped bounded cooldowns and daemon-safe `embeddingWriteMode: 'background'`) and optional `env` in `src/hooks/normalizer.ts`.
  - Wired fast IPC probing into `src/cli/hook-entry.ts` (10.76 KB bundle skips loading 7.76 MB `hook-runtime.js` when daemon is live) and `src/cli/commands/hook.ts`, with connect-before-stdin zero-loss fallback and `MEMORIX_HOOK_IPC=0` escape hatch.
  - Hosted `startHookIpcServer` inside `src/cli/commands/serve-http.ts` under `withBusinessRuntimeQueue()` with clean shutdown and POSIX `0o600` + stale-socket reclamation.
- **Status**: All planned campaigns (`plan/00`–`plan/05`) are 100% complete on `main` (release-ready for `v1.12.0` on operator approval).

## Post-1.11.1 Campaign 3: Memory Kernel Hardening, DerivedView Lifecycle & Sleep-Time Reflection (2026-12-12)

- **Community PR #432 (`octo-patch`)**: integrated MiniMax M4 direct Messages
  catalog & adaptive effort support (`708d925`), verified across `packages/ai`
  (50/50) and `packages/memcode` (74/74) suites.
- **Campaign 3A — `DerivedViewLifecycle` & SQLite disconnect safety**: removed
  destructive `closeDatabase(dataDir)` calls from `src/search/fts-view.ts` and
  `src/codegraph/derived-view.ts` so closing a derived view can never sever the
  shared authoritative SQLite handle; added `DerivedViewLifecycle` in
  `src/core/derived-view.ts`, wired it into `src/server/server-runtime.ts`
  (isolating `orama` reset in control-plane mode) and `codegraph-refresh`.
- **Campaign 3B — SQLite busy retry & canonical write outbox closure**: added
  `retrySqliteBusySync` in `src/store/sqlite-reliability.ts` and protected
  `SqliteBackend`, `CodeGraphStore`, `GraphSqliteStore`, `EvidenceCardStore`,
  and `LongTermMemoryStore` init/write transactions against transient
  `SQLITE_BUSY` contention. Fixed `tx.enqueueMaintenanceJob` pending payload
  updates & `vector-backfill` failed-job revival, extended `observation-project`
  to prune deleted `evidence_cards`, `observation_code_refs`, and LanceDB
  vectors, and wired canonical outbox jobs into deduplication, consolidation,
  retention, cleanup, JSON import, and Dashboard deletion.
- **Campaign 3C — `RuntimeContext` convergence & Sleep-Time Reflection**:
  converged hot-path `memorix_store` formation settings, `memorix_project_context`
  (`buildAutoProjectContext`), and `deferredInit` onto immutable
  `RuntimeContext`. Added `src/memory/sleep-reflection.ts` wired into the
  durable `MaintenanceJobWorker` (`kind: 'sleep-reflection'`) to cluster
  recurring project observations into provenance-backed `LongTermMemory`
  candidates (`procedural`/`semantic`) and idempotently mark superseded/stale
  `EvidenceCard` records without mutating canonical observations.

## Post-1.11.1 Campaign 2: MCP Server Decomposition & Native MCP v2 (2026-12-12)

- **Decomposed `src/server.ts` (5,896 lines → 90 lines)**: extracted shared
  contracts (`src/server/server-context.ts`), canonical project lifecycle
  runtime (`src/server/server-runtime.ts`, deduplicating alias migrations and
  initializing `teamStore` eagerly before tool registration), parameter
  coercion helpers (`src/server/tools/coercion.ts`), and 10 domain tool modules
  under `src/server/tools/` covering all 48 tools. Removed the previous
  `server.registerTool` monkey-patch in favor of a typed `ToolRegistrar`.
- **Native MCP v2 direct binding (removed v1↔v2 loopback bridge)**: refactored
  `src/server/modern-mcp-bridge.ts` to bind pre-compiled `zod/v4` JSON Schemas
  and `MemorixRuntime` directly onto `@modelcontextprotocol/server` v2
  `McpServer`, removing the in-process v1 `Client` + `InMemoryTransport`
  loopback entirely while keeping legacy HTTP sessions intact.
- **Trimmed `micro` tool profile (9 → 8 tools)**: moved the large multimodal
  `memorix_media` schema to `lite`+ (still installed by default via `memorix
  setup --mode lite`) to cut `tools/list` schema token overhead for compact
  coding-agent stdio sessions.

## 1.11.1 Stabilization & Repository Cleanup (2026-12-11)

- **Global planning & standards**: added the repository-level `plan/` directory
  (`plan/README.md` + `01`–`05` workstreams), replaced stale Windsurf rules with
  v1.11+ project standards, aligned `GEMINI.md` with `AGENTS.md`/`CLAUDE.md`
  (optional `memorix_session_start`, Autopilot-first), fixed `README.md`
  clone/build order, and cleaned stale local worktrees/branches/temp logs.
- **CI & release reliability**: moved heavy multi-thousand-record suites
  (`tests/stress/**`) behind `npm run test:stress`, restored bounded parallel
  execution (`vitest run --maxWorkers=2`) while keeping `sequential` isolated,
  injected `__MEMORIX_HEAP=1` in CI test runs to eliminate double Node cold
  starts, added `maxRetries` to `tests/server/mcp-discovery.test.ts` teardown
  for Windows `ENOTEMPTY`, added `check:plugin-release` to CI, and eliminated
  redundant double build+test runs in `.github/workflows/publish.yml`.
- **P0 runtime & security fixes**:
  - `src/memory/observations.ts`: `resolveObservations()` now commits canonical
    SQLite + projection outbox *before* mutating memory/Orama, consults SQLite
    under `largeCorpusLazyMode`, and deletes Orama docs with the canonical
    `makeOramaObservationId(projectId, id)` key; `updateObservationAdmission()`
    and `compactDetail()` avoid forcing full corpus hydration;
    `backfillVectorEmbeddings()` no longer drops non-active missing vectors.
  - `src/codegraph/store.ts`: chunked stale-symbol and snapshot deletion (400
    per batch) to prevent SQLite variable-limit failures, and replaced hot-path
    blocking `VACUUM` with non-blocking `wal_checkpoint(PASSIVE)`.
  - `src/config/toml-loader.ts` & `src/config/dotenv-loader.ts`: blocked
    `__proto__`/`constructor`/`prototype` prototype pollution in TOML parsing
    and prevented untrusted repository `.env` files from injecting protected
    host/control-plane security variables.
- **Hook latency & Issue #431**:
  - Removed the heap-respawn banner from `dist/cli/hook.js` and
    `dist/cli/hook-runtime.js` (`tsup.cli.config.ts`) and switched
    `src/cli/hook-entry.ts` to in-process dynamic import by default (Windows
    `PreToolUse` fast-path measured **63 ms** end-to-end).
  - Converted `plugins/pi`, `plugins/omp`, and `plugins/openclaw` hooks from
    blocking `spawnSync` to async `spawn` with `memorix-hook` preference,
    `__MEMORIX_HEAP=1`, bounded serialized telemetry queues, and removed the
    duplicate `tool_execution_end` handler in Pi and OMP.
- **Drift alignment**: synced `plugins/claude` and `plugins/codebuddy`
  `memorix-memory/SKILL.md` (`memorix_graph_context` + removed Claude-only text
  from CodeBuddy), fixed `claude-code.ts` path in `src/integrations/registry.ts`,
  and added missing `atlascloud`/`litellm` coverage in `image-loader.ts`,
  `dashboard/server.ts`, and `yaml-loader.ts`.
- **Community integration & `v1.11.1` release (verified 2026-12-12)**:
  - Integrated PR #434 (`agerescue`, non-Latin `suggestTopicKey` collision fix)
    and PR #435 (`HeyImBG`, root-commit and non-ASCII git path extraction) on
    `main` preserving original contributor commits/authors; thanked and closed
    both PRs.
  - Replied to and closed Issue #431 after `v1.11.1` shipped across all public
    channels. PR #432 (MiniMax M4) remains open for independent review.
  - Cleaned 94 stale remote `codex/*` and `worktree-*` branches on GitHub.
  - Verified `v1.11.1` across all public surfaces: GitHub CI 7/7 green on
    `e60ccd7` (Linux, macOS, Windows, Docker, native-sqlite, typecheck,
    mcp-registry-metadata), GitHub Release `v1.11.1`, npm `memorix@1.11.1`
    (`dist.shasum = a22bbe5b5d9cffb2e3ddd75621bb679fddcb7c41`, Sigstore
    provenance logIndex `4348609667`), and official MCP Registry
    `io.github.AVIDS2/memorix@1.11.1` (`status: active`, `isLatest: true`).
- **Local verification**: full `npm run build`, `npm run lint`,
  `check:mcp-registry`, `check:plugin-release`, full test suite (`365` passed,
  `2` skipped; `3,432` tests passed, `2` skipped in ~231s on Windows/Node 24),
  `http-session-lifecycle-smoke.mjs`, and `test:hook-stdin-file-smoke` all pass.

## 1.11.0 Community Integration (Release Candidate, 2026-12-06)

- Public baseline at start: npm and latest GitHub Release were `1.10.5`.
- Integrated locally on `codex/integrate-dec3`: community PRs #412–#421,
  #424, and #426, retaining their original commits/authors. #420 conflicts
  were resolved by combining LiteLLM and Morse configuration; LiteLLM no
  longer sends `drop_params` in request bodies and unknown `/v1/models` aliases
  are not presented as embedding models.
- Hardened MiniMax H3's China endpoint to `api.minimaxi.com`; generated model
  metadata keeps zero as the existing unpriced sentinel, not a free-price claim.
- Fixed #425/#426's vector-backfill race, #422/#424's missing HTTP MCP type,
  and #423's Antigravity cold-start path. The new hook command is a 4.8 KB
  launcher plus a 7.71 MB lifecycle runtime; one local Windows PreToolUse
  smoke returned the expected allow response in about 150 ms. Installers must
  be rerun after upgrading to refresh Antigravity's generated hook command.
- Current open discussions #327 (security report, still lacks exact version,
  package hash, vendor report ID, or quarantined sample), #313 (hosted backend),
  and #49 (external agent reachability) remain open by design; prior replies
  explain the evidence needed or the local-canonical integration boundary.
- Local verification: the final focused rerun passed 199 tests; a broader
  focused run passed 270 tests. `npm run lint` and full
  `npm run build` passed. Full suite: 366 files passed, 3 skipped; 3,419 tests
  passed, 5 skipped. One Windows `mcp-discovery` teardown hit the known
  temporary-directory `ENOTEMPTY` race and its isolated rerun passed 3/3.
- 1.11.0 is published and verified across all public surfaces: npm
  `memorix@1.11.0` (`latest`, shasum
  `3cff3fb1fb64d3cdb8b9c52650d0c5c2aabac209`), GitHub Release `v1.11.0`, and
  the official MCP Registry record. The 1.11 P2/P3 architecture work remains
  active.

## Architecture Audit and 1.11 Refactor Baseline (2026-11-05)

### Community maintenance, 2026-11-26

- Reviewed #406 (memory CLI topic-key help), #407 (relative binding expiry
  fixtures), #408 (legacy HTTP disconnect cleanup), #409 (stateless project
  detection cache), and #410 (scoped Lance identities).
- Integrated the five contributions on `codex/community-nov26`, retaining
  contributor commits. Resolved shared imports and preferred #407's relative
  expiry over #410's fixed-year workaround.
- Hardened #410: preserve same-number vectors in different projects, support
  scoped deletion, and reject a mislabelled vector before canonical hydration.
  Automatic deletion based only on a mismatched numeric ID was removed.
- Hardened #408: protect queued/running POSTs, ignore late close events after
  cleanup, and reject timer-overflow configuration.
- Built HTTP smoke passed: silent disconnect gets 404 expired; connected,
  POST-only, active-after-close, and reconnected clients remain usable. Three
  non-Git stateless discoveries measured 350ms, 5ms, and 4ms locally.
- Preparing 1.10.5 after full local validation. The 1.11 P2/P3 architectural
  remainder is still open; these maintenance fixes do not complete that goal.
- Local gates passed: 363 test files / 3,364 tests, 5 tests skipped;
  typecheck, build, production HTTP smoke, and dependency signatures
  (557 packages, 95 attestations) passed. Release visibility is verified
  separately after publishing.

- [x] Audited the current tree, runtime entrypoints, persistence/index paths,
  recent issue history, npm download data, and current agent-memory ecosystem.
  The dominant risk is boundary coupling between canonical SQLite records,
  derived views, retrieval policy, host adapters, and maintenance jobs.
- [x] Updated `docs/ARCHITECTURE.md` with the Memory Kernel, Runtime Facade,
  Derived View, RetrievalPlan/Receipt, and MaintenanceResult target contracts.
  Added ADR-017 and updated the module/roadmap documents.
- [x] Added the first executable kernel slice: `src/core/retrieval-contracts.ts`
  normalizes retrieval input before Orama/FTS/Lance selection. The focused
  contract and search regression tests pass.
- [x] 1.11 P1 slice: `RuntimeContext` validates a resolved project and freezes a
  per-request config snapshot; CodeGraph context uses it. Lance now has a
  concrete `DerivedView` adapter with status/refresh/rebuild/compact/close,
  and the Orama bridge writes through that adapter. Non-finite retrieval
  numeric inputs are normalized before searching.
- [x] 1.11 P1 derived-view and host boundary slice: FTS5, Orama, Lance, and
  CodeGraph expose the common lifecycle; the `src/core` dependency direction
  is now guarded by a test; `MaintenanceResult` is defined in the kernel and
  rejects invalid progress before it reaches SQLite. Maintenance progress is
  durable in SQLite. The main MCP server captures an immutable `RuntimeContext`
  at bind/activation/switch boundaries and CodeGraph host paths consume its
  frozen config snapshot.
- [x] 1.11 P1 remainder slice: expose a single receipt registry for derived
  views. Remaining dashboard/diagnostic paths that inspect raw index state are
  tracked separately from the kernel contract.
- [x] 1.11 derived-view adapters: SQLite FTS5 and Orama now expose the common
  `DerivedView` lifecycle with explicit status, rebuild/refresh, compact, and
  close behavior; CodeGraph now exposes the same lifecycle over Lite refresh
  and SQLite compaction. Focused tests cover stale/missing and shutdown states.
- [ ] 1.11 P2: route observation, Git, and explicit MCP writes through one
  canonical write pipeline with an idempotent derived-work outbox.
  Observation inserts and topic-key updates now commit vector backfill,
  qualification, and claim derivation jobs with the source row. Failed topic
  updates or linked-record callback failures preserve the previous Orama result.
  Maintenance jobs persist
  attempted/succeeded/failed/remaining progress; project-level work completes
  only after the worker confirms no missing vectors remain. CodeGraph/evidence
  projections now have an idempotent `observation-project` outbox job with
  immediate-success acknowledgement and isolated retry; other canonical write
  entrypoints still need the same audit.
- [x] 1.11 P2 active-job race: a write arriving while a deduplicated job runs
  now requests one follow-up pass in the same SQLite row. Completion, retry
  exhaustion, lease recovery, and recurring-job reschedule preserve that work;
  provider cooldown remains bounded. Existing maintenance rows migrate by
  adding a defaulted `rerun_requested` column.
- [x] 1.11 P2 lifecycle projection slice: `resolveObservations()` and
  `updateObservationAdmission()` now register `observation-project` work in
  the same canonical transaction as the lifecycle mutation. Successful
  evidence projection acknowledges the job; failed projection leaves it
  pending for maintenance retry. Git ingest, hooks, and explicit MCP writes
  already inherit this through `storeObservation()`.
- [ ] 1.11 P3: move ranking, freshness, provenance, admission, abstention, and
  progressive disclosure into one RetrievalFacade. The current slice attaches
  each result to its own diagnostics and derived-view receipt; compact search,
  SDK, TUI search, search-index probes, TUI chat, and workset assembly consume
  request-scoped state.
  Feedback policy now uses the active canonical data directory and reports
  feedback omissions separately from embedding fallback. The existing 20-case
  offline task matrix passes 20/20 with a fresh 40k store gate, but it does not
  establish improvement on unseen live issue-resolution tasks or remote vectors.
- [x] 2026-11-11 local regression evidence: 356 files passed, 3 skipped;
  3323 tests passed, 5 skipped; build passed. The 40k gate passed with 32.8ms
  warm SDK search, 280.6ms HTTP MCP cold search, 421.6MB peak RSS, and all
  persistence checks. These are local Windows/Node 22 measurements.
- [x] 2026-11-11 remote main integrity repair: malformed Git Data API merge
  tree was corrected in #388; remote main now contains 1820 blobs and all
  source/test/docs files. #389, #390, and #391 are merged.
- [x] 2026-11-05 Windows/Node 22 offline 40k gate: 40,000 seeded records,
  74.6s seed, 33.6ms warm SDK search, 418.7ms HTTP MCP cold search,
  411.8MB peak RSS, and successful SDK/HTTP/hook persistence checks.
- [x] The earlier GitHub billing lock no longer prevents Actions from starting:
  #410 ran Ubuntu/Windows, typecheck, native Node 26 SQLite, and Docker checks
  successfully on 2026-11-24. Use live CI results for new releases; the earlier
  local publishing workaround remains historical release evidence.
- [x] #397 embedding transport failures now retry on the existing bounded
  backoff ladder. Timeout and caller cancellation remain terminal, and
  `retry=false` skips transport retries.
- [x] #398 API embedding-cache restore now yields every 32 records through the
  timer phase and begins after provider initialization. A same-process cache
  hit is recognized while disk restoration is still pending, preventing a
  duplicate embedding request.
- [x] Release integrity guard: `.github/workflows/publish.yml` now runs for a
  published GitHub Release as well as manual dispatch, and release events force
  the npm publish/visibility gate before MCP Registry publication.
- [x] 2026-11-11 `memorix@1.10.3` published from the existing `v1.10.3` tag
  using the configured npm bypass-2FA token. Registry verification reports
  `latest=1.10.3`, shasum `46410b77e0808be58d445bdf2abafdac4f7ba718`.
  The local publish ran the tag build and full tag suite first; npm's
  `prepublishOnly` was bypassed only because its audit step incorrectly tries to
  resolve private workspace `@memorix/ai` from the public registry.
- [x] Issue #385 safety fix: consolidation now tokenizes Unicode letters and
  numbers, treats two empty fingerprints as unrelated, and retains exact
  Korean duplicate consolidation. Automatic retention, consolidation, and
  long-term maintenance re-check `memory.autoCleanup` at execution time and
  complete without mutation when it is disabled.
  The last published source/tag/release and npm package are at 1.10.4. The
  official MCP Registry record is also 1.10.4 after direct publisher release;
  only GitHub Actions automation remains blocked by billing lock.

## 1.10.4 Release Closeout (2026-11-18)

- [x] Merged #399: embedding transport retries and bounded timer-yielding API
  cache restoration for the #397/#398 incidents.
- [x] Merged #395: configurable CJK Lance neighbor ordering with hybrid
  fallback.
- [x] 1.11 P1 remainder slice: retrieval health receipts now use the
  kernel-owned `DerivedViewRegistry` for stable names, replacement, snapshots,
  and reader failure isolation. FTS, Orama, and embedding receipt assembly no
  longer constructs the named view map ad hoc.
- [x] 2026-11-19 verification after #402 and #403: 360 test files passed,
  3 skipped; 3,340 tests passed, 5 skipped. The only full-suite failure was the
  known Windows temporary-directory cleanup race in `mcp-discovery`; isolated
  rerun passed 3/3.
- [x] Synchronized package, plugin, server metadata, changelog, and release
  documentation at `1.10.4`.
- [x] Validation: typecheck, build, 40 focused tests, and the full local suite
  (3330 passed, 5 skipped; one Windows temp-directory cleanup race passed on
  isolated rerun).
- [x] Published npm `memorix@1.10.4` and verified the official registry
  (`dist.shasum=7140e1126f8754b4bbadcd89945754d0304e8293`). Created tag
  `v1.10.4` and GitHub Release after npm visibility completed.
- [x] Published `io.github.AVIDS2/memorix` version `1.10.4` directly with the
  official MCP publisher and verified the live Registry record and npm package
  version both report `1.10.4`.


## 1.10.3 Patch and Runcrate (2026-11-05)

- Issue #365 identified unbounded LanceDB metadata growth from one-row commits,
  absent compaction, and cold-start re-embedding after cache eviction. The patch
  batches individual writes, optimizes periodically, checks persisted vector
  IDs before backfill, and adds `memorix repair index` for existing tables.
- PR #366 (Hermes skill paths) and PR #368 (MCP structured results/card) are
  merged into the patch baseline. PR #369 and the release commit passed all
  seven CI checks. Tag `v1.10.2`, npm with provenance, the MCP Registry, and
  GitHub Release are published from `d1bb6fa`.
- Local TypeScript checks and build pass. Full suite: 345 files passed,
  3 skipped; 3,240 tests passed, 5 skipped.
- PR #367 adds native MCP setup for Pi 1.0+ at project `.pi/mcp.json` and user
  `~/.pi/agent/mcp.json`, with stdio/HTTP/none modes. The extension lifecycle
  capture and generated shared skills remain. PR #367 was merged as `f631ad9`
  after the patch tag and is not in the 1.10.2 package. Its combined commit
  passed seven CI checks; local typecheck and 104 focused tests also passed.
  One local full-suite run hit a Windows Vitest temporary SSR-cache `ENOENT`
  after 2,577 passing tests; representative files passed on an isolated rerun.
- PR #372 adds the opt-in Runcrate memory LLM preset with isolated key
  resolution and OpenAI-compatible routing. It was locally verified with 185
  focused tests and merged before this release.
- Issues #371, #373, #374, and #375 are fixed in the current release candidate.
  Local build, typecheck, and full suite pass: 348 files passed, 3 skipped;
  3,283 tests passed, 5 skipped. GitHub Actions currently fails before any job
  step starts, so the remote runner outage is recorded separately from code
  verification.

## Current Product State

- `1.10.3` was the prepared patch release on the 1.10 line. It addressed
  LanceDB semantic-index growth and two agent integration defects.
- `1.10.4` is the current released version with embedding transport recovery,
  startup cache responsiveness, and CJK vector-order retrieval.
- The release keeps the canonical Dashboard Memory Map, removes the obsolete
  renderer/dependencies, makes reachable capabilities visible, and preserves
  the old MCP clients while adding the modern 2026-07-28 core contract.
- SDK, CLI, hooks, and HTTP MCP share SQLite as the canonical flat data store.
  Large-store startup hydration uses bounded Orama batches so health remains
  responsive without rebalancing the index once per row.
- MCP profiles are currently `micro=9`, `lite=21`, `team=29`, and `full=48`.
  Setup installs `lite`; advanced and compatibility tools remain opt-in so the
  default agent context stays small.
- Contributor PR #260 was closed as superseded because its unlocked timeout
  fallback is unsafe; its diagnosis is credited and the stronger fail-closed fix
  shipped in 1.8.5. WorkBuddy PR #204 and continuation PR #266 are merged with
  their authorship retained; Star History PR #265 is also merged.
- Release verification is green: MCP v2 direct tests, legacy and modern
  stdio/HTTP smoke, background concurrency smoke, P3/P4/P5/P6 suites,
  `npm run lint`, the sequential low-memory build, the full local regression,
  and all 7 remote CI checks passed. Live embedding tests remain intentionally
  skipped when their environment flag is absent.

## 1.9.11 Release Closeout (2026-10-17)

- [x] Root package metadata, lockfile, MCP Registry metadata, plugin manifests,
  and changelog entries are synchronized at `1.9.11`.
- [x] The release contains the merged 1.9.x maintenance fixes and the
  independently validated API Route and session-label contributions listed
  below.
- [x] Tag `v1.9.11`, npm `memorix@1.9.11`, the official MCP Registry record,
  and the GitHub Release are published from commit `5aad490`.

## 1.9.12 Release Closeout (2026-10-18)

- [x] The publish workflow verifies npm registry signatures before build and
  test, and fails closed instead of retrying without provenance.
- [x] Opt-in background npm updates disable lifecycle scripts during install.
- [x] Full local and remote release gates passed; `v1.9.12`, npm,
  MCP Registry, and GitHub Release are published from commit `d5d8b5f`.
- [x] Begin the 1.10 contract-convergence iteration from the roadmap.

## 1.10 Iteration Started (2026-10-18)

- [x] Context governance receipts now expose freshness, trust, quality, conflict,
  and evidence count for every optional-evidence decision. The agent-facing
  prompt and MCP tool schemas remain unchanged.
- [x] Focused Workset, governor, graph-context, CLI context, and MCP profile
  tests pass (54 tests).
- [x] Context receipts now also expose retrieval mode, code provider, fallback
  reason, optional candidate count, selected count, and omitted count. The
  auto-context and context-pack surfaces pass their known retrieval state.
- [x] Budget omissions now carry up to three stable sample IDs per category,
  without storing raw evidence content in the receipt.
- [x] Initial retrieval baseline recorded on Windows Node 22.22.3, 1,000
  records, 20 hot SDK runs, embeddings/LLM disabled: specific query p95
  9.629ms and broad query p95 12.079ms. This is a local lexical baseline,
  not a cross-platform SLO.
- [x] The same benchmark at 10,000 records produced seed/index 12.633s,
  specific query p95 17.259ms, and broad query p95 125.991ms. Broad retrieval
  growth is now a measured 1.10 performance concern.
- [x] At 40,000 records the same Windows hot SDK benchmark produced seed/index
  45.658s, specific query p95 2.187ms, and broad query p95 84.462ms. The
  specific path is sensitive to hot-cache/query distribution; broad retrieval
  remains the stable capacity signal.
- [x] The large-store gate now requests the bounded MCP receipt and records
  receipt assembly separately from end-to-end request time. On Windows Node
  22.22.3 with 40,000 records, MCP context was 573.561ms end to end and
  receipt assembly was 7ms; the gate passed with 428.7MB peak RSS, 318.202ms
  cold MCP search, 2.733s hook write, and 157.485ms SDK reopen.
- [x] Runtime/project binding now returns a privacy-safe `structuredContent.binding`
  receipt from `memorix_session_start`. It records resolved state, binding
  source, explicitness, project ID, hashed project root/data directory, and
  transport across legacy and stateless HTTP; focused server, legacy HTTP, and
  modern bridge tests pass without exposing raw paths or session handles.
- [x] The binding receipt now also records verified Git remote state (hash and
  sanitized host) plus handle lease/expiry state and timestamps. Stateless
  handle creation uses the project data directory, so a handle cannot redirect
  the next request to the control-plane base database. Focused binding, serve
  mode, modern bridge, and startup tests pass.
- [x] The adapter registry now generates schema version 1 capability manifests
  for all 19 agent targets. It covers transport/command, artifacts, hook
  lifecycle, rules/skills/guidance, scope, lifecycle actions, host-version
  evidence, runtime requirements, and generation sources. Setup targets are
  derived from the registry; Qwen is recorded as a hooks-only target rather
  than a false full-setup target. Registry, setup, doctor, and integration
  regressions pass.
- [x] Agent doctor now includes manifest-derived transport observations, expected
  artifact categories, lifecycle support, registry source, and parity issues.
  Host-specific lanes remain explicitly skipped when the generic doctor has no
  reliable artifact check; Qwen is recognized as hooks-only instead of being
  treated as a complete MCP setup.
- [x] Agent doctor now performs concrete artifact checks for stable rules and
  hook paths, including project/global scope and file existence. Package and
  skill roots remain explicit manifest-only data until an install-root contract
  makes those checks reliable.
- [x] The memory ownership matrix is now canonical in
  `docs/1.3-MEMORY-ARCHITECTURE.md`. It records writer, verifier, default reader,
  and promotion rules for Observation, Reasoning, Claim, Wiki/Workflow,
  Session/Team, Long-term Memory, and CodeGraph, while keeping Task Workset as
  a derived delivery view.
- [x] The existing evaluation harness now defines a 20-case 1.10 task matrix
  and a stable 15-metric contract across continuity, retrieval, safety, runtime,
  and integration. `npm run gate:context-matrix` validates the contract, while
  `npm run gate:context-runtime` executes the matrix against real runtime paths.
- [x] The 1.10 runtime matrix passed 20/20 on Windows Node 22.22.3 with
  embeddings/LLM disabled. Hit precision/recall and stale/conflict rejection
  were 1.00/1.00, abstention precision was 0.95, matrix p50/p95 was 2ms/255ms,
  and peak RSS was 428,867,584 bytes.
- [x] The packed 40k large-store gate passed with seed/index 45,571.959ms,
  SDK search 30.378ms, MCP context 518.983ms, receipt assembly 6ms, peak RSS
  409.0MB, hook 2,634.153ms, and SDK reopen 85.095ms.
- [x] The 100k capacity gate passed with seed/index 113,048.097ms, SDK search
  39.71ms, MCP context 1,099.809ms, receipt assembly 7ms, peak RSS 409.4MB,
  SQLite disk count 100,002, and reopened count 100,001.
- [x] The existing session replay baseline is recorded: embeddings disabled,
  4/4 fixed questions hit, max turn 277 tokens, 0 over-budget turns, and
  session dedup reduced duplicate displays from 25% to 18.75% without losing
  hits. This covers only the mapped continuity/retrieval baseline cases.
- [x] The HTTP control-plane `/health` response now exposes the same privacy-safe
  binding receipt with `transport: dashboard`, verified project/data-directory
  hashes, and Git remote state.
- [x] Retrieval receipts now cross the compact engine, MCP search, and CLI JSON
  search surfaces. They record schema version, actual mode, candidate/result/
  selected/omitted counts, token-budget omissions, fallback reason, token count,
  and elapsed time without query text, raw memory content, or local paths.

## 1.10.0 Release Closeout (2026-10-23)

- [x] Root package metadata, `server.json`, plugin release manifests, and
  `CHANGELOG.md` are synchronized at `1.10.0`.
- [x] Release PR #358 merged as commit `f2b7555`; all 7 remote release checks,
  full local regression, package smoke, 40k/100k capacity gates, and npm
  signature checks passed.
- [x] Tag `v1.10.0`, GitHub Release, npm `memorix@1.10.0`, and official MCP
  Registry `io.github.AVIDS2/memorix@1.10.0` are published. npm integrity is
  `sha512-Eyxg9TwkYef4YfmUG3xcB/4y6lqsJQxMStK3QJW51AF6Nb6k8MHoPKyzG0XuyYOTjiAUNA5h9DIAsV3W1KuCiw==`.

## 1.10.1 Release Closeout (2026-10-23)

- [x] Contributor PR #359 was revalidated on the current 1.10.0 main line and
  integrated through PR #361 (`6558c8f`). Cheaper Inference is opt-in, uses a
  dedicated key, and preserves the embedding/memcode provider boundaries.
- [x] The original #359 was closed as superseded with the author attribution
  preserved in the integrated commit.
- [x] The provider and derived-view receipt hardening are now staged in
  `CHANGELOG.md` as `1.10.1` release content.
- [x] Release PR #363 merged as commit `7c51d34`; all 7 release checks,
  full regression, build, package smoke, and npm signature audit passed.
- [x] Tag `v1.10.1`, GitHub Release, npm `memorix@1.10.1`, and official MCP
  Registry `io.github.AVIDS2/memorix@1.10.1` are published. npm integrity is
  `sha512-Ic2xYLW/22KhnfX9/8/hJMeI+mPAdxR/TudcsH2ZpaCx74T5b+m3xdeOnyfHRnlbW/vXKqB31ezS6puVHLiZBQ==`.
- [x] Derived-view receipt hardening now reports FTS, Orama, embedding, and
  CodeGraph generation/freshness/rebuild status/failure reason through the
  bounded context and retrieval receipts. This is also unreleased and must be
  included in the next package release.
- [x] The reproducible hot SDK benchmark was run at v1.9.11 and current 1.10
  main with 1,000 records and 20 runs: specific p95 9.283ms -> 8.925ms and
  broad p95 12.301ms -> 12.298ms. This is a no-regression baseline, not an
  SLO or a statistical performance claim.

## 1.9.x Maintenance and Ecosystem Closeout (2026-10-16)

- [x] Issue #330 was implemented through PR #333 (`477e968`) and merged in
  `17ec78a`. The in-memory
  Orama index preserves Latin tokenization and adds bounded CJK character
  unigrams/bigrams for Chinese, Japanese, and Korean queries. The standard
  `npm test` entry was also restored by removing the unsupported Vitest 5
  `--minWorkers=1` flag. Local lint/build/focused tests and the full suite
  pass; Ubuntu, Windows, macOS, Docker, typecheck, Node 26, and registry CI
  all pass. #330 is closed.
- [x] Issue #328 and the existing #3/#322-#325 fixes were implemented through
  PR #331 (`82e05b0`) and merged in `f9331a8`. Its Node 26 hook smoke and
  complete cross-platform CI pass; GitHub closed the linked issues after merge.
- [x] The 2026-10 ecosystem scan used `last30days-skill` v3.28.0 plus Tavily.
  The strongest signals were bounded on-demand retrieval, progressive
  disclosure for MCP/skills, and explicit provenance/freshness against memory
  or context poisoning. Memorix already has admission, evidence, feedback,
  freshness, retention, and abstention primitives, so no speculative trust
  score subsystem was added; the next useful work is exposing those existing
  signals more consistently in receipts and operator views.
- [x] #320 API Route provider contribution was independently validated and
  merged in `ea3ce86`; it remains opt-in and does not change the default model
  or embedding paths. #329 was also independently reviewed and merged in
  `d13cfa6`.
- [x] PR #344 (`ed7f0df`) adds MiniMax M3.1 Flash support across the AI package
  and memcode: direct global/China metadata, provider-specific thinking
  normalization, the verified OpenRouter free route, legacy model lookup
  compatibility, and Flash as the memcode default. Its 7/7 CI passed; no live
  inference or unverified OpenCode route was claimed.
- [ ] #297 is an external awesome-list submission rather than repository code
  work. #327 still lacks reproducible package/security evidence; #313 and #49
  remain integration-boundary discussions.

## 1.9.5 Closeout (2026-09-20)

The release is `v1.9.5` on `main` (`658231f`). The release gates below are
complete. Detailed acceptance criteria and the public issue/PR disposition live in
[docs/KNOWN_ISSUES_AND_ROADMAP.md](docs/KNOWN_ISSUES_AND_ROADMAP.md).

- **[x] P1 HTTP control-plane boundary and lifecycle:** loopback default,
  explicit non-loopback security policy, body limits, synchronous listen
  failures, supervised background startup, and shutdown cleanup shipped.
- **[x] P1 project isolation:** graph persistence, Dashboard, MCP, and legacy
  graph migration now carry project ownership.
- **[x] P1 migration safety:** observation and subdirectory migrations are
  locked/atomic, project-aware, and fail closed on malformed source data.
- **[x] P1 store ownership and SQLite concurrency:** SDK sibling lifetimes,
  sync ID allocation/tombstones, stale lock ownership, and release contracts
  have regression coverage.
- **[x] P2 capacity budgets:** dashboard/team query caps, failed-job retention,
  embedding cache budgets, and long-lived project cache eviction shipped in
  merge commit `3a3dd49` through PR #306. The full local regression, real
  background-start smoke, and all seven remote CI checks passed.

## 1.9.x Capacity Slice (2026-09-21)

- [x] TeamStore agents, locks, tasks, and inboxes are SQL-limited to 100 rows
  by default and 500 maximum; task/agent detail queries remain separate.
- [x] Completed maintenance history is retained for 7 days and failed
  diagnostics for 30 days, both covered by retention tests.
- [x] API, FastEmbed, and Transformers embedding caches enforce byte budgets;
  FastEmbed rejects oversized cache files before loading them.
- [x] HTTP project-directory, TeamStore, and Dashboard store caches use bounded
  LRU-style maps instead of growing for every requested project.
- [x] Local verification: lint, build, focused capacity tests (139 passed), and
  full regression (331 files / 3149 tests passed / 4 live embedding skipped).
- [x] Remote verification: Linux, macOS, Windows, Docker control plane, Node 26
  SQLite, typecheck, and MCP metadata checks all passed in PR #306.
- [x] Large-store gate: 40,000 records passed on Windows/Node 22 with
  51.4 s seed/index, 25.4 ms lexical search, 129.8 ms SDK reopen, 408.7 MiB
  peak RSS, durable HTTP/MCP/hook writes, and no failed checks.

## 1.9.x Task Continuity Ledger (2026-09-21)

- [x] Added a project-scoped append-only SQLite ledger for task, requirement,
  decision, verification, risk, and outcome events.
- [x] Added grouped MCP/CLI operations (`start`, `record`, `show`, `list`,
  `close`) with bounded inputs, credential redaction, and project isolation.
- [x] Added optional `taskId` loading to Project Context so the bounded Workset
  includes continuity without changing the default prompt budget or micro tool
  profile.
- [x] Added storage, Workset, MCP, profile, and HTTP integration tests.
- [x] Added a deterministic outcome projection and replay cases for validated,
  at-risk, in-progress, and unverified task states. The projection is visible
  in structured receipts only; it does not rewrite memory relevance.

## 1.9.6 Release Closeout (2026-09-22)

The release is `v1.9.6` on `main`. PR #312 merged the infrastructure closeout
after the full Ubuntu, Windows, macOS, Docker, typecheck, native SQLite, and MCP
metadata gates passed.

- [x] Version metadata, Registry metadata, plugin manifests, changelog, and
  current product-line documentation are synchronized at `1.9.6`.
- [x] Local full regression and MCP/HTTP/background smoke verification passed.
- [x] The release keeps the 1.9.x line; no 1.10 version jump was introduced.

## 1.9.7 Release Closeout (2026-09-28)

- [x] Merged contributor PR #315: transient `SQLITE_BUSY` during FTS5 setup is
  retried before the handle is marked unavailable.
- [x] Merged contributor PR #316: runtime embedding failures use the durable
  lexical search path for large stores instead of returning a silent empty set.
- [x] Follow-up coverage also treats provider disappearance and runtime vector
  dimension mismatch as embedding-unavailable states, preserving the same
  lexical fallback contract.
- [ ] The full local regression still has two unrelated non-Git CLI prompt
  assertions in `tests/integration/release-blockers.test.ts`; the affected
  search/fallback suites and typecheck pass.
- [x] npm, GitHub Release, and the official MCP Registry publish workflow are
  synchronized at `1.9.7`.

## 1.9.8 Release Closeout (2026-10-02)

- [x] Closed #318 through PR #319: generated OpenCode plugins now support the
  v2 default `id`/`setup` contract while retaining v1 compatibility.
- [x] Added event subscription, tool-hook, cleanup, and host session-ID
  coverage for the generated v2 plugin.
- [x] PR #319 passed Ubuntu, macOS, Windows, Docker, typecheck, native SQLite,
  and MCP Registry metadata checks before merge.
- [x] npm, GitHub Release, plugin manifests, and the official MCP Registry
  manifest are synchronized at `1.9.8`.

## 1.9.9 Release Closeout (2026-10-02)

- [x] Merged contributor PR #314: added an opt-in Requesty OpenAI-compatible
  memory/embedding provider with provider-specific key isolation and no new
  dependency.
- [x] Independent verification passed: full build, focused provider/config
  tests (136 passed), and full regression (336 files passed, 2 skipped; 3179
  tests passed, 4 skipped).
- [x] npm, GitHub Release, plugin manifests, and the official MCP Registry
  manifest are synchronized at `1.9.9`.

## 1.9.10 Release Closeout (2026-10-08)

- [x] Merged #321 through PR #326: OpenCode 1.x now accepts the dual plugin
  export, receives lifecycle/file/command/message events through its generic
  `event` hook, and gets the Windows timeout mitigation.
- [x] PR #326 passed Ubuntu, Windows, macOS, Docker, typecheck, native SQLite,
  and MCP Registry metadata checks.
- [x] npm, GitHub Release, plugin manifests, and the official MCP Registry
  manifest are synchronized at `1.9.10`.

## 1.9.6 Infrastructure Closeout (2026-09-22)

- [x] Added leased, observable SQLite handle registry with idle LRU eviction;
  HTTP dashboard/team/runtime caches release leases on eviction and shutdown.
- [x] Added bounded HTTP session admission (`MEMORIX_MAX_HTTP_SESSIONS`),
  SQLite/runtime/session/event-loop health fields, and MCP binding root/expiry
  indexes.
- [x] Kept the official modern MCP per-request protocol server while pooling
  project business runtimes behind a bounded reference-counted pool keyed by
  shared data directory plus project root. The legacy singleton business layer
  is reactivated before each business call and protected by a request gate;
  long-lived SSE GET streams do not occupy it.
- [x] Extended continuity with verification obligation IDs, risk-aware outcome
  state, idempotency keys, and immediate transactions for the event cap.
- [x] Added a privacy-safe orchestrator effect ledger and structured pipeline
  trace fields for attempts, risk tiers, effect keys, and bounded memory refs.
- [x] Added the deterministic cross-session memory quality gate and package
  script `npm run gate:memory-quality`.

### New GitHub work

- **#301 / #303:** merged through #305 and shipped in 1.9.5. Explicit
  `--mcp http` now configures Grok and packaged agents for one HTTP control
  plane; native setup and background smoke passed.
- **#302 / #304:** merged through #305 and shipped in 1.9.5 after scope-aware
  tombstone handling, cross-project ID remapping, explicit per-user namespace
  validation, and mixed-project SQLite tests.
- **#300:** Atlas Cloud memory preset is being carried through the 1.9.x
  closeout with isolated configuration tests and the normal CI gate; it is an
  optional provider path and does not change the default.
- **#283:** resolved as documentation-only; the OpenAI-compatible OrcaRouter
  example and fixed-model/fallback guidance are now in `docs/CONFIGURATION.md`.
- **#297:** external awesome-list request, dependent on the other repository's
  contribution workflow, not a Memorix code blocker. #49 and #3 remain external
  integration proposals with no
  host contract that Memorix can verify locally.
- **#313:** hosted memory backend proposal remains an RFC/integration lead; any
  implementation must use the existing provider-agnostic sync contract and keep
  local SQLite canonical.
- **#314:** merged and shipped in `1.9.9` after independent full-build and
  full-regression verification; the provider remains opt-in and local SQLite
  remains canonical.
- **#320:** API Route provider contribution was independently verified with
  lint, build, 139 focused tests, and the full regression (337 files passed,
  2 skipped; 3197 tests passed, 4 skipped). It remains open because GitHub's
  merge endpoint returned an internal error twice; no code change has been
  applied from it to `main`.
- **#321 / #326:** merged and shipped in `1.9.10`; the dual export now supplies
  `server`, v1 events use the generic `event` hook, and Windows hook delivery
  uses a 30-second timeout mitigation.
- **#318 / #319:** merged and shipped in `1.9.8`; OpenCode v2 plugin loading
  now supports the default `id`/`setup` contract while preserving v1 clients.

## 1.8.7 CodeGraph Main Line (2026-09-02)

The published release is the CodeGraph foundation upgrade. Its single
canonical plan and acceptance contract is [docs/1.8.7-CODEGRAPH.md](docs/1.8.7-CODEGRAPH.md).
The work is deliberately split into P0 through P6:

- P0: deterministic relation-accuracy and performance baseline.
- P1: TypeScript/JavaScript/TSX AST parsing with honest Lite fallback.
- P2: source-backed definitions, references, calls, imports/exports,
  inheritance, and test relations.
- P3: atomic semantic-slice updates, affected dependency closure, and failure
  recovery.
- P4: one task-shaped Agent context receipt instead of provider-specific
  orchestration.
- P5: validated SCIP/external-provider normalization without configuration
  takeover.
- P6: Dashboard, cross-platform, scale, precision, latency, and user-facing
  smoke acceptance.

Local development uses Node/npm directly on E:. Docker is reserved for hosted
CI/VPS deployment and is not part of local verification.

### 1.8.7 Release Evidence

- TypeScript Compiler API indexing is persisted with source-backed symbols,
  imports/exports, references, calls, inheritance, test edges, parser errors,
  and bounded task context. Unsupported languages retain Lite structural facts.
- Incremental refresh re-indexes local import dependents and replaces semantic
  slices atomically. Compiler failure leaves Lite facts usable and reports a
  partial/failed semantic state instead of claiming readiness.
- The Dashboard exposes `/api/codegraph` and a separate CodeGraph health strip;
  it does not confuse the code evidence plane with the Memory Map.
- Local gates: `npm run lint`, sequential `npm run build`, offline lock check,
  `316` test files passed, `3038` tests passed, stdio legacy/modern smoke,
  modern HTTP smoke, stateless handle/restart/isolation smoke, Dashboard API
  smoke, and a generated 100-file/1000-symbol CLI scale probe.
- The external `@hasmcp/mcp-spec-test` runner remains not verified on this
  Windows host because its own Node test runner passes `E:` file paths as
  invalid ESM URLs before contacting the target. Official v2 direct tests and
  real Memorix stdio/HTTP smoke are the release evidence for this release.

## Ecosystem Watch (2026-08-28)

Recent public changes reinforce the current product boundary:

- The [MCP 2026-07-28 specification](https://modelcontextprotocol.io/specification/2026-07-28)
  makes requests self-describing and stateless-first, adds `server/discover`,
  and moves long-running work into the official `io.modelcontextprotocol/tasks`
  extension described in the [MCP changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog).
  Memorix now uses the official SDK v2 for the modern core while retaining the
  legacy path. It explicitly rejects Tasks because it has no durable MCP task
  implementation, and reports zero-TTL list hints instead of pretending to
  have a reusable list cache.
- [TencentDB Agent Memory 2.0.1](https://github.com/TencentCloud/TencentDB-Agent-Memory/releases/tag/v2.0.1)
  emphasizes cold-start readiness, governed assets, cross-agent loading, and
  faster Wiki/CodeGraph processing. The useful lesson for Memorix is to expose
  asset readiness and provenance clearly, while keeping local project evidence
  authoritative instead of turning Memorix into a remote proxy hub.
- [ContextBench](https://arxiv.org/abs/2602.05892) evaluates coding-agent
  context recall, precision, and efficiency during issue resolution, and reports
  that complex scaffolding does not automatically improve context use. This
  supports Memorix's bounded Workset and single-entry Autopilot approach.
- [MemoryArena](https://memoryarena.github.io/) evaluates interdependent tasks
  across sessions, while [MemSyco-Bench](https://arxiv.org/abs/2607.01071)
  tests whether retrieved memory causes unjustified agreement, scope mistakes,
  or failure to reject stale facts. These are direct signals to keep continuity,
  evidence, feedback, conflict handling, and abstention separate.

The next meaningful product work is therefore not “more memory fields”. It is
making the existing lifecycle observable and trustworthy: the agent should know
what is available, why a memory was selected, when it is stale, and when it is
safer to abstain.

## Completed 1.8.5 Closeout (2026-08-30)

P0 through P6 were completed in one release line, followed by the full local
and remote gates. The release is published; the remaining open items below are
separate future suggestions or contributor revisions, not hidden release work.

### P0 — Reconcile the candidate and the public surface

- Apply the cleanup and transport changes to current `main` only after the
  final candidate has passed its full local gate and is rebuilt from that tree.
- Keep the canonical Dashboard Memory Map, remove dead renderer/dependency
  paths, make profile counts truthful, and make CLI, MCP, README, docs, and all
  installed agent guidance describe the same reachable tools.
- Keep `micro=9`, `lite=21`, `team=29`, and `full=48`; do not solve
  tool-schema bloat by silently exposing all 48 tools to every agent.

### P1 — Close the real runtime reliability gaps

- Resolve #259/#260 with a real cross-platform concurrency test. The critical
  section must never fall back to an unlocked check-and-spawn after contention;
  it must either observe the existing service, wait/recheck, or fail with a
  useful retry message. Verify stale-lock recovery, duplicate-process cleanup,
  Windows hidden children, macOS launch-agent startup, and Linux service start.
- Add a single readiness/status receipt showing service PID, endpoint, profile,
  project binding, startup state, and last failure without exposing secrets.
- Make every foreground path bounded and cancellable, and make provider errors
  distinguish “saved locally” from “embedding still pending” so a successful
  write never feels hung.

### P2 — Finish MCP compatibility in this same line

- Keep legacy 2025-era `initialize` and Streamable HTTP clients working while
  adding the 2026-07-28 stateless path, using the official SDK path rather than
  accumulating patches around the old SDK.
- Implement and test request metadata/version negotiation, complete
  `server/discover`, `resultType`, response `_meta`, list cache hints, explicit
  unsupported-version errors, and the subscriptions extension where Memorix
  can give truthful semantics. Tasks remain explicitly rejected until a
  durable task contract exists.
- Run the official v2 direct tests plus real stdio and HTTP clients. The
  third-party conformance runner must be recorded as an external harness
  failure when its Windows ESM path bug prevents it from reaching the server;
  unsupported features must still be rejected or reported explicitly, never
  represented as an empty success.

### P3 — Make memory selection honest and useful

- Every task Workset gets one compact receipt: what was selected, why it was
  selected, source/freshness, coverage, omitted material, token budget, and
  whether the safe decision was to abstain.
- Unify stale, conflict, feedback, retention, and provenance decisions behind
  the same lifecycle calculation. A memory can be useful evidence, a hint, or
  something to ignore; it must not become truth merely because retrieval found
  it.
- Add deterministic multi-session and conflict tests inspired by ContextBench,
  MemoryArena, and MemSyco-Bench: recall, precision, noise, latency, stale
  rejection, scope control, and “do not agree with bad memory”.

### P4 — Finish CodeGraph and Knowledge Workspace integration

- Produce one clear context receipt that distinguishes current Code State,
  local Lite structure, and optional semantic CodeGraph. Include freshness,
  coverage, provenance, limits, and the exact portion delivered to the Agent.
- Keep graph relations source-backed and bounded. The Dashboard, CLI, MCP, and
  Knowledge Workspace must not show different “truths” for the same relation.
- Make reviewed claims, durable pages, workflow inheritance, and agent/project
  scope visibly separate. No raw session dump or arbitrary generated document
  may silently become durable knowledge.

### P5 — Finish integrations without changing users’ Agent settings

- Re-verify Claude Code, Codex, OpenCode, Pi/Oh-my-Pi, Gemini, Copilot,
  Cursor, Antigravity, Hermes, DeepSeek Harness, and WorkBuddy from their real
  supported entry points. Project and global installs must remain isolated and
  idempotent.
- Accept #204 only if its current MCP scopes and skill-less behavior match
  official WorkBuddy documentation; preserve the contributor credit. Otherwise
  request the smallest missing change and keep the issue open with evidence.
- Treat #3 as MCP/rules support until Qwen or iFlow publishes a verifiable hook
  contract. Treat #49 as an external-reachability integration boundary, not a
  reason to turn Memorix into an email or remote identity service.

### P6 — Finish the operator experience and repository hygiene

- Keep Dashboard pages read-mostly and tied to real sources: readiness,
  observations, evidence, retention, sessions, coordination, Knowledge, and
  the single Memory Map. Empty, stale, and failed states must look different.
- Verify desktop and narrow-screen layouts, especially long names, forms,
  graph labels, and error states. Keep the UI quiet and operational rather than
  adding decorative pages for every backend table.
- Remove private operator files, credentials, raw session captures, stale
  generated artifacts, and unowned root directories from the tracked surface;
  retain only reproducible fixtures and canonical documentation.

### P7 — Release and issue closeout result

- [x] #202 closed with the measured memory-hygiene results.
- [x] #249 closed with the modern supported contract and explicit, tested
  rejection of durable Tasks; no complete-conformance claim is made.
- [x] #259 closed after the duplicate-process gate passed; #260 was closed as
  superseded because its fallback is still unsafe, with contributor credit
  retained in the issue history.
- [x] #244 merged with the bot-generated Star History assets after raw-asset
  reachability and data checks.
- [x] README, Chinese README, API reference, setup docs, changelog, plugin
  manifests, release contract, and release notes were synchronized before
  publishing `1.8.5`.

## 1.8.6 Release Line (2026-09-01)

This patch release contains only already-reviewed changes from the public
contributor PRs and the release metadata update:

- WorkBuddy project/global MCP configuration, project guidance, no-hook
  lifecycle handling, and uninstall discovery (#204, @wjxn13).
- Continuation intent routing that keeps bare filler cheap without rejecting
  short real tasks (#266, @Tom-Ma-Ming).
- Refreshed self-hosted Star History assets (#265).

The release gate is local Node/npm verification plus the repository's remote
CI and publish workflow. Docker remains a VPS/hosted deployment artifact and
is not used for local verification.

## Agent-Memory Landscape Decision (2026-08-17)

Current ecosystem research focused on TencentDB Agent Memory v2 and the
upstream CodeGraph project. The signal is not that Memorix should become a
remote "memory hub" or duplicate a parser engine. The useful direction is a
local, evidence-bound coding-memory product with a first-class semantic code
provider when the operator chooses one.

- Tencent's product model unifies chat memory, skills, wiki pages, and code
  graphs as assignable assets. Its useful lessons are explicit readiness,
  compact session bootstrap, background processing receipts, and showing an
  Agent what assets are active. Its recent beta issue stream also demonstrates
  the operational cost of central queues, transactions, and broad proxy
  interception.
- Memorix keeps its differentiator: its canonical evidence is the current
  local Git worktree, versioned code state, reviewed knowledge, and task-sized
  worksets. It must not clone private repositories to a service, intercept all
  model traffic through a proxy, alter unrelated Agent configuration, or
  present a generated graph as authoritative source truth.
- The bundled Lite index is a useful local structural fallback, not a semantic
  CodeGraph. A healthy external CodeGraph already adds semantic context, but
  the UX currently describes persisted Lite state and semantic overlay state
  separately. This must become one explicit receipt: what was used for this
  task, its freshness, coverage, limits, and the token budget delivered.
- The first product slice is therefore: keep JSON/context output genuinely
  bounded by default; make Code State versus Semantic CodeGraph unambiguous;
  then add an opt-in CodeGraph lifecycle adapter (detect, initialize, observe
  freshness, and queue bounded sync). It must never run an upstream installer
  that edits the user's Agent configuration.

## Historical Stability Baseline (1.5.0, stress-tested and measured)

- Stress exams live in `tests/stress/` and run in the normal suite:
  - Corpus: 2,000 observations, 25 real searches, planted needles all hit,
    ranking deterministic, project isolation held, tokens 168..170.
  - Concurrency: 60 parallel writes with zero loss; 20 parallel same-topic
    upserts converge to one active record.
  - Session churn: 45 start/end cycles across 3 projects plus 10 parallel
    starts — at most one active session per project.
  - Long-term scale: 300 records, maintenance archives exactly the stale
    set (60) and supersedes exactly the older halves (40); candidates
    untouched.
  - CLI repeat: 15 repeated add/list invocations with stable exit codes and
    no id reuse.
- Embedding lane on the operator's OpenRouter environment:
  `qwen/qwen3-embedding-8b` (4096d) verified live — 100-text batch in ~9.5s,
  cache round-trip, singleton stability. When the base URL is OpenRouter and
  no model is set, the default is now `qwen/qwen3-embedding-8b` instead of
  the OpenAI-only model (pinned by `tests/config/embedding-default-model.test.ts`).
  Image analysis can use a multimodal OpenRouter model
  (`qwen/qwen3-vl-8b-instruct`) through the LLM lane; documented in
  CONFIGURATION.md.
- Live embedding exams stay env-gated (`MEMORIX_RUN_LIVE_EMBEDDING_TESTS=1`)
  and never run in CI.

## Historical Memory Hygiene Baseline (1.4.x, measured)

- Session dedup: `memorix_search` demotes rows already shown in the same
  session and remembers the surfaced set. Session-replay exam: duplicate
  rate 25% → 19%, hits 4/4 and token ceiling unchanged.
- Guidance hygiene: generated guidance now teaches store-the-underivable,
  dual-channel feedback (record successes too), verify-before-use, and the
  ignore contract. Guidance exam: 0/4 → 4/4 rules inside the ceiling.
- Data-dir boundary pinned by `tests/config/data-dir-boundary.test.ts`
  (project config cannot redirect storage).
- Always-on brief: every task brief opens with a "You and this workspace"
  block — user profile, latest session summary, and recent durable
  long-term memories. Exam: 0/3 → 3/3 inside the token ceiling; older
  fixtures without the block still pass.
- Long-term self-maintenance (rule leg, no LLM required):
  - Explicit requests (MCP `longTerm: true`, CLI add/promote) auto-qualify
    on the spot instead of waiting for a manual review.
  - Stale qualified/approved records auto-archive after 30 days without
    activity; newer records auto-supersede same-title records in the same
    scope/kind.
  - Runs in the existing durable maintenance lane (`long-term-maintenance`
    job kind): once at session startup, again after each explicit
    promotion, then a daily reschedule heartbeat. Candidates are never
    auto-advanced; approved records are never auto-archived unless stale.
  - Exam: `tests/evaluation/long-term-maintenance.test.ts` 0/4 → 4/4,
    deterministic and offline.
- Cold-feature sweep (2026-08-14, five-way audit of the whole surface):
  the "taught tools vs installed profile" gap is fixed — `memorix setup`
  now installs `--mode lite` and the repo guidance marks full-only tools;
  `memorix purge` gives memory retirement a real CLI entry; git
  `ingest_on_commit`/`max_diff_size` now actually gate ingestion; the
  media MCP schema hides gated actions; dead code removal, config honesty,
  and doc corrections land in the same batch. Exams added per item.
- Exams live in `tests/evaluation/` and are deterministic and offline.

## Active Objectives

1. Keep the public repository free of operator state, local paths, credentials,
   raw session captures, and one-off development artifacts.
2. Keep the released integration surface honest: native-host validation is
   still required whenever a newly supported agent CLI becomes available.
3. Review open contributor work independently; do not merge it merely because
   it overlaps a planned product direction.
4. Make every bounded foreground path cancel the network work it starts, and
   make non-retryable provider failures fail once with a useful diagnostic.
5. Keep the 40,000-record gate fail-closed across SDK, HTTP MCP, hooks, and
   canonical persistence before every release that changes retrieval/storage.

## Completed Contribution Decisions

- #153: accepted and merged with focused MiniMax M3 video-input tests.
- #178: accepted and merged (squash) with author and co-author credit preserved
  on the merge commit. Adds MiniMax image-to-image via `subject_reference`
  across the provider layer, the media CLI, and the gated `memorix_media` MCP
  tool. Changelog credit for @octo-patch lands with the next release, following
  the #153 precedent.
- #140: accepted and merged after replacing its stale release timeline with a
  maintained boundary-and-roadmap document.
- #33, #31, #30: not merged into the superseding media/retrieval architecture.
  Their original authorship is preserved through #173 (PDF derivations), #174
  (audio derivatives), and #175 (graph-assisted evidence expansion).
- #136, #151, #179, #147, and #152: withdrawn research work. Do not use them
  as product or release evidence.

## Operating Rules

- Git, `package.json`, and `CHANGELOG.md` are live product facts; this document
  records intent and next actions, not a replacement for them.
- Never write secrets, account identifiers, local absolute paths, raw chat
  transcripts, or local tool state into tracked files.
- Keep reusable public docs and test fixtures only when they are source-backed,
  non-sensitive, and exercised by the repository.
- Do not rewrite Git history without explicit maintainer approval. Removing a
  file from the current tree does not erase existing forks or historical clones.

## Immediate Next Step

- `1.8.7` is published and all release gates are recorded above. The current
  1.9.x maintenance closeout has no known internal release blocker.
- #49 and #3 remain independent integration proposals, not hidden maintenance
  work: neither has a verifiable host contract that can be implemented safely
  in the current line.

## Historical Release Notes

The #174 controlled audio derivations, #175 governed one-hop graph evidence,
#185 CodeBuddy integration, and #184 Star History CI verification are merged
and included in the published 1.4.3 release. The local machine does not have
the CodeBuddy CLI installed, so a native CodeBuddy-host smoke remains a
documented follow-up rather than claimed release evidence. Legacy requests
#49/#3 remain independent of the 1.4.4 line.

- 1.4.4 published (2026-08-14) through the GitHub publish workflow; the #194
  reporter has been notified with the shipped version.
- DeepSeek Harness support implemented and merged via PR #201 (2026-08-14):
  `memorix setup --agent dsh` installs the `@deepseek-ai/dsh-mcp-client`
  row into `$DSH_HOME/cordis.patch.yml`, AGENTS.md guidance, and skills.
  Native validation composed the generated patch with the real
  `@deepseek-ai/dsh@0.1.0-rc.6` launcher. Shipped in the published 1.4.5
  release.
- Branch protection on `main` was synced with the current CI matrix
  (2026-08-14): the required status contexts referenced removed Node 20 test
  jobs, which blocked every PR from merging. Required contexts are now the
  live `test (ubuntu-latest, 22)`, `test (windows-latest, 22)`, and
  `typecheck`; the one-approval review requirement is unchanged.
- Old GitHub releases before v1.2.0 were pruned from the Releases page
  (2026-08-14); git tags and the full CHANGELOG history are preserved.
