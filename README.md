<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme-hero-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme-hero.svg">
    <img src="assets/readme-hero.svg" alt="Memorix — Local-first temporal memory kernel for AI coding agents" width="760">
  </picture>
</p>

<h1 align="center">Memorix</h1>

<p align="center">
  <strong>Local-first temporal memory kernel for AI coding agents.</strong><br>
  One Git-anchored, evidence-backed memory layer shared across Claude Code, Codex, CodeBuddy Code, Cursor, Windsurf, Copilot, Gemini CLI, OpenCode, Grok Build, OpenClaw, Hermes Agent, Oh-my-Pi, Pi, Kiro, Antigravity, Trae, DeepSeek Harness, WorkBuddy, and any MCP client.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/memorix"><img src="https://img.shields.io/npm/v/memorix.svg?style=for-the-badge&logo=npm&color=cb3837" alt="npm"></a>
  <a href="https://www.npmjs.com/package/memorix"><img src="https://img.shields.io/npm/dm/memorix.svg?style=for-the-badge&logo=npm&label=monthly%20downloads&color=7c3aed" alt="monthly downloads"></a>
  <a href="https://github.com/AVIDS2/memorix/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/AVIDS2/memorix/ci.yml?style=for-the-badge&label=CI&logo=github" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-2563eb?style=for-the-badge" alt="license"></a>
  <a href="https://github.com/AVIDS2/memorix"><img src="https://img.shields.io/github/stars/AVIDS2/memorix?style=for-the-badge&logo=github&color=facc15" alt="stars"></a>
</p>

<p align="center">
  <a href="https://registry.modelcontextprotocol.io/?q=io.github.AVIDS2%2Fmemorix">Official MCP Registry</a>
  &nbsp;&middot;&nbsp;
  <a href="https://mcptoplist.com/server/io.github.AVIDS2%2Fmemorix"><img src="https://mcptoplist.com/badge/io.github.AVIDS2%2Fmemorix.svg" alt="View Memorix on MCP Toplist" height="20"></a>
</p>

<p align="center">
  <a href="https://mem.rglens.com">Website</a> &middot;
  <a href="README.zh-CN.md">中文文档</a> &middot;
  <a href="#architecture">Architecture</a> &middot;
  <a href="#install">Install</a> &middot;
  <a href="#works-with-your-agent">Agents</a> &middot;
  <a href="#quick-start">Quick Start</a> &middot;
  <a href="#memory-model">Memory Model</a> &middot;
  <a href="#memcode-bundled-terminal-agent">memcode</a> &middot;
  <a href="ACTIVE_WORK.md">Active Work</a> &middot;
  <a href="#docs">Docs</a>
</p>

---

> Maintainer status and the current public work boundary live in [ACTIVE_WORK.md](ACTIVE_WORK.md).

<h2 id="what-memorix-is"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-overview.svg"><img src="assets/tags/section-overview.svg" alt="Memorix Overview" height="32" /></picture></h2>

Memorix lets coding agents share project decisions, failed attempts and fixes across sessions. It stores records locally in SQLite and uses the Git repository to identify the project. You choose which memories to share.

**Remember a project setting by name.** In a Git checkout, save a local convention once. Another terminal or agent can read it by the same key, even when the setting would be hard to find with a keyword search.

```sh
memorix memory store --topic-key env/LAB_CACHE --text "LAB_CACHE uses the scratch volume"
memorix memory detail --topic-key env/LAB_CACHE
```

Run the first command with new text to update the same record. An MCP client can call `memorix_detail` with `{"topicKey":"env/LAB_CACHE"}`. This records a note and does not inspect or change your shell. Project members with access can read it. Keep passwords and tokens in your secret manager. [Visibility, revisions and retirement](docs/API_REFERENCE.md#saved-project-topics)

Use `memcode --memory-mode manual` to read and update these notes on request with automatic recall and capture turned off. [Compare the four modes](docs/MEMCODE.md#automatic-memory-modes)

Suppose a teammate finds a workaround for a Windows build failure in Claude Code. When you open the same project in Codex, you can retrieve the workaround and its source. If the next release fixes the underlying bug, record the correction so MemCode stops suggesting the old workaround.

**Try the handoff locally from this checkout.** After `npm ci` and `npm run build`, run `npm run test:memcode-memory`. It creates a temporary project, corrects a decision through the CLI, and checks what the Memcode fork sends to a loopback model. No model key is required. [How corrections work](docs/MEMCODE.md#correcting-a-delivered-observation) · [What the tests measure](docs/BENCHMARKS.md#engineering-experience-protocol)

<h3 id="architecture">Architecture at a Glance</h3>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme-architecture-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme-architecture.svg">
    <img src="assets/readme-architecture.svg" alt="Memorix v2.0 Architecture" width="100%">
  </picture>
</p>

<h3 id="benchmarks">Verified Offline Benchmarks</h3>

<p align="center">
  <a href="docs/BENCHMARKS.md">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="assets/readme-benchmarks-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="assets/readme-benchmarks.svg">
      <img src="assets/readme-benchmarks.svg" alt="Memorix v2.0 Verified Benchmarks" width="100%">
    </picture>
  </a>
</p>

<p align="center">
  <sub>100% offline and reproducible with <code>npm run benchmark:suite</code>. Full methodology and percentile breakdown in <a href="docs/BENCHMARKS.md">docs/BENCHMARKS.md</a>.</sub>
</p>

### What Sets Memorix v2.0 Apart

| Pillar | Why it matters | How Memorix implements it |
| --- | --- | --- |
| **Native MCP v2 Kernel** | Zero v1↔v2 loopback overhead and compact tool schemas prevent LLM tool confusion | Direct `@modelcontextprotocol/server` v2 binding (`MCP 2026 Core` conformant) with `micro` (8 tools) and `lite` (21 tools) profiles |
| **Bi-Temporal Invalidation** | Codebases evolve fast — stale memories poison new tasks | Every observation tracks `validFrom`, `validUntil`, and `supersededBy`; `RetrievalFacade` filters expired facts automatically and supports `asOf` time-travel queries |
| **Sleep-Time Reflection** | Heavy consolidation should never stall interactive coding | Persistent background `sleep-reflection` worker clusters recurring patterns into source-backed long-term candidates and flags stale evidence idempotently |
| **Auditable Markdown Projection** | Engineers trust memory they can inspect, diff, and browse in Obsidian or Git | `memorix memory project-md` emits deterministic Markdown with YAML frontmatter, Bi-Temporal tables, provenance, and bidirectional `[[wikilinks]]` |
| **Resident Local Hook IPC** | Per-tool hooks must never lag the host IDE or CLI | A **10.7 KB** hook stub connects over Windows Named Pipe / POSIX Unix Socket to the live daemon, skipping 7.7 MB runtime cold starts with zero-loss stdin fallback |
| **Canonical SQLite + Rebuildable Views** | Local-first durability with zero vendor lock-in | SQLite is the single source of truth with ACID outbox & `SQLITE_BUSY` retry; Orama, SQLite FTS5, LanceDB, and CodeGraph remain safely rebuildable derived views |

### Why Teams & Solo Developers Use Memorix

| Pain point | What Memorix adds |
| --- | --- |
| The next session forgets what the last session solved | Bounded Memory Autopilot Worksets, session summaries, timelines, and progressive detail retrieval |
| Different agents live in isolated memory silos | One local memory pool shared via MCP, resident hooks, CLI, SDK, and `memcode` |
| Old decisions linger and mislead new edits | Bi-Temporal validity windows (`validUntil` / `supersededBy`) and CodeGraph freshness checks |
| Git records diffs, but agents struggle to recall engineering intent | Git Memory turns commits into searchable facts; Reasoning Memory captures rationale & trade-offs |
| Black-box vector stores are impossible to audit | `memorix workbench` TUI, local Web Dashboard, and deterministic `project-md` Markdown views |
| Multi-agent work collides on files and context | `memorix orchestrate` coordinates isolated worktrees, task locks, handoffs, and review gates |

### Capabilities

| Capability | What it does | Entry point |
| --- | --- | --- |
| **Memory Autopilot** | Bounded, task-lensed Workset (bugfix, feature, release, onboarding, refactor) with start files, current facts, cautions, and compact JSON receipts | `memorix context "..." --brief-json`, `memorix resume "..."`, `memorix_project_context` |
| **Observation & Bi-Temporal Memory** | Searchable facts, fixes, gotchas, and decisions with `validFrom` / `validUntil` / `supersededBy` lifecycle | `memorix memory`, MCP memory tools |
| **Curated Long-Term Memory** | Reviewed episodic, semantic, and procedural memory with evidence provenance; only explicit `user + portable` items cross local projects | `memorix memory long-term` |
| **Sleep-Time Reflection** | Non-destructive, idempotent idle consolidation that promotes recurring patterns into long-term candidates and marks stale evidence cards | Automatic via `memorix background start` |
| **Auditable Markdown Projection** | Deterministic, privacy-filtered Markdown tree (`INDEX.md`, `entities/`, `observations/`, `long-term/`) with YAML frontmatter & `[[wikilinks]]` | `memorix memory project-md [--out <dir>] [--dry-run]` |
| **Code Memory & Git Memory** | Local code snapshots, TypeScript/JS symbol graph, file-to-memory freshness, and commit-derived engineering facts | `memorix codegraph`, `memorix ingest commit`, git hook |
| **Reasoning & Knowledge Workspace** | Design rationale, trade-offs, review-gated claims, Markdown pages, and canonical project workflows | `memorix reasoning`, `memorix knowledge` |
| **Agent Setup & Doctor** | One-command native install for 18+ agents (plugins, extensions, MCP, hooks, rules, skills) plus drift detection and repair | `memorix setup --agent <agent> --global`, `memorix doctor agents` |
| **Resident IPC Hooks & Skills** | Low-latency Named Pipe / UDS hook capture with automatic fallback, plus reusable skills promoted from durable lessons | `memorix hooks`, `memorix skills` |
| **Workbench, Dashboard & HTTP** | Interactive terminal TUI, local Web Dashboard, and shared HTTP MCP control plane with preview-first maintenance | `memorix workbench`, `memorix dashboard`, `memorix background start` |
| **Orchestration & Team Locks** | Multi-worker task planning, worktree isolation, file locks, inbox messaging, and verification gates | `memorix orchestrate`, `memorix team`, `memorix lock` |
| **Built-in `memcode`, CLI & SDK** | Bundled Claude Code-style terminal Coding Agent (`memcode`, Pi 1.10.0 terminal UI and a native memory extension), operator CLI, and typed `createMemoryClient()` SDK | `memorix`, `memcode`, `memorix/sdk` |
| **Optional Multi-Device Sync** | Privacy-filtered event relay (GitHub JSONL, filesystem, S3, or Postgres) keeping local SQLite canonical | `memorix sync store status\|push\|pull` |

<h2 id="works-with-your-agent"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-agents.svg"><img src="assets/tags/section-agents.svg" alt="Works with every agent" height="32" /></picture></h2>

Memorix connects natively through the surfaces each agent already supports — plugin packages, MCP, hooks, project rules, skills, or the bundled terminal agent. `memorix setup` picks the right integration automatically and keeps stdio MCP as the default transport.

<table>
<tr>
<td align="center" width="16.6%">
<a href="https://claude.com/product/claude-code"><img src="https://github.com/anthropics.png?size=120" alt="Claude Code" width="46" height="46"></a><br>
<strong>Claude Code</strong><br>
<sub>plugin + MCP + hooks + skills</sub>
</td>
<td align="center" width="16.6%">
<a href="https://github.com/openai/codex"><img src="https://github.com/openai.png?size=120" alt="Codex CLI" width="46" height="46"></a><br>
<strong>Codex CLI</strong><br>
<sub>plugin + MCP + hooks + AGENTS.md</sub>
</td>
<td align="center" width="16.6%">
<a href="https://github.com/features/copilot"><img src="https://github.githubassets.com/images/modules/site/copilot/copilot.png" alt="GitHub Copilot CLI" width="46" height="46"></a><br>
<strong>Copilot CLI</strong><br>
<sub>plugin + MCP + hooks + skills</sub>
</td>
<td align="center" width="16.6%">
<a href="https://cursor.com"><picture><source media="(prefers-color-scheme: dark)" srcset="https://svgl.app/library/cursor_dark.svg"><img src="https://svgl.app/library/cursor_light.svg" alt="Cursor" width="46" height="46"></picture></a><br>
<strong>Cursor</strong><br>
<sub>MCP + rules + skills</sub>
</td>
<td align="center" width="16.6%">
<a href="https://windsurf.com"><picture><source media="(prefers-color-scheme: dark)" srcset="https://svgl.app/library/windsurf-dark.svg"><img src="https://svgl.app/library/windsurf-light.svg" alt="Windsurf" width="46" height="46"></picture></a><br>
<strong>Windsurf</strong><br>
<sub>MCP + rules + hooks</sub>
</td>
<td align="center" width="16.6%">
<a href="https://github.com/google-gemini/gemini-cli"><img src="https://github.com/google-gemini.png?size=120" alt="Gemini CLI" width="46" height="46"></a><br>
<strong>Gemini CLI</strong><br>
<sub>extension + MCP + hooks + skills</sub>
</td>
</tr>
<tr>
<td align="center" width="16.6%">
<a href="https://antigravity.google"><img src="https://antigravity.google/assets/image/antigravity-logo.png" alt="Antigravity" width="46" height="46"></a><br>
<strong>Antigravity</strong><br>
<sub>plugin + MCP + hooks + skills</sub>
</td>
<td align="center" width="16.6%">
<a href="https://github.com/opencode-ai/opencode"><picture><source media="(prefers-color-scheme: dark)" srcset="https://svgl.app/library/opencode-dark.svg"><img src="https://svgl.app/library/opencode.svg" alt="OpenCode" width="46" height="46"></picture></a><br>
<strong>OpenCode</strong><br>
<sub>local plugin + MCP + skills</sub>
</td>
<td align="center" width="16.6%">
<a href="https://pi.dev"><img src="https://pi.dev/favicon.svg" alt="pi coding agent" width="46" height="46"></a><br>
<strong>pi coding agent</strong><br>
<sub>package + extension + MCP</sub>
</td>
<td align="center" width="16.6%">
<a href="https://kiro.dev"><img src="https://kiro.dev/icon.svg" alt="Kiro" width="46" height="46"></a><br>
<strong>Kiro</strong><br>
<sub>MCP + steering + hooks</sub>
</td>
<td align="center" width="16.6%">
<a href="https://www.trae.ai"><img src="https://github.com/Trae-AI.png?size=120" alt="Trae" width="46" height="46"></a><br>
<strong>Trae</strong><br>
<sub>MCP + project rules</sub>
</td>
<td align="center" width="16.6%">
<img src="assets/logo.png" alt="memcode" width="46" height="46"><br>
<strong>memcode</strong><br>
<sub>bundled terminal agent</sub>
</td>
</tr>
<tr>
<td align="center" width="16.6%">
<a href="https://docs.openclaw.ai"><img src="https://raw.githubusercontent.com/openclaw/openclaw/main/ui/public/favicon.svg" alt="OpenClaw" width="46" height="46"></a><br>
<strong>OpenClaw</strong><br>
<sub>bundle + MCP + async hooks</sub>
</td>
<td align="center" width="16.6%">
<a href="https://hermes-agent.nousresearch.com"><img src="https://hermes-agent.nousresearch.com/icon.png" alt="Hermes Agent" width="46" height="46"></a><br>
<strong>Hermes Agent</strong><br>
<sub>plugin + MCP + hooks + skills</sub>
</td>
<td align="center" width="16.6%">
<a href="https://omp.sh"><img src="https://omp.sh/favicon.png" alt="Oh-my-Pi" width="46" height="46"></a><br>
<strong>Oh-my-Pi</strong><br>
<sub>package + MCP + async hooks</sub>
</td>
<td align="center" width="16.6%">
<a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://github.com/deepseek-ai.png?size=120" alt="DeepSeek Harness" width="46" height="46"></a><br>
<strong>DeepSeek Harness</strong><br>
<sub>MCP patch + AGENTS.md + skills</sub>
</td>
<td align="center" width="16.6%">
<a href="https://github.com/xai-org/grok-build"><picture><source media="(prefers-color-scheme: dark)" srcset="https://media.x.ai/v1/website/spacexai-symbol-white-transparent-0c31957f.png"><img src="https://media.x.ai/v1/website/spacexai-symbol-black-transparent-6435cf42.png" alt="Grok Build" width="46" height="46"></picture></a><br>
<strong>Grok Build</strong><br>
<sub>native hooks + AGENTS.md</sub>
</td>
<td align="center" width="16.6%">
<a href="https://modelcontextprotocol.io"><img src="https://github.com/modelcontextprotocol.png?size=120" alt="Any MCP Client" width="46" height="46"></a><br>
<strong>Any MCP Client</strong><br>
<sub>CodeBuddy · WorkBuddy · stdio/HTTP</sub>
</td>
</tr>
</table>

<p align="center">
  <sub>Full support matrix and generated file details: <a href="docs/INTEGRATIONS.md">docs/INTEGRATIONS.md</a></sub>
</p>

| Surface | Role | Entry |
| --- | --- | --- |
| **CLI (`memorix`)** | Direct operator surface for setup, search/store, Markdown projection, Git Memory, dashboard, orchestration, and diagnostics | `memorix ...` |
| **Stdio MCP (`memorix serve`)** | Lightweight per-session MCP bridge; defaults to `--mode micro` (8 core tools) to minimize schema token overhead | `memorix serve` |
| **Resident HTTP + IPC (`memorix background start`)** | Shared HTTP MCP endpoint (`:3211/mcp`), Web Dashboard, Sleep-Time Reflection worker, and local Named Pipe / UDS Hook IPC | `memorix background start` |
| **Multi-Device Sync (opt-in)** | Privacy-filtered observation relay (never uploads raw SQLite/WAL); project-scoped by default or `--scope user` | `memorix sync store status` |

<h2 id="install"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-install.svg"><img src="assets/tags/section-install.svg" alt="Install" height="32" /></picture></h2>

**Requirements:** Node.js `>=22.19.0` and Git (project identity is anchored to the Git root).

```bash
npm install -g memorix
memorix init --global                   # optional: create ~/.memorix/config.toml
memorix setup --agent claude --global   # or codex, cursor, antigravity, copilot, windsurf, pi, ...
```

Short on disk space? Use `npm install -g memorix --omit=optional` for a smaller install. It skips LanceDB vector search and the `better-sqlite3` addon. Named project settings still work in the CLI, MCP and Memcode using Node's built-in SQLite. On Intel Macs, LanceDB 0.40 has no native package. Local search remains available through SQLite and Orama.

`memorix init` writes `~/.memorix/config.toml` for global defaults and `<git-root>/memorix.toml` for optional per-repo overrides (legacy `memorix.yml`, `.env`, and `config.json` remain readable for compatibility). Run `memorix setup --agent <agent>` without `--global` only when you intentionally want repo-local rules or hooks.

<h2 id="quick-start"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-quick-start.svg"><img src="assets/tags/section-quick-start.svg" alt="Quick Start" height="32" /></picture></h2>

### 1. Connect your agent in one command

```bash
memorix setup --agent claude --global       # Claude Code
memorix setup --agent codex --global        # OpenAI Codex CLI
memorix setup --agent cursor --global       # Cursor
memorix setup --agent antigravity --global  # Antigravity
memorix setup --agent copilot --global      # GitHub Copilot CLI
memorix setup --agent windsurf --global     # Windsurf
memorix setup --agent gemini-cli --global   # Gemini CLI
memorix setup --agent opencode --global     # OpenCode
memorix setup --agent pi --global           # pi coding agent
memorix setup --agent kiro --global         # Kiro
memorix setup --agent trae --global         # Trae
memorix setup --agent codebuddy --global    # CodeBuddy Code
memorix setup --agent openclaw --global     # OpenClaw
memorix setup --agent hermes --global       # Hermes Agent
memorix setup --agent omp --global          # Oh-my-Pi
memorix setup --agent dsh --global          # DeepSeek Harness
memorix setup --agent workbuddy --global    # WorkBuddy
memorix setup --agent grok --global         # Grok Build
```

Add `--noHooks` if you want MCP + guidance without automatic hook capture.

<details>
<summary><strong>What <code>memorix setup</code> installs per agent (18 targets)</strong></summary>

- **Claude Code**: installs the official Memorix plugin package, appends `CLAUDE.md` guidance, and enables hooks unless `--noHooks` is passed.
- **Codex**: installs one user-level Memorix plugin with bundled stdio MCP, skills, and lifecycle hooks without altering project `.codex` config or sandbox settings. Approve the hook once in `/hooks` when prompted.
- **GitHub Copilot CLI**: installs the Copilot plugin package and official Memorix skills.
- **Pi**: installs the Pi extension/skills package and native MCP config (`~/.pi/agent/mcp.json` or `.pi/mcp.json`) with async non-blocking hooks.
- **Cursor / Windsurf / Kiro / Trae**: writes the MCP, rules, steering, and hooks config supported by each IDE.
- **Gemini CLI**: installs the extension package, `GEMINI.md`, hooks, and skills.
- **OpenCode**: installs the local plugin file, `opencode.json`, skills, and `AGENTS.md` guidance.
- **Antigravity**: installs the official plugin package (`plugin.json`, `mcp_config.json`, `hooks.json`, rules, skills) under `~/.gemini/config/plugins/memorix` or `.agents/plugins/memorix`.
- **OpenClaw**: installs an OpenClaw-compatible bundle (`.mcp.json`, skills, and async `HOOK.md`/`handler.ts` hook pack).
- **Hermes Agent**: installs into Hermes home (`%LOCALAPPDATA%\hermes`, `~/.hermes`, or `HERMES_HOME`), enables the plugin in `config.yaml`, registers hooks/commands/skills, and writes MCP config.
- **CodeBuddy Code**: installs a user-scope local marketplace plugin under `~/.codebuddy/memorix-local` with MCP, skills, and hooks without changing model or permission files.
- **Oh-my-Pi**: installs an `omp.extensions` package with async extension hooks, a `memorix` command, official skills, and MCP config.
- **DeepSeek Harness**: adds a `@deepseek-ai/dsh-mcp-client` row in `$DSH_HOME/cordis.patch.yml`, appends `AGENTS.md` guidance, and installs official skills under `$DSH_HOME/skills`.
- **WorkBuddy**: writes a Memorix MCP row into `~/.workbuddy/mcp.json` (or `<project>/.workbuddy/mcp.json`) and appends `AGENTS.md` guidance.
- **Grok Build**: installs native lifecycle hooks under `~/.grok/hooks/memorix.json` and `~/.grok/AGENTS.md` (pass `--mcp http` to write `[mcp_servers.memorix]`).

</details>

**Manual stdio MCP entry** (for any MCP-compatible host):

```json
{
  "mcpServers": {
    "memorix": {
      "command": "memorix",
      "args": ["serve"]
    }
  }
}
```

> For npm-based MCP clients or registry testers, use `npx -y memorix serve`. For manually managed Claude Code entries, include `"alwaysLoad": true` so tools load in print mode (`memorix doctor agents --agent claude` checks and repairs this automatically).

**Optional shared HTTP daemon + Resident Hook IPC + Web Dashboard:**

```bash
memorix background start
# MCP endpoint: http://localhost:3211/mcp · Dashboard: http://localhost:3211
# Automatically opens the local Named Pipe / Unix Domain Socket for <5ms hook dispatch
```

### 2. Inspect, Project & Manage from the CLI

```bash
# Task-lensed Memory Autopilot & continuation
memorix --cwd /path/to/repo context "debug flaky sse reconnect" --brief-json
memorix --cwd /path/to/repo resume "continue release checklist"

# Search, store, and inspect memories
memorix memory search --query "release blocker"
memorix reasoning search --query "why sqlite"

# Project SQLite memory into an auditable Markdown + [[wikilinks]] tree
memorix memory project-md --dry-run
memorix memory project-md --out ./.memorix/projection

# Curated long-term memory lifecycle
memorix memory long-term add --kind procedural --scope user --portability portable \
  --title "Release verification" --text "Run full tests and packed-package smoke before publishing."
memorix memory long-term approve --id <id> --reason "Verified operator preference"

# Git Memory & interactive Terminal Control Plane
memorix git-hook --force
memorix ingest log --count 20
memorix workbench
```

### 3. Auditable Markdown Projection (`memorix memory project-md`)

```text
.memorix/projection/
├── INDEX.md
├── .projection-manifest.json
├── entities/
│   └── auth-gateway-a89f3dbe.md
├── observations/
│   └── obs-42-bearer-tokens.md
└── long-term/
    ├── semantic/
    │   └── ltm-9c2a-api-auth.md
    └── procedural/
        └── ltm-4f1b-release-gate.md
```

<sub>Deterministic YAML frontmatter, <code>valid_from</code> / <code>valid_until</code> / <code>superseded_by</code> tables, Evidence provenance, and bidirectional <code>[[wikilinks]]</code>. Repeat runs skip unchanged files and never delete your hand-written notes.</sub>

<details>
<summary><strong>Controlled media &amp; uninstall commands</strong></summary>

#### Controlled media (opt-in)

Local imports are hashed and stored outside the Git worktree (100 MiB default cap; automatic vision analysis capped at 20 MiB with graceful text fallback). `memorix_media` is available in `lite`, `team`, and `full` profiles (omitted from `micro` to keep coding-agent schemas compact). Paid MCP media generation is disabled by default unless `MEMORIX_MCP_MEDIA_GENERATION=1` is set.

```bash
memorix media import --path ./architecture.png --json
memorix media attach --asset <asset-id> --title "Architecture diagram" --json
memorix media derive-pdf --asset <asset-id> --attach --json
memorix media derive-audio --asset <asset-id> --attach --json
memorix media generate image --prompt "A clean system architecture diagram" --json
memorix media status --job <media-job-id> --json
```

#### Uninstall

```bash
memorix uninstall --dry-run
memorix uninstall --background --hooks
memorix uninstall --yes --background --hooks --purge-data
npm uninstall -g memorix
```

`memorix uninstall` reports MCP config entries for manual review instead of silently rewriting third-party config files.

</details>

<h2 id="memory-model"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-memory-model.svg"><img src="assets/tags/section-memory-model.svg" alt="Memory Model" height="32" /></picture></h2>

| Layer | Stores | Best for |
| --- | --- | --- |
| **Observation Memory** | Facts, gotchas, fixes, implementation notes with Bi-Temporal validity (`validFrom` / `validUntil` / `supersededBy`) | *"How does this work right now?"* |
| **Reasoning Memory** | Design rationale, alternatives, constraints, trade-offs, risks | *"Why did we choose this?"* |
| **Git Memory** | Commit-derived engineering facts | *"What changed and where?"* |
| **Code Memory** | Files, TS/JS symbols, import edges, memory-to-code freshness | *"Which live code should I inspect first?"* |
| **Curated Long-Term Memory** | Reviewed episodic, semantic, or procedural anchors with evidence provenance | *"What durable rule or lesson applies next time?"* |
| **Compact Continuity** | Recent host-native compact summaries and lifecycle checkpoints | *"What survived the last context compaction?"* |

- **Bi-Temporal accuracy by default**: `RetrievalFacade` applies `RetrievalPolicy` (recency boost, admission weighting, surfaced demotion, and bi-temporal validity) so resolved, expired, or superseded memories do not pollute active tasks, while `asOf` lets you inspect historical project state at any timestamp.
- **Sleep-Time Consolidation**: When the background daemon is idle, `sleep-reflection` clusters recurring observations into source-backed long-term candidates and flags stale/superseded evidence cards — non-destructive and 100% idempotent.
- **Strict promotion & privacy boundaries**: Explicit `memorix_store` long-term requests auto-qualify with provenance; hook/Git captures remain pending candidates until reviewed. Only explicitly created or user-confirmed `user + portable` items can cross local projects; personal memories never leak into shared exports or Markdown projections.
- **Bounded Memory Autopilot**: `memorix context "..."` builds a task-lensed Workset (bugfix, release, onboarding, refactor) with strict token budgets and receipts; `memorix resume "..."` adds only fresh continuation context rather than dumping old transcripts.

<h2 id="runtime-modes"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-runtime.svg"><img src="assets/tags/section-runtime.svg" alt="Runtime Modes" height="32" /></picture></h2>

| Goal | Command |
| --- | --- |
| Install an agent integration | `memorix setup --agent <agent> --global` |
| Verify or repair agent integrations | `memorix doctor agents`, `memorix repair agents` |
| Expose compact stdio MCP (`micro`, 8 tools) | `memorix serve` |
| Run shared HTTP MCP + Dashboard + Hook IPC + Sleep-Time worker | `memorix background start` |
| Debug HTTP MCP in the foreground | `memorix serve-http --port 3211` |
| Project memories into auditable Markdown | `memorix memory project-md [--out <dir>] [--dry-run]` |
| Manage reviewed long-term memory | `memorix memory long-term list\|show\|add\|promote\|qualify\|approve\|archive\|supersede` |
| Retire memories from retrieval | `memorix purge` (current project) / `memorix purge --all --yes` |
| Inspect native compaction checkpoints | `memorix checkpoint list\|show\|context\|archive` |
| Open interactive terminal control plane | `memorix workbench` |
| Launch built-in terminal Coding Agent (`memcode`) | `memorix` or `memcode` |
| Run multi-worker orchestrated tasks | `memorix orchestrate --goal "..."` |

**MCP Tool Profiles:** `memorix serve` defaults to `--mode micro` (**8 tools**) to keep agent tool schemas tiny. `memorix setup` installs `--mode lite` (**21 tools**) for everyday memory, continuity, media, and session workflows. Use `--mode team` (**29 tools**) for multi-agent coordination, or `--mode full` (**48 tools**) for all advanced and compatibility tools.

<h2 id="memcode-bundled-terminal-agent"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-memcode.svg"><img src="assets/tags/section-memcode.svg" alt="memcode" height="32" /></picture></h2>

`memcode` is Memorix's bundled, Pi-derived terminal Coding Agent — ready to use without installing a separate Pi CLI, backed by the exact same project memory pool as your MCP-connected agents, and built on the Pi 1.10.0 terminal renderer. Use `/thinking` to select a supported reasoning level and `/memory` to inspect the memory extension. Use `/memory review 7` to see why a memory is trusted or paused. The [migration guide](docs/MEMCODE.md#one-memcode-runtime) covers the retired Pi selectors.

```bash
memorix          # interactive terminals open built-in memcode
memcode          # direct command
memcode --memory-mode manual  # use /memory commands without automatic recall or capture
memcode -p "summarize this repo"
```

See [docs/MEMCODE.md](docs/MEMCODE.md) for the full memcode guide.

<h2 id="configuration"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-configuration.svg"><img src="assets/tags/section-configuration.svg" alt="Configuration" height="32" /></picture></h2>

Minimal `~/.memorix/config.toml` (LLM formation and embeddings are completely optional — local BM25/FTS5 works out of the box):

```toml
[agent]
provider = "openai"
model = "gpt-4o"
api_key = "..."

[memory.llm]
provider = "openai"
model = "gpt-4o-mini"
api_key = "..."

[embedding]
provider = "auto"

[memory]
inject = "minimal"
formation = "active"
```

Keep API keys in `~/.memorix/config.toml` or user environment variables — never commit secrets to Git.

<details>
<summary><strong>Supported memory LLM &amp; embedding presets (OpenRouter, LiteLLM, Atlas Cloud, Requesty, API Route, Cheaper Inference, Runcrate, Morse, Atlara, Hopscotch, MiniMax)</strong></summary>

| Preset | `[memory.llm] provider` | Endpoint | Env Key (or `MEMORIX_LLM_API_KEY`) |
| --- | --- | --- | --- |
| **OpenRouter Embeddings** | `embedding.provider = "api"` | `https://openrouter.ai/api/v1` (`qwen/qwen3-embedding-8b`) | `OPENROUTER_API_KEY` / `MEMORIX_EMBEDDING_API_KEY` |
| **LiteLLM Proxy** | `litellm` | Local or hosted LiteLLM OpenAI-compatible proxy | `LITELLM_API_KEY` |
| **Atlas Cloud** | `atlascloud` | `https://api.atlascloud.ai/v1` | `ATLASCLOUD_API_KEY` |
| **Requesty** | `requesty` | `https://router.requesty.ai/v1` | `REQUESTY_API_KEY` |
| **[API Route](https://www.api-route.com)** | `apiroute` | `https://global.api-route.com/v1` (`deepseek-v4.1-flash`) | `API_ROUTE_API_KEY` |
| **[Cheaper Inference](https://cheaperinference.com)** | `cheaperinference` | `https://api.cheaperinference.com/v1` (`gpt-5.4-mini`) | `CHEAPER_INFERENCE_API_KEY` |
| **[Runcrate](https://runcrate.ai)** | `runcrate` | `https://api.runcrate.ai/v1` (`deepseek-ai/DeepSeek-V4.1-Flash`) | `RUNCRATE_API_KEY` |
| **[Morse](https://trymorse.ai/inference?src=gh-memorix)** | `morse` | `https://inference.trymorse.ai/v1` (`z-ai/glm-5.3-flash-uncensored`) | `MORSE_API_KEY` |
| **[Atlara](https://atlara.ai)** | `atlara` | `https://api.atlara.ai/v1` (`DeepSeek-V4.1-Flash`) | `ATLARA_API_KEY` |
| **[Hopscotch](https://hopscotchlabs.ai)** | `hopscotch` | `https://api.hopscotchlabs.ai/v1` (`z-ai/glm-5.3`) | `HOPSCOTCH_API_KEY` |
| **MiniMax Media** | CLI / opt-in MCP | Global & China endpoints | `MINIMAX_API_KEY` / `MINIMAX_CN_API_KEY` |

Full preset details and embedding options live in [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

</details>

<h2 id="docker"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-docker.svg"><img src="assets/tags/section-docker.svg" alt="Docker" height="32" /></picture></h2>

Docker is an optional VPS/hosted HTTP deployment path (not required for local development or stdio MCP):

```bash
docker compose up --build -d
```

Endpoints: Dashboard `http://localhost:3211` · MCP `http://localhost:3211/mcp` · Health `http://localhost:3211/health`. Ensure the container can access repository paths passed via `projectRoot`.

<h2 id="sdk"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-sdk.svg"><img src="assets/tags/section-sdk.svg" alt="SDK" height="32" /></picture></h2>

```ts
import { createMemoryClient } from 'memorix/sdk';

const client = await createMemoryClient({ projectRoot: '/path/to/repo' });

await client.store({
  entityName: 'auth-module',
  type: 'decision',
  title: 'Use short-lived bearer tokens for local HTTP control plane',
  narrative: 'Replaced session cookies to support stateless MCP v2 clients safely.',
});

const results = await client.search({ query: 'auth decision' });
await client.close();
```

**Embodied AI & Edge Hardware (Git-free):** Pass `{ deviceId, environmentId, dataDir }` to `createMemoryClient()` with optional `spatialContext` (frame/zone/pose) and `executionOutcome` (success/failure/human_corrected), or connect directly from ROS2 / Jetson / Python via the zero-dependency local IPC client ([clients/python/memorix_ipc.py](clients/python/memorix_ipc.py)).

<h2 id="docs"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-docs.svg"><img src="assets/tags/section-docs.svg" alt="Docs" height="32" /></picture></h2>

| Guide | When to read |
| --- | --- |
| [Docs Map](docs/README.md) | Shortest route to the right reference |
| [Setup Guide](docs/SETUP.md) | Installing, `memorix setup`, stdio vs HTTP |
| [Integration Surfaces](docs/INTEGRATIONS.md) | Plugin packages, MCP, rules, hooks, skills support matrix |
| [Configuration](docs/CONFIGURATION.md) | TOML config, provider presets, compatibility files |
| [API Reference](docs/API_REFERENCE.md) | MCP tools and CLI command reference |
| [Git Memory](docs/GIT_MEMORY.md) | Commit ingestion and searchable engineering truth |
| [Docker](docs/DOCKER.md) | Containerized HTTP control-plane deployment |
| [memcode](docs/MEMCODE.md) | Bundled Pi-derived terminal Coding Agent with Memorix memory |
| [Agent Playbook](docs/AGENT_OPERATOR_PLAYBOOK.md) | AI-facing operational guide for install, binding, hooks, and troubleshooting |
| [Development](docs/DEVELOPMENT.md) | Contributing, testing, and release checks |
| [Changelog](CHANGELOG.md) | Release history and migration notes |

LLM-friendly summaries: [llms.txt](llms.txt) · [llms-full.txt](llms-full.txt).

<h2 id="development"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-development.svg"><img src="assets/tags/section-development.svg" alt="Development" height="32" /></picture></h2>

```bash
git clone https://github.com/AVIDS2/memorix.git
cd memorix
npm install
npm run build
npm run lint
npm test
```

## Community

Desktop and shell integrations built on Memorix:

- [omarchy-memorix](https://github.com/mbot11/omarchy-memorix) — a native [Omarchy](https://omarchy.org) shell bar widget: pool stats, live global search, per-project breakdown, recent memories, and a workbench launcher. Read-only over `~/.memorix/data`; no daemons, no telemetry.

Built something on top of Memorix? Open a PR to list it here.

<h2 id="acknowledgements"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-acknowledgements.svg"><img src="assets/tags/section-acknowledgements.svg" alt="Acknowledgements" height="32" /></picture></h2>

Memorix draws inspiration from the MCP ecosystem and pioneering memory systems including `mcp-memory-service`, `MemCP`, `claude-mem`, `Mem0`, `Zep/Graphiti`, `Letta`, `OpenViking`, and `Basic Memory`. The bundled `memcode` agent is derived from the Pi coding agent stack (`@earendil-works/pi-coding-agent`) with native Memorix memory integration.

<h2 id="license"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-license.svg"><img src="assets/tags/section-license.svg" alt="License" height="32" /></picture></h2>

[Apache 2.0](LICENSE)

<h2 id="star-history">Star History</h2>

<a href="https://github.com/AVIDS2/memorix/stargazers">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://mem.rglens.com/metrics/star-history-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="https://mem.rglens.com/metrics/star-history-light.svg">
    <img alt="Memorix Star History" src="https://mem.rglens.com/metrics/star-history-light.svg" width="100%">
  </picture>
</a>

<sub>Updated automatically from GitHub's privacy-safe star history API. No generated PRs.</sub>
