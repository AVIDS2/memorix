# Memorix API Reference

This document covers the main Memorix MCP tools and the most important behavior to know when integrating from an IDE or agent.

Memorix exposes:

- core memory tools
- reasoning and session tools
- maintenance and retention tools
- CodeGraph Memory, project context, and context pack tools
- workspace and rules sync tools
- orchestration coordination tools
- privacy-safe handoff diagnostics
- dashboard and optional graph compatibility tools

It also exposes a CLI for terminal workflows. The CLI is not a raw mirror of MCP tool names: the CLI is what you run by hand to inspect and manage memory, while MCP is how IDEs and agents integrate.

---

## Capability guide

| Capability | What it does | Entry point |
| --- | --- | --- |
| **Memory Autopilot** | Bounded, task-lensed Workset (bugfix, feature, release, onboarding, refactor) with start files, current facts, cautions, and compact JSON receipts | `memorix context "..." --brief-json`, `memorix resume "..."`, `memorix_project_context` |
| **Observation & Bi-Temporal Memory** | Searchable facts, fixes, gotchas, and decisions with `validFrom` / `validUntil` / `supersededBy` lifecycle | `memorix memory`, MCP memory tools |
| **Curated Long-Term Memory** | Reviewed episodic, semantic, and procedural memory with evidence provenance; only explicit `user + portable` items cross local projects | `memorix memory long-term` |
| **Sleep-Time Reflection** | Non-destructive, idempotent idle consolidation that promotes recurring patterns into long-term candidates and marks stale evidence cards | Automatic via `memorix background start` |
| **Auditable Markdown Projection** | Deterministic, privacy-filtered Markdown tree (`INDEX.md`, `entities/`, `observations/`, `long-term/`) with YAML frontmatter & `[[wikilinks]]` | `memorix memory project-md [--out <dir>] [--dry-run]` |
| **Code Memory & Git Memory** | Local code snapshots, TypeScript/JS symbol graph, file-to-memory freshness, and commit-derived engineering facts | `memorix codegraph`, `memorix ingest commit`, git hook |
| **Reasoning & Knowledge Workspace** | Design rationale, trade-offs, review-gated claims, Markdown pages, and canonical project workflows | `memorix reasoning`, `memorix knowledge` |
| **Agent Setup & Doctor** | One-command setup for 21 tools (plugins, extensions, MCP, hooks, rules, skills) plus drift detection and repair | `memorix setup --agent <agent> --global`, `memorix doctor agents` |
| **Resident IPC Hooks & Skills** | Low-latency Named Pipe / UDS hook capture with automatic fallback, plus reusable skills promoted from durable lessons | `memorix hooks`, `memorix skills` |
| **Workbench, Dashboard & HTTP** | Interactive terminal TUI, local Web Dashboard, and shared HTTP MCP control plane with preview-first maintenance | `memorix workbench`, `memorix dashboard`, `memorix background start` |
| **Orchestration & Team Locks** | Multi-worker task planning, worktree isolation, file locks, inbox messaging, and verification gates | `memorix orchestrate`, `memorix team`, `memorix lock` |
| **Built-in `memcode`, CLI & SDK** | Bundled `memcode` terminal agent with its memory extension, operator CLI, and typed `createMemoryClient()` SDK | `memorix`, `memcode`, `memorix/sdk` |
| **[Embodied memory preview](REPLAY.md)** | Inspect isolated visual recall and conflict handling with synthetic data | `memorix-replay-demo` |
| **[Everyday assistant](COMPANION.md#try-a-local-notebook)** | Try local work and personal notebooks without Git from 2.6.2 onward | `memorix assistant --profile work`, `client.companion({ everyday: true })` |
| **Verify an installation** | Write, find and read a disposable note across processes | `memorix doctor verify` |
| **[Local notes and repairs](LOCAL_CONTEXT_AND_REPAIRS.md)** | Control which checkouts may recall a named note and review evidence for a repair | `memorix memory local list`, `memorix memory learn --json` |
| **Optional Multi-Device Sync** | Privacy-filtered event relay (GitHub JSONL, filesystem, S3, Postgres or Cloudflare Workers/D1) keeping local SQLite canonical | `memorix sync store status\|push\|pull\|watch` |

## TypeScript SDK

Run this as an ES module in a Git checkout with `memorix` installed as a dependency.
The write is deliberate. It saves a project convention that another assistant can retrieve.

```ts
import { createMemoryClient } from 'memorix/sdk';

const client = await createMemoryClient({ projectRoot: process.cwd() });
try {
  const result = await client.store({
    entityName: 'build',
    type: 'decision',
    title: 'Test cache',
    narrative: 'LAB_CACHE=/mnt/fast/cache',
    topicKey: 'env/LAB_CACHE',
  });
  if (result.restoredFrom) console.log('Previous status', result.restoredFrom);
  console.log(await client.search({ query: 'LAB_CACHE' }));
} finally {
  await client.close();
}
```

## CLI recipes

Run individual commands as needed. Inspect a Markdown export with `--dry-run` before writing files. Replace example paths and identifiers with your own.

```bash
# Task-lensed Memory Autopilot & continuation
memorix --cwd /path/to/repo context "debug flaky sse reconnect" --brief-json
memorix --cwd /path/to/repo resume "continue release checklist"

# Search, store, and inspect memories
memorix memory search --query "release blocker"
memorix reasoning search --query "why sqlite"

# Also list unreviewed automatic captures, then open one by its ref
memorix memory search --query "release blocker" --include-captures
memorix memory detail obs:42@org/project --include-captures

# Project SQLite memory into an auditable Markdown + [[wikilinks]] tree
memorix memory project-md --dry-run
memorix memory project-md --out ./.memorix/projection

# Curated long-term memory lifecycle
memorix memory long-term add --kind procedural --scope user --portability portable \
  --title "Release verification" --text "Run full tests and packed-package smoke before publishing."
memorix memory long-term approve --id "$MEMORY_ID" --reason "Verified operator preference"

# Git Memory & interactive Terminal Control Plane
memorix git-hook
memorix ingest log --count 20
memorix workbench
```

### Auditable Markdown Projection (`memorix memory project-md`)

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

## 1. CLI vs MCP

Use **MCP** when:

- an IDE or agent needs tool calls
- you want the full API
- you are integrating Memorix into an MCP-capable client

Use the **CLI** when:

- you want to inspect or change project state from a terminal
- you are on SSH / VPS Docker / CI / NAS and want direct commands
- you want readable, namespaced actions instead of raw MCP tool payloads
- you want full access to Memorix CLI capabilities without depending on an MCP client

The current CLI namespaces are:

- `memorix session`
- `memorix identity`
- `memorix memory`
- `memorix codegraph`
- `memorix knowledge`
- `memorix reasoning`
- `memorix retention`
- `memorix formation`
- `memorix audit`
- `memorix transfer`
- `memorix skills`
- `memorix team`
- `memorix task`
- `memorix message`
- `memorix lock`
- `memorix handoff`
- `memorix poll`
- `memorix receipt`
- `memorix sync`
- `memorix ingest`
- `memorix media`
- `memorix workbench`

Typical examples:

```bash
memorix --cwd /path/to/repo resume "continue auth bug"
memorix identity join --agent-type codex --name codex-main
memorix session start --agent codex-main --agent-type codex --join-team --use
memorix memory search --query "release blocker"
memorix memory store --text "private triage note" --visibility personal
memorix codegraph refresh
memorix codegraph status --json
memorix knowledge status
memorix reasoning search --query "why sqlite"
memorix retention status
memorix task list
memorix task claim --taskId <id> --agentId <agent-id>
memorix message inbox --agentId <agent-id>
memorix lock status --file src/cli/index.ts
memorix audit project
memorix transfer export --format markdown --out ./memorix-export.md
memorix skills show --name auth-pattern
memorix sync workspace --action scan
memorix sync store status --json
memorix sync store push
memorix sync store pull
memorix sync store push --scope user
memorix sync store watch --scope user --interval 300
memorix sync store device rotate
memorix ingest image --path ./diagram.png
memorix media import --path ./architecture.png
memorix media attach --asset <asset-id> --title "Architecture diagram"
memorix poll --agentId <agent-id>
memorix receipt --json --probe "release blocker"
```

The CLI is for direct terminal use, not a 1:1 mirror of MCP tool names. It does not require an MCP connection. `--cwd` selects a Git project from any shell; an unbound terminal has project-visible access only, including transfer exports. `memorix identity join|use|clear` makes personal/team access and coordination explicit, while `--as <agent-id>` is the one-command equivalent for scripts. The only MCP-only area is the optional graph-compatibility tools (`create_entities`, `read_graph`, and related tools) for workflows that expect the official memory-server style graph API.

`memorix sync store` is an explicit, opt-in multi-device observation relay. It
uses the current Git project as its namespace by default (`--scope project`),
or every local project with `--scope user`. `MEMORIX_SYNC_PROJECTS` limits a
device to the listed project ids. It excludes personal/agent-targeted
and unqualified records, except automatic captures when
`MEMORIX_SYNC_CAPTURES` is set (see [configuration](CONFIGURATION.md#automatic-captures)), keeps a local retry outbox, and stores cursors locally.
The default `status` action is preview-only. `push` and `pull` sync in both
directions by default. Use `--pull-only` to prevent uploads or `--push-only`
to prevent downloads; the flags cannot be combined.
GitHub stores immutable JSONL event
blobs; it does not receive `memorix.db`, `memorix.db-wal`, or `memorix.db-shm`.
`memorix sync store watch` starts an opt-in foreground loop suitable for a
process supervisor. It syncs immediately, then waits 300 seconds by default
(`--interval` accepts whole seconds from 5 to 3600). Use `--pull-only` or
`--push-only` to restrict the direction, and `--dry` to preview changes. With
`--json`, each completed cycle writes one JSON object to stdout; retry
warnings go to stderr. Interrupting the command prevents another cycle from
starting and lets any active transfer finish.

Use `memorix sync store compact --dry --through device=sequence` to preview
remote log cleanup; add `--yes` only when the acknowledged cutoffs are correct.
With `MEMORIX_SYNC_CLEANUP` set on every device, `compact --acknowledged` works
out safe cutoffs itself and reports what blocks them. `device list` and
`device retire <device-id>` manage the devices it waits for. See
[acknowledged relay cleanup](CONFIGURATION.md#acknowledged-relay-cleanup).
The S3 adapter supports an optional `MEMORIX_SYNC_S3_PREFIX` so several
independent stores can share one bucket without crossing key spaces.

Credentials recognized by the built-in filter are replaced with `[REDACTED]` in
the relayed copy only; the local record keeps its original text. Events already
on the relay are not rewritten, so rotate any credential shared earlier.

The filter covers key/value assignments, password and token flags, passwords in
URLs, HTTP authorization headers, private key blocks and common token prefixes.
It is a safety net, not a guarantee: a secret without a recognizable shape is
sent as written. After an upgrade, a device sends its own affected notes once
more in redacted form. Upgrade all devices together. An edit from an upgraded
device can replace the original text on a device with an older filter.

### Saved project topics

A topic key gives a project convention a stable name. Use a short, non-secret
identifier such as `env/LAB_CACHE`. Keys are case sensitive. Do not include
surrounding whitespace, credentials or a shell assignment in the key.
Use a different key for each setting. The note is ordinary text. Memorix
does not evaluate it, expand variables, or import your environment.

```sh
memorix memory store --topic-key env/LAB_CACHE --text "LAB_CACHE uses the scratch volume"
memorix memory detail --topic-key env/LAB_CACHE --json
memorix memory store --topic-key env/LAB_CACHE --text "LAB_CACHE uses the secondary volume"
memorix memory detail --topic-key env/LAB_CACHE
```

The second write replaces the saved content under the same observation ID.
The revision counter increases. Include any facts that must survive replacement.
On an ordinary CLI or MCP update, omitting visibility preserves the current
scope. New records default to project visibility. A key is shared across
visibility levels within the project and grants no extra permissions.

In MCP, send `topicKey` with the usual `memorix_store` fields. Confirmed
keyed notes skip model-driven formation and narrative compression. Credential
filtering still applies. Tentative proposals follow the confirmation rule
under [memorix_store](#memorix_store). An exact read uses `memorix_detail`
with `{"topicKey":"env/LAB_CACHE"}` and no IDs. CLI JSON returns one compact
record in `documents` with `observationId`, `topicKey`, `revisionCount`,
`visibility`, title, narrative and facts. Exact lookup reads SQLite directly,
independent of search ranking. It does not grant approval or force the note
into future prompts.

To retire a convention, pass its numeric ID to `memorix memory resolve --id 42`
or call `memorix_resolve` with `{"ids":[42]}`. This keeps the record for
history. Missing, inactive, out-of-date and unauthorized topics produce
the same no-match response. The CLI exits nonzero. A later authorized
write with the same key reactivates the record. In the CLI, `memorix memory store --json` includes `restoredFrom` on reactivation. The SDK exposes the same optional field on the store result. A plain CLI or MCP receipt says, for example, `restored from archived`. Use a different key if the previous record should stay archived.

### Topic history

Since 2.6.0, each counted update to an eligible SQLite topic saves its previous body in the same transaction. Search, briefs, exports and MCP detail still use the current record. Earlier text already lost before this upgrade cannot be reconstructed.

```bash
memorix memory history --id 42 --json
memorix memory restore --id 42 --revision 1
```

Use the observation ID returned by detail. Inspect the revision before restoring. Restore writes the selected title, text, facts, file list and concepts as a new revision under the current topic's access and expiration rules. It requires write access. If the topic changes during restore, inspect it again. It does not undo code changes.

- In Dashboard, expand the observation and choose **Previous versions** to see up to 20 earlier entries. The unbound dashboard has project visibility only.
- In the SDK, `await client.history(id)` returns retained readable versions in revision order, including the current one. `await client.getAsOf(id, isoTimestamp)` looks up recorded time, which can differ from the event date. Both apply current permissions as well as restrictions on each snapshot.
- Up to 50 prior versions per observation are kept. Inactive and expired records are unavailable. Resolving, archiving or deleting the observation clears its stored revisions. Reactivation cannot recover that history. Backups and files previously exported by the owner are separate.
- Personal companion topics are excluded. The [companion controls](COMPANION.md#owner-controls) operate on active records only.

### Memory Autopilot, Code State, and Context Packs

Memory Autopilot is the default agent-facing path for coding context. It builds a bounded task Workset instead of dumping old chat text: current project facts, Code State, selected observations, source-backed claims, matching knowledge/workflow starts, cautions, and verification hints. Code State stores versioned local file, symbol, import-edge, and memory-to-code reference facts beside project memory. It is not a replacement for normal file reads. Its job is to help agents decide which memories still point at current code, which ones are stale, and which files/symbols deserve inspection next.

CLI:

```bash
memorix codegraph refresh
memorix codegraph status
memorix codegraph status --json
memorix context
memorix context --task "continue auth bug"
memorix context "continue auth bug"
memorix resume "continue auth bug"
memorix checkpoint list
memorix checkpoint context --task "continue auth bug"
  memorix context --task "prepare 1.8.0 release"
memorix explain
memorix codegraph context-pack --task "continue auth bug"
```

MCP:

- `memorix_project_context` builds the default Memory Autopilot brief. It can auto-refresh Code State when the local index is missing or stale, infer a task lens (`bugfix`, `feature`, `release`, `onboarding`, `refactor`, `docs`, `test`, or `general`), then return current project facts, Start here files, selected evidence, stale/suspect cautions, and lens-specific verification hints.
- `memorix_codegraph_status` returns provider/index counts for the current project.
- `memorix_context_pack` builds a task-specific packet with reliable current memories, lower-trust unbound memories, current code facts, freshness warnings, suggested reads, and suggested verification.
- `memorix_graph_context` and `memorix memory graph-context` rank active observations readable by the current identity. The overview excludes pending candidates, ephemeral records, superseded or expired entries and records held by feedback or source review before ranking and quality checks. Memcode limits its overview to project visibility. Explicit detail lookup retains its own visibility rules.
- The graph baseline defaults to five entries and accepts a limit from 1 to 256. It can add up to three direct neighbors with provenance under a separate evidence budget. Above 256 eligible entries, the packet's quality audit and risks describe the retained candidates and neighbors only. The summary reports coverage. Ranking still considers every eligible page. See [the overview benchmark](BENCHMARKS.md#project-graph-overview).

`memorix context` defaults to `--refresh auto`, so first use can seed Code State without a separate manual `memorix codegraph refresh`. Its brief puts live package/changelog/Git facts before memory hints and flags an old `ACTIVE_WORK.md`, legacy `progress.txt`, or legacy dev-log note as historical when it predates the latest changelog, so agents should treat current facts as the source of truth when files disagree. Use `--brief-json` for the same bounded brief plus a receipt of selected and omitted evidence; `--json` remains the detailed legacy diagnostic form. Task lenses keep the packet shaped to the work: bugfix briefs prefer failing tests and repros, release briefs prefer metadata/changelog/package checks, and onboarding briefs prefer docs and entry points while hiding unrelated suspect details. Continuation delivery is separate from the task lens: continuation language in `memorix_project_context` enables a bounded prior-work projection, and `memorix resume "..."` makes that choice explicit. It includes only the latest useful session summary, up to three readable durable memories, and at most one recent source-labelled compact checkpoint. Checkpoints are host lifecycle evidence, not durable memory or transcript backups; ordinary new tasks do not receive historical-session context. A completed MCP brief is the default retrieval boundary: search, detail, or Context Pack should expand it only for a named missing fact or an explicit request for deeper history. Use `--refresh never` for read-only inspection and `--refresh always` when you want to force a fresh scan.

Project-specific generated, vendored, or cache paths can be excluded from Code State with `[codegraph].exclude_patterns` in `memorix.toml` or `~/.memorix/config.toml` (`codegraph.excludePatterns` in legacy YAML). User patterns extend the built-in excludes and are applied to indexing, Project Context suggested reads, and Context Pack suggested reads.

The built-in provider now has two honest layers: Lite keeps bounded structural
facts for every supported language, while the TypeScript Compiler API adds
source-backed symbols and relations for TypeScript, TSX, and JavaScript files.
Semantic refreshes re-index the changed files and their local import dependents
inside one SQLite transaction. A compiler failure is recorded as a partial
CodeGraph state and does not claim that the semantic layer is ready. Use
`memorix codegraph refresh --max-files <n>` for an explicit scan cap, and
`npm run benchmark:codegraph:scale -- --tmp-root <E:/path>` only for an opt-in
generated scale probe.

The Dashboard `/api/codegraph` endpoint is read-only and reports semantic
coverage separately from the Memory Map. A validated `scip print --json`
payload can be normalized into the same bounded external outline used by the
optional CodeGraph provider; it is never written into Memorix's canonical
symbol/edge tables, and Memorix never installs or configures a SCIP tool.

SessionStart hooks keep the default minimal hint lightweight. When memory behavior is configured with `sessionInject=full`, Codex receives the compact Memory Autopilot brief at session start instead of only listing recent text memories. After a native compact, Codex receives one bounded checkpoint through its official `SessionStart` compact context channel. Claude Code receives one bounded checkpoint through the next official `UserPromptSubmit` context channel, then delivery stops. Pi and Oh-my-Pi retain the native summary fields their extension API exposes; hosts that do not expose a summary remain labelled as lifecycle-only. Set `memory.inject = "silent"` to disable automatic hook delivery.

The intended loop for agents is: get the project brief when it helps, inspect the suggested current files, use stale or unbound memory only as a lead, store durable outcomes after the work changes the project, and resolve obsolete memories.

### Task Continuity

Task Continuity is a small append-only ledger for one coding task. It keeps
requirements, decisions, verification states, risks, and the final outcome
together without copying the underlying observation or source evidence.

CLI:

```bash
memorix continuity start --task "Harden the release path" --requirements "keep 1.9.x,run CI"
memorix continuity record --task-id <id> --kind decision --content "Use the existing release gate"
memorix continuity record --task-id <id> --kind verification --verification-status passed --content "Full CI passed"
memorix continuity record --task-id <id> --kind verification --verification-id ci --verification-status passed --idempotency-key ci-pass-1 --content "Full CI passed"
memorix context "continue the release path" --task-id <id>
memorix continuity close --task-id <id> --status completed --content "Ready for release"
```

MCP uses `memorix_continuity` with actions `start`, `record`, `show`,
`list`, and `close`. Pass the returned `taskId` to
`memorix_project_context` to add a bounded `Task continuity` section to the Workset and
receipt. Entries are project-scoped, sanitized for credentials, append-only, and
bounded to 200 events per task.
The ledger also exposes a deterministic outcome projection:
`validated` means completion has passing verification, `at-risk` means a failure,
block, or abandonment is present, `in-progress` means the task is still open, and
`unverified` means it closed without enough passing verification. The numeric score is
diagnostic-only; it is not used to silently reorder or rewrite memories.
Use a stable `verificationId` for one obligation. A new report for the same
ID and conditions supersedes its predecessor in the current view. Both events
remain in the ledger, subject to the visibility rules below. Without an ID each check stands
alone. A completed task with passing checks and unresolved risks is reported
as `validated-with-risks`.

| Verification status | Meaning |
| --- | --- |
| `pending` | The check is still needed. |
| `attempted` | Someone tried it without establishing a verdict. |
| `environment-blocked` | A prerequisite was unavailable. The attempt cannot establish a defect. |
| `failed` | The check ran and failed. An explicit retry is always allowed. |
| `passed` | The check succeeded. After a failure under the same conditions and source binding, `recoveredFrom` links to the prior failure event. |
| `skipped` | The check was intentionally omitted. |

A completed task needs at least one check and all current checks must pass
for validation. The ledger counts attempts and unavailable environments
separately. The audit view spans all reported conditions.

#### Handing a check to another assistant

Memcode's [Pi extension](MEMCODE.md#reading-a-task-handoff) reads this
same project-scoped view through its local `memorix_graph_context` tool.
MCP clients use `memorix_project_context` for task handoffs.

The writing host supplies a non-secret `conditions` label identifying the
relevant runtime, platform and source revision. Share this label and the
task ID with the receiving host. Memorix compares the trimmed, case-sensitive
label by digest. Hosts are responsible for accurately describing their
environment. A conditioned verification needs a stable verification ID.
A conditioned close uses the task ID.

```sh
memorix continuity start --task-id release --idempotency-key release-start --task "Validate manifest"
memorix continuity record --task-id release --kind verification --verification-id manifest --conditions linux-node24-revA --source ci:run-42 --verification-status failed --content "Wrong parser for package.json"
memorix context --task-id release --conditions linux-node24-revA --brief-json
memorix continuity record --task-id release --kind verification --verification-id manifest --conditions linux-node24-revA --source ci:run-43 --verification-status passed --content "JSON.parse validated the release manifest"
memorix continuity close --task-id release --conditions linux-node24-revA --status completed --content "Release manifest checked on Linux"
memorix resume "Check release" --task-id release --conditions linux-node24-revA --brief-json
```

Supply `conditions` to
`memorix_continuity` when recording a verification or closing through MCP and to
`memorix_project_context` when retrieving. A missing or different label
leaves unmatched checks pending in the handoff. Failure and environment
details without a label stay in explicit history. A matching result for
the same obligation in another environment remains independent. Once a
verification ID has any conditioned result, omitting the label cannot
revive a generic pass for that ID. Unrelated unscoped checks still work. Context
omits the raw event log even in diagnostic JSON. The ledger is project
shared. Keep personal material out of its free-text fields.

A close with conditions applies only to that label. A different or
missing label leaves the task open in automatic context, with no closing
text or fallback to a previous close. This applies to completed, blocked
and abandoned outcomes. Retrying a close under different conditions
requires a new idempotency key. Unscoped closes remain project-wide,
including older closes written before this option was honored. Record
a new conditioned close to narrow one. Explicit history keeps all outcomes.

To tie an entry to actual files, first [pin the relevant observation](#review-linked-source-files).
Use its `obs:42@acme/repo` receipt as `--source` or in `--evidence`
(`sourceRef` or `evidenceRefs` over MCP). This applies to requirements
added with `record`, decisions, risks, checks and `close` outcomes.
Each typed receipt must identify current, active, project-visible pinned
evidence. An entry accepts at most eight evidence references in addition
to its source. Plain labels such as `ci:run-42` remain caller-supplied
provenance. The ledger cannot infer sources from free text.

Check after edits using `memorix evidence check` or an
[enrolled CodeGraph refresh](#recheck-during-codegraph-refresh).
Run an explicit check in each new workspace. A correction, stale card,
withdrawal, loss of visibility or unmatched snapshot withholds the linked
entry from context. The receiving assistant sees a pending verification
or a review warning. Only the latest close can establish a current outcome.
If it is withheld, the context shows `open` and no closing text. A previous
completion cannot take its place. Rolling back and rechecking restores
entries that still match the original pin. After replacing a pin, record a
fresh result. Legacy entries with typed receipts but no recorded binding
stay out of automatic context.

Explicit history can show past project-visible results after a source
change. When a linked observation becomes private, leaves project scope
or is deleted, `show`, `list` and write responses, including retries, return
a placeholder for the linked event. A damaged evidence list also withholds
the entry. Its ID, task, kind and timestamp remain
available. Its text, actor, evidence and retry key are withheld. These
projections leave the original event in SQLite.

A stable `idempotencyKey` prevents duplicate writes, including requirements
on a retried start. Use a fresh key for a new attempt. Without an explicit
key, consecutive reports for the same verification ID, conditions, source,
status, text and evidence reuse the original event, including when a
second host reports it. Event limits are enforced inside an immediate
SQLite transaction. No new durable memory or skill is created.

### Evidence Cards and Feedback

Evidence Cards are the persisted provenance index for project memory. They do
not replace the observation, source file, commit, or test they point to. Every
observation write creates or refreshes a card with `sourceRef`, `locator`,
`capturedHash`, project ownership, files, verification state, and freshness.

CLI:

```bash
memorix evidence list --json
memorix evidence get --id 42 --json
memorix evidence stale --paths src/server.ts,tests/server.test.ts --json
memorix feedback record --id 42 --signal verification-success --source test:run-1 --json
memorix feedback audit --id 42 --json
```

MCP uses `memorix_evidence` for `list`, `get`, `sync`, `stale`, and `events`,
and `memorix_feedback` for `record`, `show`, and `audit`. Feedback events are
append-only; `revoke` points at the event being undone, so the audit history is
preserved. A memory without explicit feedback keeps the legacy relevance and
retention score. The first feedback event opts that candidate into the
feedback projection.

CLI, MCP and dashboard evidence lists use the current observation's project
visibility before limiting results. Private, team-only and deleted observations
cannot be retrieved through leftover cards or event history. Path-based stale
updates skip those cards. Explicit CLI and MCP sync processes observation
pages of 128 and skips personal and team records.

### Selecting issue history in the SDK

`selectIssueHistory(query, ranked, maxTokens = 360)` is an optional
post-filter exported by `memorix/sdk`. Supply already authorized and
redacted summaries with `text`, `files` and a positive integer `tokens`
count for the complete rendered entry. The function checks at most 32
candidates, favors title and file terms, and returns at most two whole
entries with distinct file sets. It ignores URL and HTML comment text,
checks quoted identifiers and camelCase API names in the heading, and
requires stronger matches in the body alone. It can return an empty array. It never
reads the store or validates the caller's token counts and permissions.
It does not change default SDK, MCP or Memcode searches. See the
[measured limitations](BENCHMARKS.md#file-localization-and-one-repair-pilot).

### Experience transfer

Use `memorix memory transfer --query "Fix Redis timeout in checkout.ts" --json`
or call `memorix_search` with `{"query":"Redis timeout","transfer":true}`.
This opt-in read produces candidate methods without writing observations,
running commands, invoking an LLM or preparing a vector index. The tool
accepts active project scope without timeline, source or type filters.
CLI JSON includes `suggestions`, `formatted`, `truncated`, `phase`, `reason`
and the estimated `tokens` of the formatted text. Pass `--max-tokens 300`
to the CLI (1–600) or `maxTokens` to the tool. If a procedure would lose a
warning or a step to fit, the reader skips the entire procedure. A tiny
budget may leave the formatted explanation empty. CLI JSON still reports
the reason, such as `budget`, `verification-failure` or `conflicting-evidence`.

The separate `memorix transfer import` restores a snapshot under its original
project IDs. For records from another project, read `scopeNotice` and switch
to that project before searching. A single source also yields `sourceProjectId`.

For example, billing and shipping each have a verified problem-solution
record tagged with the concepts `Redis` and `timeout`. Both contain a fact
such as “Check pool leases before restarting billing” with their own module
name. The result gives “Check pool leases before restarting <target>”,
the required concepts, two observation receipts and the check event IDs.
Verify the new target independently. Check IDs refer to reported outcomes,
not execution attestations.

- The project reader groups active, project-visible qualified decisions,
  problem-solutions, gotchas and how-it-works records by their full set of
  two to eight concepts. Each must occur in the query. It compares the first
  24 facts per source, retaining only a common step after replacing simple
  entity names and normalizing whitespace. At least two different entities
  with different latest successful check references must support it.
- For a procedure, label **every** fact. Use `Step:` (步骤) for one to six
  ordered actions. Optionally include `Cause:` (原因), `Avoid:` (避坑) and
  `Verify:` (验证). For example, use `--facts "Cause: pool leases leaked,Step: Inspect billing pool leases,Avoid: Raising the timeout alone,Verify: Run the saturation test"`.
  Use the second module's name in its record. Both examples must agree
  on the entire procedure after normalization. A reported cause is a
  hypothesis for the new module. A caution alone can never become an action.
- A small alias list recognizes terms such as `timeout`, `timed out` and
  `超时`. Structured actions beginning with Inspect, Examine or Check
  normalize to Check. Diagnostic and review queries prioritize records with
  causes and cautions respectively. Verification queries lead with a check
  when available. Full steps and cautions stay together.
- A held source, conflicting example or missing shared step blocks its
  group. Source checks, expiration, visibility and feedback still apply.
  Changing concepts invalidates a previous verification. Environment and
  negation checks are conservative lexical heuristics. They cannot infer
  unstated conditions or establish equivalence across paraphrases.
- A first-concept prefilter bounds detailed review to 128 project examples.
  Overflow returns no method and sets `truncated`. Up to three methods fit
  in a 600-token response. Smaller tool budgets can omit entire methods.
- Only the local CLI accepts `--includePortable`. It checks the local owner's
  128 most recently updated durable memories for approved, manually authored
  user procedures explicitly marked portable. All evidence must be
  user-confirmed by that owner. Supply at least two tags and a short
  applicability phrase that also occurs in the query. An existing project
  group with those same conditions takes precedence, even when blocked.
  Review portable text for project-specific information before approval.
  Project examples are never automatically converted into portable records.

To share an independently reviewed method between projects on the same
machine, first create a personal procedure. Replace `<id>` with the ID
returned by the first command. Qualify the record first if still a candidate.

```sh
memorix memory long-term add --kind procedural --scope user --portability portable --tags "SQLite,locking" --applicability "SQLite locking" --title "Lock diagnosis" --text "Inspect open transactions before changing timeouts"
memorix memory long-term approve --id <id> --reason "Reviewed for use across projects"
# In the destination project
memorix memory transfer --query "SQLite locking" --includePortable
```

### Experience review

`memorix feedback show` and `memorix_feedback` return `experience`.
Stage is `unverified`, `verified` after one distinct successful check,
`reinforced` after at least two, or `held` after a contradiction. The
`checks` count starts over after a correction, failure, code change or
conflict. `automaticRecallHold` also accounts for archive and source policy.
An otherwise verified record may still be ineligible for delivery.

Use a distinct source reference per check. Repeated reports of the same
verification signal and trimmed reference within a candidate remain in
the audit and increase `ignoredReports`. They cannot increase trust or
clear a later hold, even after undo. A failure takes precedence over a pass
from the same run. References are caller assertions.
Distinct strings alone cannot establish that tests actually ran.

A contradiction removes excess positive weight. Use and positive votes
cannot lift a hold. A fresh success restarts automatic feedback at 1.25.
Manual archival, observation lifecycle, visibility and stale sources still
apply. The audit retains the original nominal signal deltas. Replaying it
with duplicate suppression, revocations and weight limits determines rank.

A change to verified advice in SQLite (including title, text, facts, entity,
type, linked files or execution outcome) records a `code-change` with a
`revision:` digest. This automatic hold requires a fresh check. It cannot be
undone as a mistaken vote. Legacy feedback is replayed at migration against
the then-current content. Earlier versions did not store historical digests.
Workflow selections alone never verify individual records.

### Review linked source files

The CLI supports opt-in source checks.
Start with a project-visible observation that has an up-to-date evidence card
and explicit project-relative `filesModified` paths. Use a local numeric ID
or a delivery receipt for this project.

```bash
memorix evidence check --id 42 --json
# Review the files and the observation. Copy result.snapshot from the check.
memorix evidence pin --id 42 --snapshot <reviewed-digest> --json
# Check again after editing files, switching branches or restoring a checkout.
memorix evidence check --id 42 --json
memorix feedback show --id 42 --json
memorix evidence events --id 42 --json
memorix evidence unpin --id 42 --json
```

The first check previews the snapshot. A pin reads the files again and requires
the same digest. This records a reviewed baseline for that observation across
the local project. It does not run tests or mark the observation verified.
A new pin replaces the baseline and invalidates earlier worktree checks.
`unpin` removes only this requirement and retains the event history.

Each check on a pinned observation records a result for the current workspace
root. Only an exact match to the baseline can clear that workspace's source
hold. A fresh pin counts as a match in the workspace where it was made.
Other workspaces must check their own files. Memcode consults
the last saved result during automatic recall. It does not watch the filesystem
or invoke Git. **Changes since the last check are invisible until you check
again.** Manual search remains available.

| Hold from `feedback show` | Recovery |
| --- | --- |
| `source-unchecked` | Check the workspace. If the observation changed, review the new content and pin again. |
| `source-changed` | Restore the original bytes and check, or review the new snapshot and pin it. |
| `source-missing` | Restore the exact relative path and check. A namesake elsewhere cannot substitute. |
| `source-unavailable` | Resolve access or file eligibility problems, then repeat the check. |

The check covers 1–8 linked regular files of at most 1 MiB each, including
untracked files. It accepts common source, Markdown and dependency files
and skips hidden paths, excluded build directories, links and paths outside
the project. Incomplete inputs cannot produce a pinnable snapshot. The event
stores digests, a hashed workspace key and review metadata. It adds no source
text. File reads are sequential, so review a stable checkout.

For JavaScript and TypeScript, equivalent printer output without comments is
labelled `comments-or-format`. A single named top-level function declaration
can also yield `signature` or `possible-move` across linked files. These are
diagnostic hints. Any byte change still requires review. Dependency manifests
and lockfiles have a separate `dependency` reason. Neither a matching source
check nor `unpin` clears an independent correction, archive or stale card.
The MCP evidence tool has no file-reading or pinning actions.

### Recheck during CodeGraph refresh

To enroll a pin, use the digest from the preview and add `--on-refresh`
to **the pin command**. Existing pins stay manual. Replacing a pin retires
its old verification even if the files have not changed.

```bash
memorix evidence check --id 42 --json
memorix evidence pin --id 42 --snapshot <reviewed-digest> --on-refresh --json
memorix codegraph refresh --json
memorix feedback show --id 42 --json
```

The built-in CodeGraph refresh, including existing maintenance jobs, checks
enrolled, active project observations in the original worktree. No watcher
is installed. Disabling scheduled graph refresh leaves manual refresh and
`evidence check` available. A different worktree still needs its own explicit
check. To return to manual checks, review and pin again without the flag.
Use `unpin` to remove the source requirement entirely.

The checker pages through project policy events. It reads linked files
directly, including untracked files, even if the graph reports unchanged
timestamps or has no entry for that path. Within one check pass each distinct
link is inspected once. CodeGraph exclusions and the smaller of its byte
limit and 1 MiB apply. The check pass has a separate path budget equal to
the graph's file limit. Excluded, over-budget and unreadable inputs hold
the observation until a successful review. A manual check uses the explicit
file rules above. Identical consecutive refresh results produce no new event.

In CLI JSON, `refresh.sourceReview` counts observations inspected (`checked`),
source mismatches or unavailable inputs (`held`) and distinct paths considered
within budget (`paths`). Independent feedback holds are tracked separately.
A changed observation must be synchronized and pinned again. A failed or
unfinished refresh cannot attest to the current checkout. Use an explicit
check before relying on the last result.

### Retire project memory

`memorix purge` archives observations and long-term records from the active
project. `--all` extends the scope to every project in the local store.
Interactive use asks for confirmation. Non-interactive use requires `--yes`.
This operation retains the archive and audit trail. Use the appropriate
uninstall or data management procedure for permanent deletion.

The command snapshots eligible IDs in a
connection-local SQLite table after confirmation. It checks the original
project and creation time at the point of each write. Records created after
the snapshot are outside this run. Updates to the same record with the same
identity remain in scope. Superseded long-term records remain superseded.
Long-term retirement covers all matching records, including those older than
the first page returned by the browse command.

The command reads at most 128 identities per page and commits observation
and long-term changes in separate batches. A storage error fails the command.
Earlier batches can already be committed. Check the current scope before
retrying because a retry takes a new snapshot and can include newer records.
Already archived records are skipped. On success, JSON reports `scope`,
`observationsArchived` and `longTermArchived` for this invocation.

### Observation receipts

After v2.2.0, `memorix feedback` and `memorix_feedback` accept a numeric
observation ID or `obs:<positive-integer>@<project>` copied from MemCode.
The project suffix must match the active project exactly. A receipt identifies
a candidate. It grants no additional access and does not prove a tool used it.

```sh
memorix feedback audit --id "obs:7@acme/editor" --json
memorix feedback record --id "obs:7@acme/editor" --signal revoke --source user:undo --targetEventId "<event-id>" --json
memorix feedback show --id "obs:7@acme/editor" --json
```

The audit retains revoked events. `show` can include `automaticRecallHold`
and `lastWorkflowSelection`. A missing hold only means that the feedback and
source checks found no block. Normal visibility, lifecycle and budget rules
still apply. A [fresh verification](#experience-review) can lift an automatic feedback
hold. Undoing the last fresh check restores the earlier hold. A manual
archive still needs review or revocation of its cause.
A source marked stale stays stale across a sync of identical content.
Review the affected record and update its content or supersede it with a
current observation. The source check relies on recorded evidence changes,
without scanning the working tree on each prompt.

For an existing workflow, pass only evidence actually selected for the run.

```sh
memorix knowledge workflow run --id "<workflow-id>" --task "Check packaging" --outcome passed --verdict passed --evidence "obs:7@acme/editor"
```

For MCP, use the `evidenceIds` field on the workflow run. The run must match
the workspace project. A failed run or failed verdict records
`selected-in-failed-run`. Both outcome and verdict must pass to record
`selected-in-passed-run`. These signals preserve the workflow run reference
and leave the observation's verification and weight alone. Use a separate
feedback event for a check of the observation itself.

### MCP Compatibility

Legacy clients use stateful Streamable HTTP with `Mcp-Session-Id` and the
2025-era `initialize` handshake. The 1.8.6 stdio server starts a bounded
newline-delimited JSON-RPC gate before project initialization: it answers the
2026-07-28 `server/discover` request before `initialize`, then replays other
requests, notifications, and responses in order into the pinned SDK transport.
Versionless `tools/list` and `tools/call` use the SDK's legacy result envelopes.
HTTP modern clients use the stateless `2026-07-28` path and do not send
`initialize`. A first `server/discover` request with a verified
`Mcp-Project-Root` may receive Memorix's optional durable
`Mcp-Project-Handle` extension; later requests can use that handle instead of
repeating the root. The handle is not an MCP protocol session and is not
required by clients; `/protocol-diagnostics` reports this extension as
supported.
Modern result metadata is returned for discovery, list, and call responses.
The official subscriptions listen surface is available, but Memorix has no
durable Tasks implementation, so task requests remain explicitly unsupported.
List responses carry a private zero-TTL hint, not a reusable server-side cache.
When MCP discovery is unavailable, use one bounded `memorix context --fallback`
request for a task; repeated fallback probing is rejected by the local budget.

The built-in Lite provider indexes common code files with lightweight file, symbol, and import facts. It is a structural fallback, not a language-server-quality graph. When a project already has a healthy local CodeGraph index, `[codegraph].external_context = "auto"` may add a validated, bounded semantic outline to the Workset. Memorix never initializes, syncs, or exports that external index, and never stores its raw source output. `memorix codegraph status --json`, `memorix doctor --json`, and Project Context JSON identify the actual provider quality.

### Knowledge Workspace and Workflows

`memorix knowledge` is the deliberate, reviewable knowledge-management path. It uses source-backed claims to compile Markdown proposals, protects manually edited pages, and can keep canonical project workflows separate from agent-specific adapters.

When an observation is corrected, withdrawn, expired or made private, its
automatically derived claims drop out of task selection and the CLI and MCP
review lists. Project context and CodeGraph context packs also omit the
original observation while feedback or a source check blocks recall.
Pinned sources use the current worktree's most recent check.

Run `memorix knowledge lint` to locate published pages with unavailable
sources. Review existing files before distributing them. Applying a proposal
rechecks its source claims even with `--force`. If the topic changed, run
`memorix knowledge compile` again and review the new proposal. See the
[claim ledger](1.2.0-CLAIM-LEDGER.md#source-withdrawal-and-review) for the
scope of these checks.

```bash
memorix knowledge init --mode local
memorix knowledge status
memorix knowledge claims
memorix knowledge review --id <claim-id> --review approved --detail "checked current source evidence"
memorix knowledge compile
memorix knowledge lint
memorix knowledge apply --proposal <id>
memorix knowledge workflow import
memorix knowledge workflow select --task "prepare a release"
memorix knowledge workflow preview --id <workflow-id> --agent codex
```

The advanced MCP action tool is `memorix_knowledge`. It is registered only in the `team` and `full` tool profiles so normal agents keep the compact micro/lite tool surface. Its actions are `workspace_init`, `status`, `claim_list`, `claim_review`, `compile`, `lint`, `proposal_apply`, `workflow_import`, `workflow_list`, `workflow_select`, `workflow_preview`, `workflow_apply`, and `workflow_run`. Explicit agent observations become `needs-review` claim candidates: check their source evidence, then use `claim_review` with a reason to approve or reject them. Only approved claims can be compiled into publishable Knowledge Workspace pages. Ordinary coding work should stay on `memorix_project_context`.

`memorix_compaction_checkpoint` is a separate advanced MCP action tool registered only in the `full` profile. Its `list`, `show`, `context`, and `archive` actions match `memorix checkpoint` for explicit continuity inspection. Normal agents should not call it during ordinary work; automatic recovery and `memorix_project_context` already handle the bounded path.

#### Reviewing past workflow failures

Use the same task wording, environment label and starting snapshot to check
a previous result. For example, after replacing `<snapshot-id>` with the
recorded code snapshot, run these commands in an initialized workspace.

```sh
memorix knowledge workflow run --id release-checklist --task "Validate package" --conditions linux-node24 --snapshot "<snapshot-id>" --outcome failed --verdict failed --failure "Package check failed"
memorix knowledge workflow select --task "Validate package" --conditions linux-node24 --snapshot "<snapshot-id>" --json
memorix knowledge workflow preview --id release-checklist --agent codex --json
```

Use `conditions` and `startingSnapshotId` on the MCP actions `workflow_run`
and `workflow_select`. Workflow selection still uses triggers and task
lenses. Past failure cautions require the same project, workflow ID,
workflow definition, trimmed task text, conditions and snapshot ID.
Project context uses its saved code snapshot only when the scan is complete
and the worktree is clean. A later run must both pass and report a passed
verification to clear a matching caution. A different environment, an
unchecked run or a cancellation without a verdict leaves it unchanged.

Preview includes a separate `review` with up to five recent runs and three
historical exceptions across conditions. An exception can have a subsequent
recovery. Use the run IDs to inspect the history before deciding whether
to apply the adapter. Run history stays out of generated files. Applying
an adapter remains an explicit operation.

### Cross-Agent Handoff Receipt

`memorix receipt` creates a privacy-safe diagnostic artifact for cross-agent memory handoff debugging.

```bash
memorix receipt --json
memorix receipt --json --probe "query to verify"
memorix doctor --receipt
```

The receipt helps answer whether two clients are bound to the same Git/project identity, whether any memory writes exist, and whether an optional search probe returns matching memories. It emits hashes and counts only: project identity hash, root/cwd hashes, write count, recent observation ID hashes, optional query hash, result count, and result ID hashes.

It intentionally does not emit raw chat transcripts, raw memory text, raw search queries, tool arguments/results, or local file paths. Shared memory means stored memories are searchable across clients in the same project; it does not mean every chat message is mirrored across clients.

---

## 2. Retrieval Model Basics

Before looking at individual tools, there are three important defaults:

### Project scope comes first

- `memorix_search` defaults to the current project
- use `scope="global"` when you intentionally want cross-project recall

### Global hits can be opened explicitly

If you search globally, open results with project-aware refs:

```json
{
  "refs": [
    { "id": 84, "projectId": "AVIDS2/test-memorix-demo" }
  ]
}
```

This is supported by `memorix_detail`.

### Retrieval is source-aware

Memorix ranks memory differently depending on intent:

- "what changed" style queries tend to favor Git Memory
- "why" style queries tend to favor reasoning and decision memory
- "problem" style queries can favor both fixes and Git Memory

---

## 3. Core Memory Tools

### `memorix_store`

Store a new observation.

Typical uses:

- store a decision
- store a gotcha
- store a problem-solution note
- record a milestone or a shipped change

Important inputs:

- `entityName`
- `type`
- `title`
- `narrative`
- optional `facts`
- optional `filesModified`
- optional `concepts`
- optional `topicKey`
- optional `progress`
- optional `source`
- optional `relatedCommits`
- optional `relatedEntities`
- optional `visibility`: `project` (default), `personal`, or `team`
- optional `longTerm`: an explicit source-backed long-term record with `kind` (`episodic`, `semantic`, or `procedural`), an optional `scope` (`project`, `user`, or `team`), tags, and applicability

For a [tentative proposal](MEMORY_FORMATION_PIPELINE.md#current-behavior)
without progress metadata, the tool stores an unconfirmed candidate in the
requested scope. It leaves the active `topicKey` unchanged and defers any
`longTerm` request. The response reports this explicitly. Save the confirmed
decision with its topic key and requested long-term scope when ready.

Visibility controls who can retrieve a record through agent-facing memory
tools. Normal memories default to `project`. `personal` and `team` writes
require a joined coordination identity; a personal record is readable only by
its creator and explicitly named recipients. Supplying a `topicKey` never
lets an agent overwrite a record outside its write scope.

When the current Autopilot task is read-only or explicitly says not to modify
files, `memorix_store` returns without writing. Use `overrideReadOnly: true`
only when the user explicitly asks to preserve a record during that task.

`longTerm` is opt-in. Memorix stores the observation first. A successful
explicit promotion creates a project-bound record and qualifies it for
task selection. Approval remains a separate review. An incompatible scope
or unavailable source prevents promotion and the store response includes
a warning. Personal and team records cannot be promoted into project
memory. A portable user memory requires manual or user-confirmed evidence.
An identical promotion reuses the existing durable ID and preserves any
prior archive or supersession. Automatic reflection produces candidates
that require qualification.

Use `memorix memory long-term list|show|approve|archive|supersede` to manage
visible records. A correction, a missing source or a failed source check
withholds the derived record from these views, `memorix_detail`, automatic
briefs and semantic retrieval. `list --all` includes inactive states while
still enforcing evidence checks. Stored history and previously exported
files remain intact. See [source validation and legacy limits](1.3-MEMORY-ARCHITECTURE.md#when-an-observation-changes).

Example:

```json
{
  "entityName": "auth-module",
  "type": "decision",
  "title": "JWT over cookie sessions",
  "narrative": "Chose JWT because multiple agents and tools need stateless auth.",
  "facts": [
    "Goal: support cross-agent local integrations",
    "Constraint: avoid server-side session state"
  ],
  "filesModified": ["src/auth/index.ts"],
  "concepts": ["jwt", "auth", "stateless"]
}
```

### `memorix_search`

Search project memory or global memory.

Important inputs:

- `query`
- `limit`
- `scope`
- `status`
- `type`
- `source`
- `since`
- `until`
- `maxTokens`
- `purpose` when deliberately expanding beyond the current Autopilot brief
- `force: true` only when the user explicitly asks to re-read a record already represented in that brief

Typical uses:

- search the current project
- search only Git memories with `source="git"`
- search resolved or archived memories with `status="all"`

Example:

```json
{
  "query": "why did we switch to HTTP transport",
  "limit": 10
}
```

Global example:

```json
{
  "query": "release status",
  "scope": "global"
}
```

To read the returned observations without starting a second CLI process, use `memorix memory search --query "release blocker" --json --include-details`. The `memorix search` shortcut accepts the same option. Without `--include-details`, search keeps its compact output.

With the option, the JSON object also includes `documents` in search order, using the same reader as `memory detail`. Match each document's `projectId` and `observationId` to the entry's `projectId` and `id`. Mini-skills and unavailable observations are omitted, so do not join the arrays by position. An empty search returns `documents: []`. Use `--limit` to bound the hit count. The search receipt does not include the extra time or tokens for details.

Successful MCP searches include a machine-readable `structuredContent.retrieval`
receipt with schema version `1`, the selected search mode, result count, output
token count, and measured search/format elapsed time. `memorix memory search
--json` exposes the same receipt under `retrieval`; the human-readable table
remains unchanged. The receipt contains no query text or raw memory content.

Set `includeCaptures: true` to also search the records that agent hooks saved
automatically in the current project. They are listed in a separate section and
under `structuredContent.captures`, and never change the normal results. With
`maxTokens`, captures only use what the normal results leave over. Captures stay
unreviewed: reading them does not promote them, and they remain out of automatic
context, the timeline and the dashboard. The option needs project scope and works
only over a local stdio connection or the CLI (`--include-captures`). HTTP
connections refuse it because a server can be shared by several people.

### `memorix_detail`

Fetch full observation, mini-skill, or curated long-term memory detail.

After `memorix_project_context`, use `purpose` only for a named missing fact. Set `force: true` only when the user explicitly asks for the full underlying record already represented in the brief.

Choose one lookup form:

- `topicKey` for an exact [saved project topic](#saved-project-topics)
- `ids` for current-project observations
- `refs` for project-aware cross-project lookup
- `typedRefs` for typed observation/skill refs and a `durable:<uuid>` reference
  emitted by a Task Workset. A matching `user + portable` durable item is
  intentionally reusable across local projects, but remains background guidance
  rather than a current-project fact.

Set `includeCaptures: true` to open an automatic capture that `memorix_search`
listed with the same option. The text is marked `[UNREVIEWED]` and credentials are
masked. Captures of other projects are not returned, and HTTP connections refuse
the option.

Examples:

```json
{
  "ids": [42, 43]
}
```

```json
{
  "refs": [
    { "id": 84, "projectId": "AVIDS2/test-memorix-demo" }
  ]
}
```

```json
{
  "typedRefs": ["durable:9f3d9a6d-1111-4222-8333-abcdefabcdef"],
  "purpose": "Need the full verified release procedure before publishing."
}
```

### `memorix_timeline`

Get the chronological context around one observation.

Important inputs:

- `anchorId`
- `depthBefore`
- `depthAfter`

Use it when you want:

- what happened before this memory
- what happened after this memory

### `memorix_resolve`

Mark observations as resolved or archived.

Important inputs:

- `ids`
- optional `status`

Typical use:

- hide completed or outdated memories from default search without deleting them

---

## 4. Reasoning Tools

### `memorix_store_reasoning`

Store a reasoning trace for a non-trivial decision.

Important inputs:

- `entityName`
- `decision`
- `rationale`
- optional `alternatives`
- optional `constraints`
- optional `expectedOutcome`
- optional `risks`
- optional `concepts`
- optional `filesModified`
- optional `relatedCommits`
- optional `relatedEntities`

Use it when the key value is:

- why a choice was made
- what alternatives were rejected
- what risks are accepted

### `memorix_search_reasoning`

Search only reasoning traces.

Important inputs:

- `query`
- `limit`
- `scope`

Use it when you want:

- decision rationale
- design trade-offs
- previous thinking on a similar problem

---

## 5. Session Tools

### `memorix_session_start`

Start a new coding session and load recent context.

Important inputs:

- optional `agent` — display name (e.g. `"cursor-frontend"`)
- optional `agentType` — agent/client type for optional orchestration coordination identity mapping (e.g. `"windsurf"`, `"cursor"`, `"claude-code"`, `"codex"`, `"gemini-cli"`, `"openclaw"`, `"hermes"`, `"omp"`)
- optional `projectRoot`
- optional `sessionId`
- optional `instanceId`
- optional `joinTeam`
- optional `role`

Behavior:

- opens a session for the current project
- can auto-close any previous active session for that project
- returns recent session context and project binding state
- **does not join orchestration coordination state by default**
- if you only need memory/search/reasoning/session recovery, stop here; no coordination identity is required
- when `joinTeam=true`, it also registers a coordination identity using the default role derived from `agentType` via `AGENT_TYPE_ROLE_MAP`
- `team_manage(join)` is the explicit join entrypoint if you want to separate session start from coordination identity
- coordination-specific outputs such as agent ID, watermark, and available tasks appear only when the session explicitly joins that coordination state

In HTTP service mode, pass `projectRoot` as the absolute workspace or repo root whenever the client knows it. `projectRoot` is the detection anchor; project identity still comes from Git.

If the supplied parent directory is outside a repository, Memorix checks its immediate Git subdirectories. With one match the response names the selected repository. With multiple matches it returns an error listing up to ten candidates. Retry with one exact `projectRoot`. No session is bound to an arbitrary child.

Every successful `memorix_session_start` response also includes a machine-readable
`structuredContent.binding` receipt. It contains `version`, `state`, `source`,
`explicit`, the resolved `projectId`, a hash of the verified project root, a hash
of the active data directory, verified Git remote state (`gitRemote.state`, with
remote hash and host when present), a project handle lease (`handle.state`, with
creation, last-use, expiry, and handle hash when present), and the transport label
(`legacy-http`, `stateless-http`, `stdio`, or `unknown`). The receipt is safe for
diagnostics and handoffs: it does not include local paths, remote URLs, MCP
session IDs, or project handles. An expired handle is reported as `expired` when
the adapter can still inspect its metadata; requests carrying an invalid or
expired handle fail closed before business tools run. The text response still
includes the human-readable binding state.

### `memorix_session_end`

End the active session with a summary.

Important inputs:

- `sessionId`
- optional `summary`

Use it to write a handoff note for the next session or next agent.

### `memorix_session_context`

Fetch recent session summaries and context.

Important inputs:

- optional `limit`

---

## 6. Quality and Maintenance Tools

### `memorix_retention`

Inspect retention state or archive expired memories.

Important inputs:

- `action`

Typical actions:

- `report`
- `archive`

### `memorix_consolidate`

Use `preview` to inspect groups of similar project memories. Explicit
`execute` recomputes the current groups, merges each into its newest
member and **deletes the other rows**. Check differences such as numbers
and operators before executing. The similarity score can miss those differences.
The Dashboard also checks that the previewed content and group membership
are unchanged and requests a new preview on conflict.

Background consolidation uses a separate local comparison. Within each
page it keeps the newest eligible exact copy active and marks older copies
`resolved`. It keeps every source ID and never sends the page to a model.
IDs, bookkeeping timestamps, default start times and write generations
do not distinguish copies. Text, facts, source and session do. Copies on
different pages may remain active. Personal, targeted, pending, explicitly
time-scoped and reviewed records are excluded from both paths.

Important inputs:

- `action`
- optional `threshold`

Typical actions:

- `preview`
- `execute`

### `memorix_deduplicate`

Scan for duplicates and contradictions.

Important inputs:

- optional `dryRun`
- optional `query`

### `memorix_transfer`

Export or import project memory.

Exports contain only observations visible to the calling agent. An unbound
agent receives project-visible observations only; personal and team records
require its explicit active identity.

Important inputs:

- `action`
- optional `format`
- optional `data`

Typical actions:

- `export`
- `import`

### `memorix_suggest_topic_key`

Generate a stable `topicKey` for upsert-style memory writes.

Important inputs:

- `title`
- `type`

### `memorix_formation_metrics`

Show aggregated metrics for the formation pipeline.

Use it to inspect:

- processed observation counts
- value score averages
- stage timing
- recent pipeline behavior

### `memorix_audit_project`

Scan the current project for observations that may have been written to the
wrong project bucket — entities that appear exclusively in a different
project. Read-only; nothing is changed.

Available in the `full` tool profile (`MEMORIX_MODE=full` or `--mode full`).

Important inputs:

- optional `threshold` — minimum occurrences in another project to flag
  (default: 2)

Archive confirmed mis-attributed observations with `memorix_resolve`.

---

## 7. Skills and Promotion Tools

### `memorix_skills`

Work with memory-driven project skills.

Important inputs:

- `action`
- optional `name`
- optional `target`
- optional `write`

Typical actions:

- `list`
- `generate`
- `inject`

### `memorix_promote`

Promote observations into durable mini-skills.

Important inputs:

- `action`
- optional `observationIds`
- optional `skillId`
- optional `instruction`
- optional `trigger`
- optional `tags`

Typical actions:

- `list`
- `promote`
- `delete`

---

## 8. Workspace and Rules Tools

### `memorix_workspace_sync`

Scan, preview, or apply cross-agent workspace migration.

Important inputs:

- `action`
- optional `target`
- optional `items`

Typical actions:

- `scan`
- `migrate`
- `apply`

### `memorix_rules_sync`

Scan or generate cross-agent rule files.

Important inputs:

- `action`
- optional `target`

Typical actions:

- `status`
- `generate`

---

## 9. Orchestration Coordination Tools

These tools support task, handoff, message, lock, and subagent-style orchestration workflows. They are available through MCP profiles that include coordination tools and through the CLI. HTTP is optional: use it when you want a shared MCP service or live dashboard endpoint, not because coordination state requires HTTP.

```bash
memorix team status
memorix orchestrate --goal "..."
```

Use `memorix background start` or `memorix serve-http --port 3211` only when you want the HTTP service in the background or foreground.

Coordination state is opt-in project state for tasks, handoff messages, locks, and subagent workflows. You don't need it for normal memory use, and it is not an automatic chat room between separate IDE conversations. For production multi-agent execution, use `memorix orchestrate`; these tools provide the coordination layer.

`memorix orchestrate` uses Git worktrees for parallel worker isolation. Single-worker runs use the current checkout unless `--isolated` is set. Parallel runs fail closed if a task worktree cannot be created. Dirty Git worktrees are rejected unless `--allow-dirty` is set. Successful task worktrees merge back automatically unless `--no-auto-merge` is set.

Runtime environment:

- `MEMORIX_SESSION_TIMEOUT_MS` — HTTP MCP session idle timeout in milliseconds. Default: `43200000` (12 hours). Expired session IDs receive a fast `404` with a reinitialize hint. Increase this for long-lived clients, for example `86400000` for 24 hours; set `0` only when the host provides reliable lifecycle cleanup.

### External task handoff

A scheduler can hand off a review through an operator-managed adapter. Keep
the external inbox credentials with that adapter. Verify the sender and map
a known repository to a specific project and team member. Deduplicate by
delivery ID, reject unknown projects, and pass the review request as data.
The receiving member can use `team_task` for assignment and `team_message`
for coordination. Send only the approved outcome back to the scheduler.

An external address grants no project membership or permission to run
commands. The scheduler needs no direct access to the memory store. This
example describes an integration pattern. Memorix does not provide an email
service or a built-in bridge to a specific inbox vendor.

### `team_manage`

Register, unregister, or inspect agents.

Important inputs:

- `action`
- optional `name`
- optional `role`
- optional `capabilities`
- optional `agentId`

### `team_message`

Send, broadcast, or read messages between agents.

Important inputs:

- `action`
- optional `agentId`
- optional `from`
- optional `to`
- optional `content`
- optional `type`
- optional `markRead`

### `team_task`

Create, claim, complete, or list tasks.

Important inputs:

- `action`
- optional `taskId`
- optional `agentId`
- optional `description`
- optional `deps`
- optional `status`
- optional `available`

### `team_file_lock`

Acquire, release, or inspect advisory file locks.

Important inputs:

- `action`
- optional `agentId`
- optional `file`

### `memorix_poll`

Return a compact situational-awareness snapshot for an explicitly joined coordination participant.

Important inputs:

- optional `agentId`

Use it for:

- active coordination participant overview
- available tasks
- unread messages
- active file locks
- project-level team activity

If `agentId` is omitted, it returns a project-level overview only.

### `memorix_handoff`

Create, claim, complete, or inspect handoff artifacts between coordination participants.

Important inputs:

- `action`
- optional `handoffId`
- optional `fromAgentId`
- optional `toAgentId`
- optional `summary`
- optional `context`

Use it when work should survive agent/session boundaries without relying on an IDE chat window staying alive.

A targeted handoff is private to its sender and recipient. A handoff without
`toAgentId` is visible only to active members of that project's team. Reading a
targeted handoff does not give its recipient permission to rewrite or resolve
it on behalf of the sender.

---

## 10. Controlled Media and Legacy Ingestion

### `memorix media`

`memorix media` is the complete operator surface for local media assets. It
accepts an explicit local regular file, validates its type and size, stores a
content-addressed copy outside the Git worktree, and only enters normal memory
when attached. It does not ingest arbitrary URLs or capture screenshots
automatically.

The default controlled-asset limit is 100 MiB. `memorix ingest image` and the
legacy MCP image path limit automatic vision analysis to 20 MiB. Larger images
can still be imported and attached; they receive a text fallback instead of an
oversized provider request.

```bash
memorix media import --path ./architecture.png --json
memorix media list --kind image --json
memorix media show --asset <asset-id> --json
memorix media attach --asset <asset-id> --title "Architecture diagram" --json
memorix media remove --asset <asset-id> --force --json
memorix media cleanup --max-bytes 1073741824 --json
```

MiniMax image creation is an explicit CLI action. Video creation is queued as a
durable job, so it survives process restarts and can be inspected or cancelled.

```bash
memorix media generate image --prompt "..." --json
memorix media generate image --model MiniMax-H3-Image --prompt "A small blue sailboat" --json
memorix media generate image --prompt "..." --image ./reference.png --json
memorix media generate video --prompt "..." --json
memorix media derive-pdf --asset <asset-id> --attach --json
memorix media derive-audio --asset <asset-id> --provider groq --attach --json
memorix media status --job <media-job-id> --json
memorix media cancel --job <media-job-id> --json
```

Set `MINIMAX_API_KEY` (or `MINIMAX_CN_API_KEY`) outside Git before using
generation. Select `MiniMax-H3-Image` or `MiniMax-H3-Image-Highspeed` for text-only
generation in either region. H3 requests allow at least ten minutes and are sent
once because another request can incur a second charge. Partial batches retain
the successful assets and report warnings for the failed images.
Image-to-image passes the reference image through MiniMax
`subject_reference` for the image-01/image-01-live models. `memorix_media` is
the matching single MCP tool in every profile, including `micro`. Its
import/attach/list/show/derive-pdf/derive-audio/status/cancel actions are
available normally; generation requires `MEMORIX_MCP_MEDIA_GENERATION=1`
because it can incur provider charges. Text-only embedding providers never
produce a pretend image, audio, video, or document vector.

Audio transcription is also explicit. `derive-audio` consumes an existing
controlled audio asset and queues a durable transcript derivative. It supports
`openai` (`OPENAI_API_KEY`) and `groq` (`GROQ_API_KEY`) with no credential
fallback between them. MCP transcription is disabled until
`MEMORIX_MCP_MEDIA_TRANSCRIPTION=1` is deliberately set.

### `memorix_ingest_image`

This is the legacy full-profile MCP compatibility tool. It accepts image bytes,
imports the verified image into the same controlled media library, then creates
a text retrieval projection. Prefer `memorix_media` for new agent integrations.

Important inputs:

- `base64`
- optional `filename`
- optional `prompt`

CLI equivalent:

```bash
memorix ingest image --path ./diagram.png
```

---

## 11. Dashboard Tool

### `memorix_dashboard`

Launch the local dashboard in the browser.

Important inputs:

- optional `port`

When using HTTP mode, the main dashboard is usually served from the same port as `serve-http`.

The Dashboard's Coordination Status page is read-only. It reads the selected project's agents, tasks, locks, handoffs, messages, and poll state from the persistent SQLite `TeamStore`; it does not expose team/task write endpoints or replace task execution and orchestration tools. A coordination read failure is returned as an explicit degraded/error response rather than an empty healthy snapshot.

---

## 12. Optional Graph Compatibility Tools

Memorix can expose MCP-compatible graph tools for workflows that expect the official memory-server style graph API.

Typical graph tool families include:

- create entities
- create relations
- add observations
- delete entities
- delete observations
- delete relations
- search nodes
- open nodes
- read graph

These are optional compatibility tools rather than the main recommended Memorix workflow.

---

## 13. Observation Types

Common observation types include:

- `session-request`
- `gotcha`
- `problem-solution`
- `how-it-works`
- `what-changed`
- `discovery`
- `why-it-exists`
- `decision`
- `trade-off`
- `reasoning`

Each type helps retrieval and formatting behave differently, especially when combined with source-aware ranking.

---

## 14. Recommended Usage Pattern

For most agents, the best working pattern is:

1. `memorix_search` to find relevant memories
2. `memorix_detail` for full records
3. `memorix_timeline` for chronological context
4. `memorix_store` or `memorix_store_reasoning` to write back important new context

Git Memory, retention, skills, and orchestration coordination tools sit on top of that core loop.

---

## 15. Related Docs

- [Setup Guide](SETUP.md)
- [Configuration Guide](CONFIGURATION.md)
- [Performance and Resource Notes](PERFORMANCE.md)
- [Git Memory Guide](GIT_MEMORY.md)
- [Architecture](ARCHITECTURE.md)
- [Development Guide](DEVELOPMENT.md)

## Local memory IPC

The local memory endpoint accepts newline-delimited UTF-8 JSON on a named pipe
or Unix socket. Each request has a 2 MiB limit. A packet can carry several
requests and a code point can span packets. Supply an object for `params`.

All operations except `ping` require a non-empty `projectId` or `deviceId`
(with optional `environmentId`). Raw clients that previously submitted
`invalidate` with only IDs must now include the same scope as the original
write. The Python client sends its configured scope. Inaccessible observations
are omitted from results and reported as missing on invalidation. The optional
replacement must belong to that scope too.

```json
{"v":1,"id":"check","op":"get","projectId":"example/demo","params":{"id":42}}
```

Project timelines use SQLite pages ordered by creation time and ID. Access
checks apply before a neighbor counts towards the requested depth. Detail,
resolve, reasoning search and timeline requests preserve large-store lazy
mode. Retention reports still examine the selected project's records.

### Device state at an event time

Use the SDK's `deviceState`, IPC v1 operation `deviceState` or Python client's
`device_state` to replay a single entity. Bind both device and environment.
Use distinct, stable lowercase ASCII IDs of at most 64 characters per segment.
Existing anchor normalization can map different labels to the same slug.
Check the normalized anchor before assigning a station. Local scope selects
records and does not authenticate the sender.

```ts
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryClient } from 'memorix/sdk';

const dataDir = await mkdtemp(join(tmpdir(), 'tray-replay-'));
const client = await createMemoryClient({ deviceId: 'cam-1', environmentId: 'bench-a', dataDir });
try {
  const query = { entityName: 'tray-7', frameId: 'map', calibrationId: 'cal-a' };
  await client.store({
    entityName: query.entityName, type: 'discovery', title: 'Tray moved',
    narrative: 'Camera observed the tray at the center of the bench.',
    validFrom: '2025-01-01T00:03:20Z', validUntil: '2025-01-01T00:05:00Z',
    spatialContext: { frameId: 'map', calibrationId: 'cal-a', visible: true, location: 'center' },
  });
  const result = await client.deviceState({ ...query, asOf: '2025-01-01T00:04:00Z' });
  // result.status === 'observed' and result.location === 'center'
} finally {
  await client.close();
}
```

```json
{"v":1,"id":"tray","op":"deviceState","deviceId":"cam-1","environmentId":"bench-a","params":{"entityName":"tray-7","frameId":"map","calibrationId":"cal-a","asOf":"2025-01-01T00:04:00Z"}}
```

For Python, call `client.device_state(entity_name="tray-7", frame_id="map", calibration_id="cal-a", as_of="2025-01-01T00:04:00Z")`.
Keep `projectId` unset for this request. The SDK also checks that a replacement
ID is readable in the same scope before resolving a record. IPC topic updates
require permission to manage the existing observation.

- Append one event per observation. Supplying `spatialContext.calibrationId`
  on device writes requires UTC `validFrom` with a trailing `Z` and at most
  millisecond precision, `frameId`, explicit `visible` and no `topicKey`.
  A visible event needs a location or finite pose. Supply `validUntil` when
  data has a shelf life. Without expiry an observation may persist indefinitely.
- Reads inspect project-visible spatial events for the exact entity in a
  SQLite snapshot, 64 rows at a time. Work grows with history. No vector
  retrieval, model call or feedback write occurs in the selector. `asOf`
  defaults to now and selects by event time, including late arrivals. This
  reconstructs what happened using evidence available today.
- At equal times a single `human_corrected` outcome with a `correctedBy`
  alias wins over sensor frames. Other ties at the winning priority require
  another observation. Aliases are self-reported. The source remains available
  by observation ID subject to visibility.
- Check compatibility **after** choosing the latest event. Frame, calibration
  and optional `fixtureId` must match exactly, including omission. Expiry is
  exclusive. Loss of visibility, failed or partial outcomes, a missing or
  archived winner and incomplete legacy frames produce `reobserve` with a
  reason and no pose. An unorderable timestamp blocks the stream until repaired.
  Invalid requests raise an error. Generic search retains its text ranking.

This [offline replay](BENCHMARKS.md#device-state-replay) returns recorded
observations only. It cannot verify the physical world or direct motion.
