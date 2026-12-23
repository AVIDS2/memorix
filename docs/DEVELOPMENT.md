# Development Guide

This guide is for contributors working on Memorix itself.

Memorix is a TypeScript project built around:

- MCP server runtime
- memcode bundled terminal-agent runtime
- CLI workflows
- SQLite canonical persistence with compatibility/fallback layers
- layered retrieval: SQLite FTS5, optional LanceDB semantic index, and Orama fallback
- dashboard and HTTP service

The Orama tokenizer indexes individual Han characters (including supplementary
ideographs such as 𠮷) and adjacent pairs. Keep the character test used for
fuzzy matching in sync with the tokenizer. The regression cases are in
`tests/search/orama-cjk-tokenizer.test.ts`.

## Current Development Baseline

For HTTP session lifecycle changes, build the CLI and run
`node scripts/http-session-lifecycle-smoke.mjs`. This uses an isolated home and
data directory and checks silent disconnect expiry, reconnection, idle SSE,
POST-only clients, continued POST activity after a stream close, and repeated
stateless discovery outside Git. CI runs the same smoke on all three desktop
platforms after the test suite.

Check [package.json](../package.json) and the [changelog](../CHANGELOG.md) for the current release. Keep the MCP Registry manifest aligned with the root package.

Regenerate the bilingual wordmark and architecture drawings with `python scripts/render-readme-art.py`. The SVGs embed the original `assets/logo.png` without resampling. See [benchmark reproduction](BENCHMARKS.md) for the separate data plots.

CI runs the full Linux, Windows and macOS matrix on pull requests and manual dispatches. On a push to main, the `platforms` job looks for a successful macOS test of the identical Git tree on the merged PR. Its summary links to the original job when that result is reused. A changed tree, missing proof or API error triggers a fresh macOS run. Use a manual CI run to retest the same tree on fresh runners.

Contributors should assume the following areas are part of the current release line:

- shared memory across MCP clients, CLI, SDK, dashboard, hooks, and memcode
- memcode uses Memorix project memory, hooks, `/memory` commands, resumable sessions, and model switching as the bundled terminal agent
- TOML-first configuration with global `~/.memorix/config.toml` and project `<git-root>/memorix.toml`
- separate `[agent]`, `[memory.llm]`, and `[embedding]` model lanes
- privacy-safe handoff receipts and doctor receipt diagnostics
- optional session semantics in generated agent rules
- notify-only auto-update by default with explicit install opt-in
- dashboard config loading aligned with CLI/TUI status surfaces
- the existing layered retrieval, retention, attribution, and compact output model
- source-backed long-term memory with candidate, qualification, approval, archival, supersession, and explicit portable user scope
- preview-first project maintenance shared across Dashboard, CLI, and MCP
- persisted Evidence Cards, feedback audit events, and stateless MCP project handles
- the reproducible large-store gate for SDK, HTTP MCP, hooks, persistence, and
  cold-start retrieval budgets

---

## 1. Prerequisites

- Node.js `>=22.19.0`
- npm
- Git

Clone and install:

```bash
git clone https://github.com/AVIDS2/memorix.git
cd memorix
npm install
```

Optional local dependencies:

- `fastembed` for local embedding experiments
- `@huggingface/transformers` for transformer embedding mode

Memorix still works without them.

---

## 2. Core Commands

### Build

```bash
npm run build
```

### Watch mode

```bash
npm run dev
```

### Typecheck

```bash
npm run lint
```

`lint` currently runs `tsc --noEmit`.

### Full test suite

```bash
npm test
```

Vitest creates one private `mx-test-*` directory per runner and sets
`TEMP`, `TMP` and `TMPDIR` for its workers and their child processes.
Normal exit cleans that directory, including after assertion failures.
On Windows, if the system temporary directory is on the system drive and
the checkout is on a different drive, the default parent is the directory
containing the checkout. Otherwise Vitest follows the shell's temporary
directory. To select a specific location, set `MEMORIX_TEST_TMPDIR` to
an existing writable directory for the test command. No machine-wide
settings change. Forced termination can leave a directory behind. The
runner never sweeps other runs, user memory stores or pre-existing folders.

Finish `npm run build` before starting the suite. The build replaces
`dist`, and the CLI integration tests load that tree.

### Vitest watch mode

```bash
npm run test:watch
```

### Local runtime checks

```bash
memorix serve
node scripts/mcp-stdio-smoke.mjs
memorix background start
memorix status
```

For the 1.10 context contract and capacity gates, run the deterministic matrix
and the packed 40k transport fixture:

```bash
npm run gate:context-matrix
npm run gate:context-runtime
# Includes a second SDK write while HTTP MCP remains open, then verifies search.
node scripts/large-store-gate.mjs --records 100000
```

`gate:context-runtime` rebuilds the packed runtime before running its fixture.
The 100k command is a separate capacity check because it takes materially
longer and is not part of the ordinary `npm test` loop.

---

## 3. Recommended Development Loop

For most feature work:

1. write or update a focused test
2. implement the change
3. run the targeted test file
4. run `npm run lint`
5. run `npm run build`
6. run `npm test`
7. validate the real MCP or CLI path if the feature affects runtime behavior

Examples:

```bash
npx vitest run tests/git/noise-filter.test.ts
npm run lint
npm run build
npm test
```

If the feature touches the dashboard, HTTP transport, or MCP wiring, do a live verification after the test suite.

---

## 4. Repository Structure

High-level layout:

```text
src/
  cli/                 interactive menu and subcommands
  compact/             compact formatting and token budgeting
  config/              TOML-first config, dotenv/YAML compatibility, provenance
  dashboard/           dashboard server and static frontend
  embedding/           embedding providers
  git/                 Git Memory extractor, hook path, noise filter
  hooks/               IDE hook normalization and capture
  llm/                 optional LLM quality helpers
  memory/              observations, sessions, retention, graph, formation
  project/             Git-based project detection and aliases
  rules/               rules sync across agents
  search/              intent-aware retrieval helpers
  skills/              memory-driven skills generation
  store/               Orama index and persistence
  team/                orchestration coordination registry, tasks, locks, messages
  workspace/           MCP and workflow sync across agents

tests/
  ...mirrors runtime modules with focused unit and integration tests
```

Docs layout:

- `README.md`: landing page and quick start
- `docs/SETUP.md`: client setup and troubleshooting
- `docs/CONFIGURATION.md`: TOML-first config and legacy compatibility
- `docs/MEMCODE.md`: bundled terminal-agent guide
- `docs/GIT_MEMORY.md`: Git Memory workflows
- `docs/ARCHITECTURE.md`: system design
- `docs/API_REFERENCE.md`: MCP tool surface

---

## 5. Runtime Modes to Validate

### stdio MCP

```bash
memorix serve
```

Use this to validate:

- tool registration
- stdio MCP behavior
- IDE integration compatibility

### HTTP MCP + dashboard

```bash
memorix background start
```

Use this to validate:

- HTTP MCP endpoint
- Team tools
- dashboard API parity
- dashboard UX

Use `memorix serve-http --port 3211` when you want the same stack in the foreground for debugging, manual supervision, or custom ports.

### Dashboard-only mode

```bash
memorix dashboard
```

Useful for local UI checks. The HTTP service also serves the embedded dashboard used in normal background mode.

---

## 6. Feature Areas Worth Testing Live

Some features deserve real runtime verification, not just tests:

- project identity detection
- config provenance
- Git hook installation and post-commit ingest
- cross-project search and detail refs
- HTTP transport and Team tools
- dashboard graph stability and page layout

When validating these, prefer:

- real MCP calls
- real CLI commands
- real temporary Git repositories

over only unit tests.

---

## 7. Git Memory Development Notes

Git Memory turns commit history into searchable engineering memory, so changes here directly affect how well agents can recall what changed in a codebase.

When working in this area, validate:

- `memorix git-hook --force`
- `memorix git-hook-uninstall`
- `memorix ingest commit`
- `memorix ingest commit --force`
- `memorix ingest log --count N`

Also validate behavior in:

- normal repositories
- worktrees
- noisy commit streams

See [GIT_MEMORY.md](GIT_MEMORY.md) for user-facing behavior.

---

## 8. Configuration Development Notes

Memorix uses TOML as the primary user-facing config model:

- global `~/.memorix/config.toml`
- project `<git-root>/memorix.toml`

When touching config code, always validate:

- project `memorix.toml`
- global `~/.memorix/config.toml`
- project `.env`
- user `~/.memorix/.env`
- legacy project/user `memorix.yml`
- legacy `~/.memorix/config.json`
- env var overrides

And always check:

```bash
memorix status
```

to make sure provenance diagnostics match runtime behavior.

---

## 9. Release Workflow

The repository's canonical workflow is [Memorix release](knowledge/workflows/memorix-release.md).
It is the versioned source for agents and maintainers; its checks supplement,
rather than replace, the explicit maintainer approval required to publish.

Recommended release flow:

1. update docs and version metadata
2. run:

```bash
npm run lint
npm run build
npm test
```

Model catalog refresh is a separate maintenance step, not part of the release
build. Run it only when intentionally updating generated provider snapshots:

```bash
npm run update-models
git diff -- packages/ai/src/models.generated.ts packages/ai/src/image-models.generated.ts
```

The generators refuse unexpectedly shrunken live results by default. If a shrink
is intentional after reviewing the diff, rerun with
`MEMORIX_ALLOW_MODEL_CATALOG_SHRINK=1`.

3. validate key live flows:

- MCP store/search/detail
- dashboard
- Git Memory
- config diagnostics
- `memorix setup --agent codex --global` followed by `memorix doctor agents --agent codex --scope global --json` in an isolated home, when changing the Codex integration

4. inspect package contents:

```bash
npm pack --dry-run --json
```

5. commit and push
6. Publish a GitHub Release from the verified main commit. Its tag must
   match the package version, including the leading `v`.

### One-time npm setup

In the npm package settings for `memorix`, select Trusted publishing and
GitHub Actions. Enter owner `AVIDS2`, repository `memorix`, workflow filename
`publish.yml` and leave environment empty. Allow direct `npm publish`.
Separate dist-tag management is unnecessary. The workflow requests an OIDC
identity on a GitHub-hosted runner and uses Node 24 with npm 11.5.1 or newer.
See [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/).

Verify the first new version on npm, including its provenance and downloaded
tarball. Retire the old release token and its GitHub secret after checking
other users of that token. Already published tags retain their old workflows.

Notes:

- `prepublishOnly` runs read-only checks (`check:mcp-registry`, `check:plugin-release`, and `npm audit signatures`), then runs `npm run build` + `npm test`; it never mutates release metadata and does not contact live model catalog APIs
- `server.json` is the official MCP Registry record. Keep it synchronized with
  `package.json` by running `npm run sync:mcp-registry`; verify it with
  `npm run check:mcp-registry` before a release.
- The GitHub publish workflow can publish npm first, then uses GitHub OIDC to
  publish the same verified version to the official MCP Registry. When npm was
  already published manually, run the workflow with `publish_npm=false` to
  publish only the Registry record. It does not require a Registry token or
  private key in repository secrets.
- `@memorix/ai`, `@memorix/agent-core`, `@memorix/tui`, and `@memorix/memcode` are internal workspaces. Their code is bundled into the root `memorix` distribution and they must stay `private` unless the project deliberately establishes an owned npm scope and a separate package-support contract.
- GitHub release automation should not be treated as a substitute for manual runtime validation

---

## 10. Contribution Standards

When contributing to Memorix:

- keep public docs aligned with runtime behavior
- prefer explicit, project-safe behavior over clever fallback
- avoid adding features without a clear product story
- validate MCP behavior with real calls when changing server logic
- keep Git Memory, reasoning memory, and retrieval semantics coherent

Memorix is strongest when its engineering truth layer, reasoning layer, and local service runtime all stay in sync.

---

## 11. Related Docs

- [Setup Guide](SETUP.md)
- [Configuration Guide](CONFIGURATION.md)
- [Git Memory Guide](GIT_MEMORY.md)
- [Architecture](ARCHITECTURE.md)
- [API Reference](API_REFERENCE.md)

## Pi synchronization and package checks

The fork point and the last reviewed upstream release are recorded in
[`pi-upstream.json`](../packages/memcode/pi-upstream.json). Preserve the four
private workspaces and the native default. Advance the native baseline only
after reconciling every package and the listed overlay paths. Record a package-level `sourceBaseline` only after checking the entire
source tree of that package. The overall comparison still uses the common
fork point.

| Native package | Source status | Preserve when porting |
| --- | --- | --- |
| `tui` | Pi 1.10.0 TypeScript sources | Upstream `tui.ts` is `tui-base.ts` here. `tui.ts` keeps the original constructor import. Preserve manual scrolling, transient overlays, idempotent terminal start/stop and Windows hidden subprocesses. Native prebuilds come from the pinned Pi dependency. |
| `ai` | Selected 1.10.0 provider changes and additional chat models | Keep the fork’s existing providers, MiniMax and video support. |
| `agent-core` | Selected 1.10.0 loop and proxy changes | Check truncated responses, tool allowlists, event ordering and the existing harness. |
| `memcode` | Selected 1.10.0 CLI and interactive changes | Register [memory](../packages/memcode/src/extensions/memory-extension.ts) once via the extension factory. Keep memory guidance, commands and footer status out of the generic Pi services. |

1. Run `npm run check:pi-source` to verify the pinned tag's commit and compare
   it to the latest upstream release. A version difference returns a nonzero
   exit code. Use `npm run audit:pi-upstream` to inspect the broader fork gap.
2. Review release notes, engines, extensions, schemas and session compatibility.
   Pin the reviewed commit, `pi-tui` native binaries and `pi-ai` development catalog together. Keep the coding agent out of the runtime dependencies.
   Retain the MIT notice for upstream source ports. Run
   `npm run sync:pi-models` after installing a new pin or regenerating the
   original catalog. This reads the installed Pi AI data locally. Review
   any changes in API compatibility and thinking levels before committing.
3. Run `npm run build`, `npm run lint`, `npm test`, `npm run test:memcode`,
   `npm run test:memcode-memory` and `npm run test:installed`. The last step packs the working tree, installs
   the tarball in a temporary directory with install scripts disabled, then
   exercises the actual hook launcher and the Memcode RPC entry point.
   It waits for the fork to finish `/memory hooks` and `/memory status`.
   Dependency installation may require npm registry access. This check does not require a paid model call.
