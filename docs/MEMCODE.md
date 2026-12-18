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

## Choose a runtime

| Command | Runtime | Agent data |
| --- | --- | --- |
| `memcode` or interactive `memorix` | Native memcode with the Pi 1.10.0 terminal renderer, Memorix model settings and memory extension | `~/.memorix/agent` |
| `memcode --upstream` | Pinned Pi 1.10.0 SDK in this process, with the native memory extension and `/memory` | `~/.memorix/agent/upstream` |
| `MEMORIX_MEMCODE_ENGINE=pi` | Optional external Pi CLI with the Memorix plugin | External Pi configuration |

Put `--upstream` first with the default bundled engine. No global Pi install
is needed. The SDK path provides upstream MCP, codemode, tool search and
extension APIs. Configure its model and login using Pi's settings. It shares
project memory with memcode and keeps separate session files, credentials
and settings. The native UI and Pi's UI have different controls. Avoid enabling
another copy of the Memorix extension in the SDK directory.

Both bundled modes accept `--agent-dir <dir>` for a one-run directory override.
With no arguments and piped stdin or stdout, `memorix` still starts MCP.
Use `memcode` directly for scripting.

```bash
memcode --agent-dir ./local-agent --offline
memcode --upstream --version
memcode --upstream --no-mcp
```

## What memcode Adds

| Capability | What it means |
| --- | --- |
| Shared project memory | memcode reads and writes the same Memorix memory pool as MCP-connected agents |
| Automatic capture | prompts, tool calls, assistant output, and session lifecycle feed the Memorix memory pipeline |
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

In the native `/thinking` selector, Enter changes the current session.
Ctrl+S saves the selected level as the default. The native selector exposes
levels up to `xhigh` where supported. The embedded SDK may offer additional
levels and provider APIs. Model availability also depends on the account.

---

## Memory Model

Both bundled runtimes register the same in-process Pi extension. It owns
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
- memcode-specific records are distinguished by source metadata, not by a separate store

Automatic capture lets useful project knowledge from memcode sessions become durable Memorix memory without wiring an external MCP server into memcode.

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
