# memcode

> The bundled terminal agent that uses Memorix project memory.

memcode is the terminal coding agent bundled with Memorix. It is for users who want a terminal coding session that already reads from and writes to the same project memory used by MCP-connected agents.

Use it when you want terminal coding sessions, resumable history, automatic capture, and `/memory` commands without wiring a separate MCP client.

Install Memorix and open memcode:

```bash
npm install -g memorix
memorix
```

The root package installs both `memorix` and `memcode`. The internal
`@memorix/memcode` workspace is private. Use Node.js 22.19.0 or later.

## One Memcode runtime

`memcode`, `memorix memcode` and interactive `memorix` run the same fork.
It keeps its settings and sessions in `~/.memorix/agent`. The fork includes
Pi 1.10.0's terminal renderer, deduplicates project instructions reached
through aliases and honors a nested linked worktree's own instructions.

**Migrating from the 2.2.0 selectors.** Remove the leading `--upstream`
or unset `MEMORIX_MEMCODE_ENGINE` if set to `pi`, `official` or `auto`.
The old launchers stop with a migration message. Existing settings, logins
and transcripts in `~/.memorix/agent/upstream` stay separate and untouched.
The fork does not import the SDK's MCP client, codemode or deferred tool
search. Users who need that runtime can run standalone Pi with the
[Memorix plugin](../plugins/pi/memorix/). Project memory stays in Memorix.

Memcode accepts `--agent-dir <dir>` for a one-run directory override.
With no arguments and piped stdin or stdout, `memorix` still starts MCP.
Use `memcode` directly for scripting.

```bash
memcode --agent-dir ./local-agent --offline
memcode --version
```

## What memcode Adds

| Capability | What it means |
| --- | --- |
| Shared project memory | memcode reads and writes the same Memorix memory pool as MCP-connected agents |
| Automatic capture | prompts, tool results, shell commands and assistant text feed the Memorix admission pipeline |
| Session continuity | continue, resume, fork, name, export, and inspect coding sessions |
| Model control | provider/model flags, `/model`, thinking levels, scoped model cycling |
| Tool control | read, bash, edit, write, grep, find, ls plus allow/deny lists |
| Shell context | model-initiated bash calls receive Pi-compatible `PI_*` session and model metadata |
| Memory commands | `/memory status`, `/memory search`, `/memory show`, `/memory stats`, `/memory hooks`, `/memory delete <id>` |
| Extensions | user/project skills, prompt templates, themes, and extension packages |
| Scriptable modes | interactive TUI, print mode, JSON event stream, and RPC mode |

---

## Quick Start

```bash
memcode                         # start the TUI
memcode -p "summarize this repo" # print mode
memcode -c                      # continue the most recent session
memcode -r                      # resume from the session picker
memcode --help                  # full CLI reference
```

Use a read-only review toolset:

```bash
memcode --tools read,grep,find,ls -p "review the auth module"
```

Use a specific model:

```bash
memcode --model openai/gpt-4o "refactor this command parser"
memcode --model sonnet:high "debug this failing test"
```

Include files in the first prompt:

```bash
memcode @README.md @src/index.ts "what should change before release?"
```

---

## Inside The TUI

Common slash commands:

```text
/commands         show available commands
/model            switch model or filter the model picker
/thinking         select a level supported by the current model
/thinking high    apply high to this session if the model supports it
/memory status    inspect Memorix runtime and memory health
/memory local     list personal note names and checkout grants
/memory local auto on|off|status   opt into a personal notebook in this checkout
/memory search    search shared project memory
/memory show      browse stored memories
/memory hooks     inspect hook state
/memory delete 7  resolve memory entry 7
/resume           resume a previous session
/tree             navigate the session tree
/fork             fork the current session
/settings         open configuration
/quit             exit memcode
```

New sessions start at `off` unless a preference is set. If thinking is mandatory,
Memcode chooses the lowest supported level. Set `thinking = "low"` in the
`[agent]` table of your [TOML configuration](CONFIGURATION.md#thinking-levels)
for a fallback. Existing sessions, saved native defaults and explicit model or
CLI choices take priority. The `[memory.llm]` preference remains independent.

In the native `/thinking` selector, Enter changes the current session.
Ctrl+S saves the selected level as the default. The native selector exposes
levels up to `xhigh` where supported. Model availability also depends on the account.

---

## Memory Model

Memcode registers a single in-process Pi extension. It owns
the five memory tools, `/memory` and its completions, lifecycle capture,
prompt enrichment and the terminal status line. The extension uses the
current session branch for `/memory promote`. The generic system prompt
does not contain memory instructions. The extension adds them before an
agent turn when `memorix_search` is active.

```text
one Git project -> one shared Memorix memory pool
```

That means:

- memcode can use memories captured by Claude Code, Codex, Cursor, Windsurf, and other Memorix-connected agents
- those agents can use memories captured by memcode
- the native bridge identifies automatic capture as `memcode` starting in v2.2.0

### Reading a project overview

Use `memorix_graph_context` with a topic to see relevant project memories
and direct links. Broad searches such as `我们有哪些记忆` use the same
reader in Memcode. They skip search index preparation. A focused
search still uses the search index.

An overview uses project-visible observations and the last source review
for the current workspace. A correction or changed pin removes affected
entries from subsequent overviews, including related evidence and risk
titles. Previously delivered replies can remain in the conversation.
For a large project the summary shows how many eligible observations
contributed to the quality audit. See [the graph overview checks](BENCHMARKS.md#project-graph-overview).

### Reading a named project setting

Ask Memcode to save a non-secret convention using `memorix_store` with a
stable `topicKey`, for example `env/LAB_CACHE`. In another turn ask for
`memorix_detail` with the same key. Both calls work in manual mode. They use
the current project's shared scope. Personal and team notes require a bound
identity through the CLI or MCP. Saving a note never sets a shell variable.

Run `node scripts/memcode-memory-smoke.mjs --topic` after building to check
a CLI write, a native Pi tool read and update, and retirement from the CLI.
The test uses a loopback model and synthetic data.

### Reading a task handoff

When another assistant gives you a task ID and an environment label, pass
both to Memcode's existing `memorix_graph_context` tool. For example, the
[manifest check](API_REFERENCE.md#handing-a-check-to-another-assistant)
can be resumed in Memcode with these arguments.

```json
{"query":"Resume the manifest check","taskId":"release","conditions":"linux-node24-revA"}
```

The tool still requires `query`. With a task ID it uses only the current
project and that ID for lookup. Neither the query nor `limit` expands the
result. Supplying only a label, an unknown task or an unavailable project
returns an error without browsing the graph. Omit both optional fields for
normal graph lookup.

The report fits within 600 estimated tokens. It includes the task state,
verification counts and up to three recent checks with available event IDs.
A recovered check can point to the earlier failure. Treat these reports as
historical evidence and verify the current files. A mismatched label or
invalid source withholds the affected results on the next read. For pinned
files, run an [evidence check](API_REFERENCE.md#review-linked-source-files)
after edits. The tool reads the last review and does not scan the checkout.
Earlier replies may still be in the conversation. Use `--memory-mode manual`
to request a handoff without automatic recall or capture.

### Automatic memory modes

For an automatic notebook, use `/memory local auto on` in a trusted checkout. A statement like “My Atlas exports always go to /media/east” can supply the answer to “Where do Atlas exports go?” in a new session. Entries are plain text. Keep secrets in a password manager.

For reminders shared across selected checkouts, enter `/memory local set lab-node` and type a non-secret note in the separate input dialog. Confirm which checkout may recall it. A fresh session can use it when you mention that name. This operator command is separate from the five model-facing tools. See [personal notes and cross-project access](LOCAL_CONTEXT_AND_REPAIRS.md) for updates, revocation and deletion.

The following modes are available starting in v2.2.0.
Choose the memory extension mode at startup.

| Mode | Automatic recall | Automatic capture and checkpoints |
| --- | --- | --- |
| `auto` (default) | Yes | Yes |
| `recall` | Yes | No |
| `capture` | No | Yes |
| `manual` | No | No |

```bash
memcode --memory-mode manual
memcode --memory-mode recall
```

All modes retain the five tools and `/memory` commands. In particular,
`manual` still allows explicit tool calls, including writes, and does not
disable Pi's own session history. An unrecognized mode disables both automatic
paths and produces a warning. Check the active mode with `/memory hooks`.

### What the model receives

1. On submission the [extension](../packages/memcode/src/extensions/memory-extension.ts)
   adds stable tool guidance when `memorix_search` is active. No unsent
   keystrokes go to the search engine. The [intent check](../packages/memcode/src/memory/memory-injection.ts)
   recognizes English and Chinese development requests and file references.
   An explicit continuation such as “继续” can reuse the nearest user task
   within the last 40 entries on the active branch. It stops at a compaction
   or branch summary. Pi already retains summaries in its conversation.
2. [Recall](../packages/memcode/src/memory/memory-prefetch.ts) makes one scoped
   compact search. With five delivery slots it considers up to 20 ranked
   candidates. It checks the current SQLite records, discarding foreign,
   personal, provisional, ephemeral, resolved, expired, superseded and
   corrected memories before filling those slots. Eligible older records
   without admission metadata remain available. No graph rescan or
   cross-turn result cache is involved.

   [Automatic selection](../src/search/automatic-recall.ts) looks for
   supporting words in the current record. A generic verb such as “fix”
   alone carries no evidence. A recognized path, error code, issue number
   or version constrains the match. For example, `src/web/retry.ts` and
   `src/jobs/retry.ts` are distinct, while a bare `retry.ts` can match either.
   These local checks can miss paraphrases and candidates outside the search
   window. Use explicit search to explore related history or browse the project.
   See the [offline checks](BENCHMARKS.md#automatic-recall-accuracy).
3. The rendered packet has a 600-token budget including labels and references.
   Redacted narrative excerpts are optional. An oversized entry is skipped.
   Recall has a 300 ms wait timer. A timeout or missing binding yields no packet.
   Synchronous work can delay the timer, and an underlying search may finish
   later. Its result is discarded.
4. Pi's `context` callback places the evidence before the user's text in the
   model-facing copy. The stored transcript and system instructions do not
   receive the packet. Before each model request, including tool iterations,
   the extension rechecks the selected IDs against the original project's
   SQLite store and the saved source checks for this workspace. It removes
   corrected, unavailable or revised entries without searching again or
   filling the empty slots. A failed read drops the packet. A later recovery
   can be picked up on a new turn. Already sent messages and explicit tool
   results cannot be recalled.
5. A new turn, branch change, compaction or shutdown invalidates the packet.
   After a run, `/memory status` retains only the references from the latest
   delivery until the next submission or reset. If all entries were dropped,
   the receipt is cleared.

### Reuse a method on another module

Run `/memory transfer Redis timeout in checkout.ts` for a read-only lookup.
In auto or recall mode, explicitly ask “Reuse past fixes. Fix Redis timeout
in checkout.ts” or “复用经验修复 Redis timeout”. The extension will look for
one common method across independently checked project examples. It skips
raw observation search for recognized transfer requests, even if no method
qualifies. It rechecks the method and receipts before every model request
and withdraws them on change. Already sent requests cannot be recalled.

For a structured example, try “复用经验排查 Redis 超时”, then
“复用经验验证 Redis 超时”. The first favors procedures with reported causes.
The second puts the verification step first. Review the original
conditions and any cautions before applying a step. A previous failure
can block reuse even when two older examples agreed. See the
[fact labels and limits](API_REFERENCE.md#experience-transfer).

Manual mode still allows the slash command and explicit `memorix_search`
calls with `transfer: true`. Only the local operator CLI can opt into
[portable methods](API_REFERENCE.md#experience-transfer) for this lookup.

### Review an experience in Memcode

Use the ID or project receipt from a result. The following commands illustrate
two distinct checks, a later correction and a fresh recheck of the same advice.

```text
/memory review 7
/memory review 7 pass test:ttl-41
/memory review 7 pass test:ttl-42
/memory review 7 correct user:review The cache lifetime changed
/memory review 7 pass test:ttl-43
/memory review 7 undo <event-id>
```

Use `fail` for a failed check. A pass from that same run cannot clear it. Use `pass` only after checking the actual
claim. These commands record your assessment and never execute a test.
The summary includes the last three event IDs. The CLI exposes the complete
[audit and replay rules](API_REFERENCE.md#experience-review). Review is
limited to project-visible records. A correction pauses automatic delivery
and preserves the original text for inspection.

### Correcting a delivered observation

Copy a reference from `/memory status` after
an assisted turn. From the same project, run the following with your own
reference and source. Only record a correction when the evidence is wrong.

```sh
memorix feedback record --id "obs:7@acme/editor" --signal user-correction --source user:review --json
memorix feedback show --id "obs:7@acme/editor" --json
```

On a new turn, Memcode skips that observation. A code change, code
conflict or failed verification also pauses automatic recall. Usage and votes
do not clear the pause. Explicit verification of that observation or revoking
the blocking event can restore eligibility. A stale evidence card or archived
state still blocks delivery. Manual queries keep their usual filters.
See [feedback events and workflow selections](API_REFERENCE.md#observation-receipts).

For an observation tied to a specific code version, use the local CLI to
[review and pin its linked files](API_REFERENCE.md#review-linked-source-files).
After checkout changes run `memorix evidence check --id 7`. A pin created with
[`--on-refresh`](API_REFERENCE.md#recheck-during-codegraph-refresh) also gets
checked when the built-in CodeGraph refresh runs in its original worktree.
Memcode reads the last saved result. Changes between checks can go
undetected. An unchecked workspace or a changed source pauses automatic
recall even after verification feedback.
Manual search and Pi's own session history remain available.

### What gets saved

The [native bridge](../packages/memcode/src/memory/memorix-hook-bridge.ts)
attributes events to `memcode`. It forwards user prompts, ordinary tools,
included shell commands and completed assistant text to the existing
[admission policy](../src/hooks/admission.ts). Memory tools, excluded shell
commands, intermediate tool-call messages and failed or truncated answers
are skipped. An event is not a guaranteed write. New automatic observations
start private. A matching file or function cannot publish a conversation,
including a user decision or a claim that tests passed. Use explicit storage
for confirmed decisions. Completed edits require a current reference to the
actual edited file. They document changes without asserting a verified fix.
See [formation and verification](MEMORY_FORMATION_PIPELINE.md#current-behavior).
Completing an agent run does not also submit a duplicate session summary.

Capture is serialized within the extension. When 32 jobs are outstanding,
additional ordinary events are skipped. Compact checkpoints retain priority
for admission to the queue. The bridge records preflight and redacted
completion metadata through the existing checkpoint store. Pi owns transcript
compaction and resume. Shutdown waits up to 1.5 seconds for pending writes,
so abrupt termination can lose outstanding work. `/memory hooks` reports recent
event outcomes without a copy of the prompt or shell command in the event list.

`/memory promote` explicitly stores the last assistant answer as a decision.
Review the answer first. `/memory delete <id>` marks a record resolved and
retains its history in SQLite.

### Verification and limits

Run `npm run build`, `npm run test:memcode` and `npm run test:memcode-memory`.
The last command starts a loopback model and launches the built fork
against a temporary project. It inspects the actual model requests and
checks SQLite for capture and attribution. Set
`MEMORIX_ORAMA_HYDRATION_THRESHOLD=1` in the test process to exercise lazy
reads on the same small fixture.

For the mid-turn correction case alone, run
`node scripts/memcode-memory-smoke.mjs --mid-turn`. Memcode reads a
temporary file twice. A separate CLI process corrects the observation before
the second read. The first two requests must contain the evidence and the
third must omit it. The full test also changes a pinned file and refreshes
CodeGraph during a turn, then checks recall after rollback in a new turn.
Use the [paired coding protocol](BENCHMARKS.md#engineering-experience-protocol)
for task outcomes. A mock provider cannot measure coding quality.

Design references include [Pi's extension model](https://pi.dev/docs/sdk),
[Pi context events](https://pi.dev/docs/latest/extensions#context),
[Claude Code's bounded index](https://code.claude.com/docs/en/memory),
[Codex background memory generation](https://developers.openai.com/codex/memories)
and [VibeMemBench](https://arxiv.org/abs/2609.23570).

---

## Configuration

memcode follows the Memorix TOML configuration lanes:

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
```

Use:

- `[agent]` for the model memcode talks to while coding
- `[memory.llm]` for background memory formation, summaries, deduplication, and rerank
- `[embedding]` for semantic/vector search

These lanes are separate on purpose. A common setup is a strong coding model, a cheaper background memory model, and local or low-cost embeddings.

Environment variables still work for quick runs and provider compatibility:

```bash
OPENAI_API_KEY=...
ANTHROPIC_API_KEY=...
GEMINI_API_KEY=...
OPENROUTER_API_KEY=...
MEMCODE_OFFLINE=1
```

See [Configuration](CONFIGURATION.md) for the full TOML model.

---

## Sessions

```bash
memcode -c                 # continue the most recent session
memcode -r                 # open the resume picker
memcode --session <id>     # use a specific session
memcode --session-id <id>  # create or use an exact project session ID
memcode --fork <id>        # fork a previous session
memcode --name "Release docs"
memcode --export session.jsonl output.html
```

Session storage lives under the Memorix agent config area by default, so memcode sessions travel with the rest of the local Memorix runtime state.

---

## Tools And Safety

Built-in tools:

| Tool | Purpose |
| --- | --- |
| `read` | Read file contents |
| `bash` | Execute shell commands |
| `edit` | Edit files with find/replace |
| `write` | Create or overwrite files |
| `grep` | Search file contents |
| `find` | Find files by glob |
| `ls` | List directory contents |

Useful flags:

```bash
memcode --no-tools
memcode --no-builtin-tools
memcode --tools read,grep,find,ls
memcode --exclude-tools bash,write
memcode --no-context-files
memcode --approve
memcode --no-approve
```

Project instructions, skills, prompt templates, themes, and packages are trust-sensitive. Use `--approve` when you trust the local project resources, and `--no-approve` when you want to ignore them.

---

## Extensions, Skills, Themes

memcode also has its own extension support for terminal-agent workflows. It can load:

- extension files via `--extension`
- skills via `--skill`
- prompt templates via `--prompt-template`
- themes via `--theme`
- package resources through `memcode install`, `memcode list`, `memcode config`, `memcode update`

Examples:

```bash
memcode install <source>
memcode list
memcode config
memcode update self
```

---

## Relationship To Memorix

Memorix is the shared memory layer. memcode is the bundled terminal agent built on top of it.

Use Memorix when you want Claude Code, Codex, Cursor, Windsurf, Copilot, Gemini CLI, OpenCode, OpenClaw, Hermes Agent, Oh-my-Pi, Kiro, Antigravity, Trae, DeepSeek Harness, or another MCP client to share project memory.

Use memcode when you want a terminal agent that already uses that memory layer.

For the broader Memorix integration matrix across MCP, rules, hooks, plugins, and skills, see [Integration Surfaces](INTEGRATIONS.md).

---

## Attribution

memcode is based on the Pi coding-agent codebase and keeps compatibility with much of Pi's extension and session model. The Memorix distribution replaces user-facing package names, configuration roots, runtime memory behavior, and publishing metadata for the Memorix ecosystem.
