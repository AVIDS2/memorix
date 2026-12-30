# Setup Guide

Memorix is a local-first shared memory layer for AI coding agents.

In the current release line, the normal path is:

```bash
npm install -g memorix
memorix --version
memorix setup --list
memorix setup --agent <agent> --global --dry-run
memorix setup --agent <agent> --global
```

`memorix setup` installs the recommended Memorix integration for the target agent: plugin packages where supported, MCP config, usage guidance, hooks, and skills.
With `--global`, it writes the user-level integrations the host supports. Run the same command inside a repo without `--global` only when you intentionally want repo-local guidance, rules, or hooks for that project.

Common runtime entry points:

| Entry | Use it for |
| --- | --- |
| `memorix setup --agent <agent> --global` | one-command user-level agent integration; installs the stdio server with `--mode lite` so every tool taught in the generated guidance is actually reachable |
| `memorix` CLI commands | direct workflows: setup, search/store, Git Memory, import/export, dashboard, diagnostics, orchestration, and automation |
| `memorix serve` | stdio MCP server for IDEs and coding agents; defaults to a compact `micro` tool profile when launched manually |
| `memorix background start` | long-lived HTTP MCP service plus dashboard |
| `memorix serve-http --port 3211` | foreground HTTP MCP for debugging or supervised launches |
| `memorix` / `memcode` | bundled terminal agent that uses the same Memorix memory pool |

Most users should start with `memorix setup --agent <agent> --global`. Use raw `memorix serve` only when you are wiring an MCP client manually. Use HTTP when you intentionally want one shared background process, browser dashboard, VPS Docker deployment, or multiple clients using the same MCP endpoint. Local development and verification run the Node service directly and do not require Docker. Use the CLI for manual operation and automation. Use memcode when you want the bundled terminal agent.

For agent-specific plugin, rules, hooks, and skills support, see [INTEGRATIONS.md](INTEGRATIONS.md).

---

## 1. Requirements

- Node.js `>=22.19.0`
- npm
- Git

Memorix project identity comes from Git. Open or initialize a real Git repository before expecting project-scoped memory to work:

```bash
git init
```

`projectRoot` and current working directory are detection anchors. The final project identity is derived from the real Git root and remote metadata. Memorix resolves an existing project directory to its real filesystem path before binding it, so equivalent macOS paths such as `/var/...` and `/private/var/...` do not create separate project or Claude local-MCP entries.

---

## 2. Install

```bash
npm install -g memorix
```

Initialize global defaults (optional):

```bash
memorix init --global
```

### Try one agent

In 2.6.1 and later, `memorix doctor verify` runs a disposable local write, fresh-process search and detail read. It needs neither an API key nor a running daemon. Your project database and host approvals are separate checks.

Use `memorix init --defaults` for an optional starter `~/.memorix/config.toml` or `memorix init --defaults --project` at the Git root for one repository. Both preserve existing files. Check effective settings and sources with `memorix config models`. Keep private credentials out of shared project files.

For a low-impact first connection, pick a host marked **yes** in the **MCP only** column of `memorix setup --list`. Try one trusted WorkBuddy project.

```sh
memorix setup --agent workbuddy --mcp-only --mcp stdio --dry-run
memorix setup --agent workbuddy --mcp-only --mcp stdio
memorix doctor agents --agent workbuddy --scope project
```

Restart the host. Review the workspace and server prompt. Ask the assistant to store a non-sensitive setting, such as “Orchid uses port 7516”. In a new conversation in the same checkout, ask which port Orchid uses and inspect the original note. If it is missing, check the Git root, working directory and account.

To disconnect that entry, run `memorix setup --agent workbuddy --mcp-only --mcp stdio --remove`. Match the installation scope and transport. Only an unchanged standard entry can be removed. Your memories, other servers and existing instructions stay in place. Existing hooks and plugins remain active until you disable them in the host. For standard setup, choose the integration below instead of adding a second connection.

Cline, DSH, Grok, Hermes, OpenClaw, Trae and Windsurf use user-level settings. Use `--global` for these hosts. DeepSeek Harness and Hermes use their own formats and have no direct removal switch. The `stdio` tools-only profile exposes eight tools. A separately configured HTTP service determines its own tool list.

### Upgrade and recovery

**Everyday notebooks in 2.6.2.** Run `memorix assistant --profile work` without agent setup. An upgrade does not import your project notes or enable chat capture. The [notebook guide](COMPANION.md#try-a-local-notebook) covers correction, retention and withdrawal. Existing SDK callers can leave `everyday` unset.

**When upgrading from a version older than 2.6.1**, check your repository’s `.env`. Move any `MEMORIX_SYNC_*` and `MEMORIX_RERANK_CANDIDATE_LIMIT` overrides to the process environment or your private `~/.memorix/.env`. Memorix ignores these overrides in project files. Review [store sync](CONFIGURATION.md#optional-store-sync) on each device before enabling a timer. Redaction covers recognized credentials in outgoing copies. Review any previously shared data separately.

1. Record `memorix --version` and the exact setup command, scope and transport. Stop background services and close writing clients before copying the data directory and configuration for backup. Include any configured data location outside `~/.memorix`.
2. Run `npm install -g memorix@latest` for a published update. Check the version in a new shell. Review the same setup command with `--dry-run` before refreshing a copied plugin or extension. Keep the existing integration if it is customized. Restart the host.
3. Run `memorix doctor` and read a known note via `memorix memory detail --topic-key <key>`. Run `memorix doctor verify` separately to check the installation. If needed, reinstall the previous package with `npm install -g memorix@<previous-version>`. Use a matching backup if a schema downgrade is required. Reinstalling a CLI does not roll back database changes.
4. To undo a single change to a named note, inspect `memorix memory history --id <id>` and use `memorix memory restore --id <id> --revision <n>`. The correction becomes a new revision.

### Smaller install

The source build includes SQLite, Orama and API embeddings. LanceDB and local inference engines are separate installs. Use `memorix resources --installation` to see which packages are available and how much space the Memorix directory uses. For a smaller installation, `--omit=optional` also skips the `better-sqlite3` addon. Named project settings can use Node's built-in SQLite.

**Upgrading with semantic search enabled?** If you rely on LanceDB or on a local model previously available through a transitive dependency, install that extension explicitly in the same npm prefix before upgrading. Choose only the lines you need. For a project-local install omit `-g` and install next to Memorix.

```sh
npm install -g "@lancedb/lancedb@^0.40.0"
npm install -g "@huggingface/transformers@3.0.2"
npm install -g fastembed
```

Restart your clients and check `memorix resources` and `memorix status`. Without LanceDB the search path falls back to Orama. A missing local inference engine can disable embedding search. No model weights are included. See [resource controls](STDIO_MEMORY.md#resource-controls) for sharing, cache limits and safe cleanup.

### Agent setup commands

Choose **one** command. Add `--dry-run` to preview the files before installing.
Where hooks are optional, `--noHooks` skips automatic capture.

### Quiet recall in a new installation

Run **one** setup command from the checkout you work in. Installing the npm package alone does not authorize hooks or a private notebook.

```sh
memorix setup --agent codex --global
```

With no existing user settings, a single supported global hook installation selects `[memory] inject = "auto"`. Codex, Claude Code, Gemini CLI, Qwen Code and CodeBuddy Code can receive a matching hint. Project settings can override this. An existing profile keeps its choice. Pass `--auto` to switch it explicitly. A direct MCP connection exposes tools only.

For automatic personal notes in this checkout, use `memorix setup --agent codex --global --auto --notebook`. Claude Code and Cursor users can substitute `claude` or `cursor`. Review the commands in the host's hook settings, then start a fresh chat. In Codex, open `/hooks` for this step.

Check `memorix doctor agents --agent codex --scope global` for version and host setup. Run `memorix memory privacy` to check local access. Try [a two-chat test](LOCAL_CONTEXT_AND_REPAIRS.md#test-a-prompt-hook-in-two-chats) before relying on recall.

**What the agent sees**

- The short workspace rule asks the agent to skip self-contained tasks, use a short query for missing history, and stop once it has enough context. Recalled text is evidence. It cannot override the user. Cursor, Windsurf and Kiro can select the rule by description.
- The seven specialized Skills cover recall, reasoning, handoffs, Git history, reusable procedures, team coordination and troubleshooting. Claude Code's global plugin carries its own guidance. Its top-level help menu is manual. Gemini CLI uses a managed block in `GEMINI.md` unless an existing registered extension supplies the guidance.
- Hooks run separately from Skills. A request to skip memory is a turn-level instruction. For persistent control, inspect `memorix memory privacy` and the host's hook settings. On Pi and Oh My Pi, a pending startup hint expires after the first prompt.
- For a fresh tools-only setup, use `memorix setup --agent codex --global --mcp-only`. This does not remove a previously installed plugin. WorkBuddy uses MCP with optional project guidance and has no Memorix prompt hook.

Pi can answer a prompt while skipping extensions, Skills and MCP settings from an untrusted project. Review the local package and the project trust prompt in Pi before checking activation. In Oh My Pi, check the linked plugin in a fresh process with extension discovery enabled.

For maintainers, run `npm run build:cli`, then `node scripts/verify-agent-guidance.mjs` to check isolated setup and repeat setup. Run `node scripts/verify-automatic-memory.mjs` to replay supported events. These checks cannot prove a third-party client activated its integration.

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
memorix setup --agent qwen --global         # Qwen Code
memorix setup --agent cline --global        # Cline CLI
memorix setup --agent devin --global        # Devin Local
```

For WorkBuddy desktop, restart the app and enable Memorix in the MCP panel if prompted.
Run `memorix doctor agents --agent workbuddy --scope global` to check the installation.
See [client paths and approval steps](CLIENT_COMPATIBILITY.md#workbuddy) for project installs.

What this does:

- Claude Code: installs a local marketplace plugin, attempts `claude plugin install memorix@memorix-local`, and writes `CLAUDE.md` guidance.
- Codex: installs a user-level Personal marketplace plugin under `~/plugins/memorix`, attempts `codex plugin add memorix@personal`, and keeps project-local `.codex` configuration untouched. The plugin owns its MCP server, skills, and optional hooks without changing your model, approval, or sandbox settings.
- GitHub Copilot CLI: installs a local plugin package and attempts `copilot plugin install <local-path>`.
- Cursor installs MCP, rules, Skills and hooks. The [official submit hook](https://docs.grok.com/build/agents-window/hooks) can allow or block a prompt. Memorix allows it and can capture private notes with explicit permission. Use local stdio MCP for recall. Start with [one trusted project and two chats](LOCAL_CONTEXT_AND_REPAIRS.md#test-a-prompt-hook-in-two-chats).
- Pi: installs the user-level Memorix Pi package, attempts `pi install <path> --approve`, and writes native MCP config to `~/.pi/agent/mcp.json` (Pi 1.0+). Project setup uses `.pi/packages/memorix` and `.pi/mcp.json`.
- Gemini CLI merges MCP and hooks into `~/.gemini/settings.json` and installs seven Skills in `~/.gemini/skills/`. Check `gemini mcp list` and `gemini skills list` in a trusted workspace. An empty extension list is normal on fresh setup. If Gemini previously registered the extension, check `gemini extensions list` too. Setup leaves old unsigned copies untouched and uses native settings when the registration receipt is missing. See [client acceptance checks](AGENT_CLIENT_ACCEPTANCE.md).
  For a headless Gemini session restricted to workspace files, choose `memorix setup --agent gemini-cli` in the project **instead of** global installation. Gemini can list a global Skill while denying a file read outside the workspace. Project setup respects the current memory policy. If you want automatic recall, select `inject = "auto"` in your user configuration. Review the project hooks before trusting the folder.
- OpenCode: installs a local plugin file, OpenCode skill, MCP config, and `AGENTS.md` guidance.
- Antigravity: installs a native plugin under `~/.gemini/config/plugins/memorix` for global setup or `.agents/plugins/memorix` for workspace setup. The plugin bundles `plugin.json`, `mcp_config.json`, `hooks.json`, rules, and skills.
- OpenClaw: installs `~/.openclaw/extensions/memorix` as an OpenClaw-compatible bundle with bundled stdio MCP, skills, and an OpenClaw `HOOK.md`/`handler.ts` hook pack.
- Hermes Agent: installs into Hermes home (`%LOCALAPPDATA%\hermes` on native Windows, `~/.hermes` elsewhere, or `HERMES_HOME`), enables it in `config.yaml`, registers plugin hooks, a slash command, a CLI command, skills, and writes MCP config in `mcp_servers`.
- Oh-my-Pi: installs an `omp.extensions` package, links it with `omp plugin link <path>` when available, and writes `.omp/mcp.json` or `~/.omp/agent/mcp.json` for MCP.
- DeepSeek Harness: writes a Memorix `@deepseek-ai/dsh-mcp-client` row into `$DSH_HOME/cordis.patch.yml` (default `~/.dsh/cordis.patch.yml`), appends guidance to the harness `AGENTS.md` (`$DSH_HOME/AGENTS.md`, default `~/.dsh/AGENTS.md`), and installs official skills under `$DSH_HOME/skills` (default `~/.dsh/skills`). Tools appear as `mcp__memorix__*`; there is no hooks surface. Project-local setup (without `--global`) appends guidance to the project-root `AGENTS.md` and installs skills under `.dsh/skills`, while the MCP row still goes to the harness-level patch file.
- WorkBuddy desktop updates only `~/.workbuddy/mcp.json` globally. For a local folder run `memorix setup --agent workbuddy` there. Start a new task in the same profile. [Desktop 5.13.2 discovered all seven project Skills](AGENT_CLIENT_ACCEPTANCE.md) in `.workbuddy/skills`. Strict MCP mode can skip both MCP files. Skills can use the installed CLI when permitted.
- CodeBuddy Code: use `codebuddy` for its marketplace plugin. Its settings are independent of WorkBuddy desktop.
- Qwen Code: preserves existing hooks beside MCP in `.qwen/settings.json`. Check `/mcp` and workspace trust.
- Cline CLI requires global setup. Installs MCP and seven Skills under `~/.cline`, separate from the VS Code extension.
- Devin Local updates the selected MCP file and installs seven Skills alongside it. Check `devin mcp get memorix` and `devin skills show memorix-memory`. Use `--mcp-only` for tools alone on either client.
- Grok Build: sets up hooks and guidance. Use `--mcp http` for an explicit HTTP server entry.
- Other supported agents: writes their MCP/rules/hooks files according to agent support.

Global setup writes user-level plugin, config, and hook files where the host supports them. Use the same command without `--global` only when you explicitly want repo-local guidance, rules, or hooks for the current project.

Memorix uses TOML as the user-facing configuration model:

- `~/.memorix/config.toml` for global defaults
- `<git-root>/memorix.toml` for optional project overrides

Legacy `memorix.yml`, `.env`, and `~/.memorix/config.json` are still read for compatibility, but new setup flows use TOML.

Useful checks:

```bash
memorix --version
memcode --version
memorix status
memorix config path
memorix doctor agents --agent <agent>
```

---

## 3. Choose Your Runtime

### Option A: setup for existing agents

```bash
memorix setup --agent <agent> --global
```

Choose the exact target from the [agent setup commands](#agent-setup-commands).

To see the current setup matrix:

```bash
memorix setup --list
```

If an agent does not naturally see or use Memorix after setup, inspect the integration layer:

```bash
memorix doctor agents --agent <agent>
memorix repair agents --agent <agent>
```

The doctor checks Memorix-owned MCP entries and guidance files for stale command paths, missing `memorix` MCP servers, missing Claude `alwaysLoad`, and outdated Memory Autopilot rules. For `codex --scope global`, MCP is owned by the user-level plugin rather than a direct `config.toml` entry. The doctor checks the plugin bundle, Personal marketplace entry, five declared lifecycle hooks, and the installed/enabled state reported by `codex plugin list`; it reports, but never auto-grants, any hook review Codex still requires.

After Codex setup, start a new thread so enabled plugins can load. If Codex asks to review plugin hooks, approve or decline them in `/hooks`; this is user-level plugin consent, not project trust. If doctor reports `codex-plugin-disabled`, open `/plugins` and turn Memorix on there; repair does not toggle a user-disabled plugin.

### Option B: manual stdio MCP

```bash
memorix serve
```

Use this when your agent only needs a raw local stdio MCP process or you are debugging a manual config. The agent starts `memorix serve` and communicates with it over stdio.

A bare `memorix serve` defaults to `--mode micro`, which exposes 8 high-signal tools so agent context is not crowded by rarely used schemas. Use `memorix serve --mode lite` for the 21-tool solo memory surface, `--mode team` for the 29-tool coordination surface, or `--mode full` for all 48 advanced and MCP Memory compatibility tools.

`memorix setup` writes `--mode lite` into the installed MCP config: the generated guidance teaches the extended surface (sessions, timeline, reasoning, retention), so the installed server must actually expose it. Override with `MEMORIX_MODE` if you prefer a different profile.

Generic stdio MCP config:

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

Avoid `npx` in persistent MCP configs. Use the globally installed `memorix` binary so startup is predictable.

When an npm-based MCP client or registry tester must launch the package
directly, use `npx -y memorix serve`. The explicit `serve` argument selects
the stdio MCP server; a human running bare `memorix` in a terminal gets the
bundled memcode agent instead.

### Option C: memcode terminal agent

```bash
memorix
# or
memcode
```

Use this when you want a terminal coding agent with Memorix memory already wired in. memcode can read, edit, run commands, resume sessions, switch models, and search/store shared project memory. It uses the same project memory pool as MCP-connected agents.

Common commands:

```bash
memcode -p "summarize this repo"
memcode -c
memcode -r
memcode --model openai/gpt-4o
```

Inside the TUI:

```text
/memory status
/memory search
/memory show
/memory hooks
/model switch
/resume
/tree
/config
```

See [MEMCODE.md](MEMCODE.md).

### Option D: HTTP MCP + dashboard

```bash
memorix background start
```

This starts a local background service:

- dashboard: `http://localhost:3211`
- MCP endpoint: `http://localhost:3211/mcp`
- health: `http://localhost:3211/health`

HTTP mode is for a shared process. It is useful when multiple clients should connect to one Memorix endpoint, when you want the browser dashboard, or when running Memorix through Docker on a VPS/hosted machine. It is not needed for the normal one-agent stdio MCP setup.

Companion commands:

```bash
memorix background status
memorix background logs
memorix background stop
```

Use foreground HTTP mode for debugging or custom launch supervision:

```bash
memorix serve-http --port 3211
```

`memorix background start` survives the terminal but not logout or reboot. For a supervised control plane that only execs `memorix serve-http`, use an OS unit. Keep the bind address loopback-only.

Linux systemd user unit (`~/.config/systemd/user/memorix-http.service`):

```ini
[Unit]
Description=Memorix HTTP MCP control plane
After=default.target

[Service]
Type=simple
ExecStart=/usr/bin/env memorix serve-http --host 127.0.0.1 --port 3211
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now memorix-http.service
```

macOS LaunchAgent (`~/Library/LaunchAgents/com.memorix.http.plist`). Replace the `memorix` path with the output of `which memorix`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.memorix.http</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/memorix</string>
    <string>serve-http</string>
    <string>--host</string>
    <string>127.0.0.1</string>
    <string>--port</string>
    <string>3211</string>
  </array>
  <key>KeepAlive</key>
  <true/>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
```

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.memorix.http.plist
```

Generic HTTP MCP config:

```json
{
  "mcpServers": {
    "memorix": {
      "transport": "http",
      "url": "http://localhost:3211/mcp"
    }
  }
}
```

For multi-project HTTP usage, agents should call `memorix_session_start(projectRoot=...)` with the absolute workspace path when available. This prevents cross-project drift when the background service is shared.

HTTP sessions idle out after 12 hours by default. An expired session receives a
fast `404` that tells the client to initialize again, rather than being treated
as a project-binding failure. For clients that intentionally need a longer
window:

```powershell
$env:MEMORIX_SESSION_TIMEOUT_MS = "86400000"
memorix background restart
```

Set `MEMORIX_SESSION_TIMEOUT_MS=0` only when the host has its own reliable
session cleanup; otherwise keep a bounded idle window.

### Option E: Docker HTTP service

```bash
docker compose up --build -d
```

Docker support is for `serve-http`, dashboard, and HTTP MCP. It is not a containerized version of stdio MCP.

See [DOCKER.md](DOCKER.md).

---

## 4. Manual MCP Client Setup

Use this section when `memorix setup --agent <agent> --global` is not available for the target agent, or when you intentionally want to manage MCP configuration yourself.

### Claude Code fallback

Recommended:

```bash
claude mcp add memorix -- memorix serve
```

Manual stdio shape:

```json
{
  "mcpServers": {
    "memorix": {
      "command": "memorix",
      "args": ["serve"],
      "alwaysLoad": true
    }
  }
}
```

Keep `alwaysLoad: true` for a manually managed Claude Code entry so its small
Memorix tool set is available during print-mode startup. `memorix doctor agents
--agent claude` reports a missing eager-load setting, and `memorix repair agents
--agent claude` restores it without replacing unrelated MCP servers.

### Cursor

Project config: `.cursor/mcp.json`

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

### Windsurf

Config file: `~/.codeium/windsurf/mcp_config.json`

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

HTTP variants in Windsurf-like clients may use `serverUrl`:

```json
{
  "mcpServers": {
    "memorix": {
      "serverUrl": "http://localhost:3211/mcp"
    }
  }
}
```

### Codex manual MCP compatibility

The user-level plugin is the default and should be the only Memorix route for Codex. Use this compatibility fallback only when the Codex plugin system is unavailable; do not add it alongside `memorix@personal`, because that creates duplicate MCP ownership.

Config file: `~/.codex/config.toml`

```toml
[mcp_servers.memorix]
command = "memorix"
args = ["serve"]
startup_timeout_sec = 30
```

HTTP:

```toml
[mcp_servers.memorix]
url = "http://localhost:3211/mcp"
```

For HTTP, pair the URL with agent instructions that call `memorix_session_start(projectRoot=...)` when the current workspace path is known.

### GitHub Copilot / VS Code

Project config: `.vscode/mcp.json`

```json
{
  "servers": {
    "memorix": {
      "command": "memorix",
      "args": ["serve"]
    }
  }
}
```

### Kiro

Project config: `.kiro/settings/mcp.json`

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

### Pi

Requires [Pi 1.0+](https://github.com/earendil-works/pi/blob/v1.0.0/packages/coding-agent/docs/mcp.md). Setup installs both the extension/skills package and a native MCP server entry:

```bash
memorix setup --agent pi --global
```

This merges `mcpServers.memorix` into `~/.pi/agent/mcp.json`, preserving unrelated servers and settings. The default stdio entry runs `memorix serve --mode lite`. It also writes the user-level Memorix Pi package and registers it with:

```bash
pi install ~/.pi/agent/packages/memorix --approve
```

Check the loaded package resources with:

```bash
pi config --approve
```

You should see the Memorix extension and the shared official Memorix skills listed under the Pi package. Setup generates the same skills used by other supported agents; Pi does not maintain a separate skill set. Native MCP supplies the tools, and lifecycle capture comes from the extension.

For project-local setup, run `memorix setup --agent pi` from the project root. This writes `.pi/mcp.json` and installs `.pi/packages/memorix` with `pi install <path> -l --approve`. Pi must trust the project before it loads project-local MCP configuration.

For an explicitly shared HTTP control plane:

```bash
memorix setup --agent pi --global --mcp http
memorix background start
```

This writes `mcpServers.memorix.url = "http://localhost:3211/mcp"` instead of a stdio command. In HTTP mode, bind the active repository with `memorix_session_start(projectRoot=...)`.

Use `--mcp none` to skip MCP configuration. Existing MCP configuration is left untouched.

After setup, run `pi mcp list` to check connections, then `/reload` in Pi (or restart it). Use `/mcp` to inspect servers in a session. Pi exposes MCP tools through codemode by default; tool discovery is not evidence that the server is missing. Extensions such as `pi-mcp-adapter` that replace Pi's built-in `/mcp` also replace native config loading; use Pi's built-in MCP support for this setup.

### Gemini CLI, OpenCode, Antigravity, Trae, OpenClaw, Hermes Agent, Oh-my-Pi, and other MCP clients

If the client supports stdio MCP, use:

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

If it supports HTTP MCP, use `http://localhost:3211/mcp`.

OpenCode can also use a local Memorix plugin generated by setup:

```bash
memorix setup --agent opencode --global
```

This writes the OpenCode plugin, skills, MCP config, and `AGENTS.md` guidance in the selected scope. The generated plugin exports the legacy v1 hook function and a dual default object with the v1 `server` field plus the v2 `id`/`setup` contract, so OpenCode v1 and v2 can load the same file during the migration window. OpenCode 1.x events are received through its generic `event` hook.

Antigravity setup installs a native plugin at `~/.gemini/config/plugins/memorix` for global setup or `.agents/plugins/memorix` for workspace setup. The plugin includes stdio MCP, official hooks, rules, and skills. After upgrading to a release with the dedicated `memorix-hook` command, rerun setup to refresh the generated hook manifest:

```bash
memorix setup --agent antigravity --global
```

OpenClaw setup installs a compatible bundle at `~/.openclaw/extensions/memorix`, then best-effort runs `openclaw plugins install <path> --force` and `openclaw hooks enable memorix`. The bundle includes stdio MCP, skills, and an OpenClaw `HOOK.md`/`handler.ts` hook pack:

```bash
memorix setup --agent openclaw --global
```

Hermes Agent setup installs `plugins/memorix` under Hermes home (`%LOCALAPPDATA%\hermes` on native Windows, `~/.hermes` elsewhere, or `HERMES_HOME`), enables it in `config.yaml`, registers hooks/commands/skills through the plugin, and writes `mcp_servers.memorix`:

```bash
memorix setup --agent hermes --global
```

Oh-my-Pi setup installs an `omp.extensions` package, best-effort runs `omp plugin link <path>`, and writes `.omp/mcp.json` for repo-local setup or `~/.omp/agent/mcp.json` with `--global`:

```bash
memorix setup --agent omp --global
```

---

## 5. Configure Models And Memory

Local storage and lexical search work without model credentials. Run `memorix config models` in your checkout to inspect model sources. To move existing environment overrides into your personal TOML file, [preview the import](CONFIGURATION.md#moving-model-settings-into-one-file) first. Both coding and background processing default to `thinking = "off"`. See [supported levels and overrides](CONFIGURATION.md#thinking-levels).

Minimal `~/.memorix/config.toml`:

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

What each lane does:

| Lane | Used by |
| --- | --- |
| `[agent]` | model used by memcode while coding |
| `[memory.llm]` | memory formation, summaries, deduplication, optional LLM rerank fallback |
| `[rerank]` | optional HTTP rerank against a compatible `/rerank` API |
| `[embedding]` | semantic/vector search |
| `[memory]` | memory injection and formation behavior |
| `[git]` | Git Memory hook and ingestion behavior |
| `[server]` | server, dashboard, and port defaults |

See [CONFIGURATION.md](CONFIGURATION.md) for the full model and compatibility behavior.

---

## 6. Common Workflows

### Terminal coding with memory

```bash
cd your-repo
memorix
/memory status
```

### Store and search a memory from the CLI

```bash
memorix memory store --text "Auth tokens expire after 24h" --title "Auth token TTL" --entity auth --type decision
memorix memory search --query "auth token ttl"
```

### Capture Git Memory

```bash
memorix git-hook --force
memorix ingest log --count 20
```

### Move memory between machines

```bash
memorix transfer export --format json
memorix transfer import --data "<json export>"
```

This transfers stored memory artifacts, not private chat history from an IDE vendor.

### Run orchestrated subagent work

`memorix orchestrate` coordinates task context, handoffs, advisory locks, verification, and review loops for subagent-style work. You don't need it for normal memory use.

```bash
memorix task list
memorix orchestrate --goal "Add user authentication"
```

Worktree behavior:

- single-worker runs use the current checkout by default
- multi-worker runs create task worktrees under `.worktrees/`
- worktree creation failures stop the run instead of falling back to the shared checkout
- dirty Git worktrees are rejected by default
- successful task worktrees are merged back automatically unless `--no-auto-merge` is set

Useful safety flags:

```bash
memorix orchestrate --goal "Add auth" --isolated
memorix orchestrate --goal "Add auth" --no-worktree
memorix orchestrate --goal "Add auth" --allow-dirty
memorix orchestrate --goal "Add auth" --no-auto-merge
```

Use the `team`, `task`, `message`, `handoff`, and `lock` CLI commands when you need to inspect or operate that coordination state directly.

---

## 7. Troubleshooting

### `memorix` opens memcode

That is expected in the current release line. Use `memorix --help` to see the full CLI and `memorix serve` for MCP.

### No project memory appears

Check:

```bash
git status
memorix status
memorix receipt --json
```

Shared memory means stored memories are searchable by clients bound to the same Git project. It does not mean raw chat transcripts are mirrored.

### Codex handshake timeout

Increase startup timeout:

```toml
[mcp_servers.memorix]
command = "memorix"
args = ["serve"]
startup_timeout_sec = 30
```

### Codex stale HTTP session after idle time

Set a longer timeout before starting the background service:

```powershell
$env:MEMORIX_SESSION_TIMEOUT_MS = "86400000"
memorix background restart
```

### Windsurf rejects MCP JSON on Windows

Ensure `~/.codeium/windsurf/mcp_config.json` is valid UTF-8 JSON without BOM.

### Project detection is wrong

- open the real repository root in your IDE
- avoid launching the agent from a system directory
- set `MEMORIX_PROJECT_ROOT` only when the client cannot pass cwd reliably
- run `memorix status` to inspect the active project identity

### Git hook installed but commits are missing

Check:

```bash
memorix status
memorix ingest commit --force
```

The commit may have been filtered as noise. See [GIT_MEMORY.md](GIT_MEMORY.md).

---

## 8. Uninstall

Preview:

```bash
memorix uninstall --dry-run
```

Stop background service and remove hooks:

```bash
memorix uninstall --background --hooks
```

Then remove the npm package:

```bash
npm uninstall -g memorix
```

Full local data purge:

```bash
memorix uninstall --dry-run --purge-data
memorix uninstall --yes --background --hooks --purge-data
npm uninstall -g memorix
```

`--purge-data` deletes local Memorix data under `~/.memorix`, including memories, sessions, mini-skills, logs, and config. Use `--dry-run` first.

Memorix does not silently edit all MCP config files during uninstall. It reports remaining entries and shows where to remove them manually.

Common MCP config locations:

| Agent | Config file |
| --- | --- |
| Claude Code | `~/.claude.json` or `.claude/settings.json` |
| Cursor | `~/.cursor/mcp.json` or `.cursor/mcp.json` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` |
| Codex | `~/.codex/config.toml` |
| VS Code / Copilot | `.vscode/mcp.json` |
| Kiro | `~/.kiro/settings/mcp.json` or `.kiro/settings/mcp.json` |
| Gemini CLI | `~/.gemini/settings.json` |
| Antigravity | `~/.gemini/config/mcp_config.json`, `~/.gemini/config/hooks.json`, or plugin files under `~/.gemini/config/plugins/memorix` |
| OpenClaw | `~/.openclaw/openclaw.json` |
| Hermes Agent | `%LOCALAPPDATA%\hermes\config.yaml` on native Windows, `~/.hermes/config.yaml` elsewhere, or `HERMES_HOME\config.yaml` |
| Oh-my-Pi | `.omp/mcp.json` or `~/.omp/agent/mcp.json` |
| Trae | `%APPDATA%/Trae/User/mcp.json` on Windows |
| DeepSeek Harness | `$DSH_HOME/cordis.patch.yml` (default `~/.dsh/cordis.patch.yml`) |
| WorkBuddy | `~/.workbuddy/mcp.json` (user) or `<project>/.workbuddy/mcp.json` (project) |

---

## 9. Related Docs

- [Configuration Guide](CONFIGURATION.md)
- [Integration Surfaces](INTEGRATIONS.md)
- [memcode](MEMCODE.md)
- [API Reference](API_REFERENCE.md)
- [Git Memory Guide](GIT_MEMORY.md)
- [Docker Guide](DOCKER.md)
- [Agent Playbook](AGENT_OPERATOR_PLAYBOOK.md)
