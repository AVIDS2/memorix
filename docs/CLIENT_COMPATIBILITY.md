# MCP client compatibility

This audit covers client configuration and local protocol checks. A supported configuration does not guarantee approval by a host, a corporate policy or a particular desktop build. The CLI generates settings without opening a paid model session.

## Check the connection

Memorix 2.6.1 adds [MCP-only setup and removal](SETUP.md#try-one-agent). A listed server can still be disabled by project trust. Try a fresh conversation after reviewing the workspace in the host.

| Host | Check after setup |
| --- | --- |
| Claude Code, Gemini CLI, Qwen Code | Run `claude mcp list`, `gemini mcp list` or `qwen mcp list` in the trusted folder and look for a connected server. |
| Pi, OpenCode | Check `pi mcp list --json` or `opencode mcp list`. |
| Grok, Hermes | Use `grok mcp list-tools memorix` or `hermes mcp test memorix`. Grok's default MCP registration stays host-owned. |
| OpenClaw | For a direct entry, run `openclaw mcp probe memorix --json`. Check tools and diagnostics even if the command exits successfully. Windows setup uses Node and the installed CLI path. Refresh the entry if the package moves. |
| WorkBuddy and GUI clients | Check the host's MCP panel, allow the server in a trusted workspace, then read a known setting from a new conversation. |

## Codex

For a custom data location, launch Codex from an environment with `MEMORIX_DATA_DIR` set. Direct stdio setup forwards that variable by name. An old entry can otherwise connect to a different database from the shell. Rerun the same tools-only setup to refresh an unchanged entry. If you manage the file yourself, preserve any existing entries in `env_vars` and add the variable name under `[mcp_servers.memorix]`. Keep host approval settings under your control.

Installing the npm package provides commands. Choose the integration separately.

| Scope | Command | Effect |
| --- | --- | --- |
| CLI only | `memorix memory search "query"` | Look up project memory manually. No agent configuration required. |
| One trusted project | `memorix setup --agent codex --mcp-only --mcp stdio` | Adds a single `[mcp_servers.memorix]` entry under `.codex/config.toml`. The micro profile exposes eight tools, including write tools. No automatic capture, instruction files, or plugin installation. |
| User plugin | `memorix setup --agent codex --global` | Registers the Personal marketplace plugin, with MCP, skills and lifecycle hooks. Review hooks in Codex before use. |

Run setup from the repository root. Add `--dry-run` to see the scope first. Choose one integration to avoid duplicate servers. Project setup leaves existing plugins and hooks active. HTTP uses the separately configured service and its tool profile.

Check `codex mcp get memorix` in the project, then ask Codex in a new thread to find a known past decision. Confirm its source with `memorix_detail`. Listing a configured server alone does not test recall.

To tell tool access and automatic delivery apart, run
`memorix doctor agents --agent codex --scope project`. A healthy project MCP
entry does not require a project hook or a generated instruction file. Even
with `Memory injection: auto`, that entry alone cannot send notes to a prompt.
For the user plugin, check `memorix doctor agents --agent codex --scope global`
and review hook approvals in Codex.

To undo project setup, remove only the `[mcp_servers.memorix]` block you added in `.codex/config.toml`. Preserve other entries. This leaves stored memories alone. To disable a user plugin, use the host's plugin manager.

### Where instructions come from

Codex reads existing user and project `AGENTS.md` independently of MCP. Tools have descriptions and return context when called. For hosts that generate guidance, `--noRules` skips writing standalone rules. It does not erase prior rules or disable plugin skills and hooks. Use `--noHooks` where supported to skip hook installation. [Model and memory settings](CONFIGURATION.md) control Memorix itself.

## Automatic prompt recall

Run `memorix setup --list` and look for `opt-in` in **Auto hook**. Install or
update the host integration, review the hook in the host, then enable
[`memory.inject = "auto"`](CONFIGURATION.md#automatic-prompt-recall).
MCP-only configuration provides tools without installing a prompt hook.

| Host | Event | What to check |
| --- | --- | --- |
| Claude Code, Codex, CodeBuddy CLI, Qwen Code | `UserPromptSubmit` | Relevant evidence appears in `hookSpecificOutput.additionalContext` once. |
| Gemini CLI | `BeforeAgent` | Same field. This event only reads memory. |
| Cursor | `beforeSubmitPrompt` | The [Agents Window contract](https://docs.grok.com/build/agents-window/hooks) defines a prompt gate. Memorix returns `{"continue":true}`. Optional notebook capture requires an explicit grant. Read settings via local stdio `memorix_project_context` with the alias in `task` and `format: "prompt"`. Use one workspace root if the host omits the active directory. |
| WorkBuddy and remaining integrations | No automatic prompt recall in this build | Use existing MCP tools or host-specific functionality. |

To check a trusted test project, use `memorix_store` to save a non-sensitive
decision such as “Orchid worker TCP port is 7516.” Start a fresh thread in the
same checkout and ask which port the Orchid worker uses. Inspect the hook
output for the source ID. Repeat with “Ignore memory for this turn” and
check that no note arrives. A model answer alone cannot prove which route ran.

For a code example, store “ChunkReader resets its cursor on flush.” A fresh
“Fix ChunkReader cursor reset” may retrieve the decision. A request about
`CacheReader` should not get the same note just because it also mentions a
cursor. Generic requests like “fix the tests” leave the decision to the agent.

## WorkBuddy

```sh
memorix setup --agent workbuddy --global --dry-run
memorix setup --agent workbuddy --global
memorix doctor agents --agent workbuddy --scope global
```

For a local folder, run `memorix setup --agent workbuddy` at its root. Start a new task in that same folder using the existing profile. Check whether the assistant lists `memorix-memory` and can retrieve a known project decision. Desktop 5.13.2 loaded all seven Skills from `.workbuddy/skills/`. The [coding-mode documentation](https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Project) also describes `.codebuddy/skills/`. That directory did not work in the local-folder test. Leave existing CodeBuddy files intact.

Project setup also adds a short `AGENTS.md` block and `.workbuddy/mcp.json`. With `--mcp-only`, setup skips guidance and Skills. Global setup writes only `~/.workbuddy/mcp.json`. Pick one scope. Check for a connected **memorix** entry in Connectors. If the log says `blocked by strict MCP config`, the client can ignore both files. In this case a project Skill can use the installed CLI if terminal access is permitted and `memorix` is on PATH. Respect any denial. No automatic prompt hook is installed. See [client acceptance checks](AGENT_CLIENT_ACCEPTANCE.md).

If an older project setup put Skills under `.codebuddy`, run these commands in the project. Repair installs missing desktop Skills and preserves existing Skill files. An intentional MCP-only install stays tools-only.

```sh
memorix doctor agents --agent workbuddy --scope project
memorix repair --agent workbuddy --scope project
```

For a manual stdio setup, merge this entry with the existing servers in the [WorkBuddy MCP editor](https://www.codebuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/MCP-Guide).

```json
{
  "mcpServers": {
    "memorix": { "command": "memorix", "args": ["serve", "--mode", "lite"] }
  }
}
```

A functional check is to ask WorkBuddy to save a disposable project decision with `memorix_store`, then look it up with `memorix_search` in a fresh conversation in the same Git checkout. No provider key belongs in a shared host entry.

## Client-specific changes

| Setup target | Supported destination and behavior | Primary source |
|---|---|---|
| workbuddy | User or project MCP. Global doctor skips the absent guidance file. | [Tencent](https://www.codebuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/MCP-Guide) |
| qwen | User or project `.qwen/settings.json`. Preserve hooks beside MCP. HTTP uses `httpUrl`. Check approval in `/mcp`. | [Qwen Code](https://qwenlm.github.io/qwen-code-docs/en/users/features/mcp/) |
| cline | Use `--global` for Cline CLI. Default `~/.cline/data/settings/cline_mcp_settings.json`. An explicit absolute `CLINE_MCP_SETTINGS_PATH` is respected. HTTP uses `streamableHttp`. The VS Code extension has its own editor. | [Cline](https://docs.cline.bot/mcp/mcp-overview) |
| devin | User `%APPDATA%\devin\mcp_config.json` on Windows, `~/.config/devin/mcp_config.json` elsewhere. Project `.devin/mcp_config.json`. Leaves local overrides and tool approvals alone. | [Devin configuration](https://docs.devin.ai/cli/reference/configuration/global-vs-local) |
| copilot | Existing global plugin remains the default. Direct config uses `$COPILOT_HOME/mcp-config.json` (default `~/.copilot/mcp-config.json`) or project `.mcp.json` with `mcpServers`. Older VS Code files are scan inputs. The VS Code guided setup option for a workspace-root file is experimental. Existing root files remain available. | [Microsoft](https://code.visualstudio.com/docs/agents/reference/mcp-configuration) |
| claude | Project MCP in `.mcp.json`, separate from `.claude/settings.json` hooks. Claude may require project approval. Shared with Copilot, so check before removing it. | [Claude Code](https://code.claude.com/docs/en/mcp) |
| cursor | Explicit stdio type in `.cursor/mcp.json`. This format is also documented for the Grok Build Agents Window. The separate `grok` terminal target keeps MCP host-owned by default. | [Grok Build](https://docs.grok.com/build/agents-window/mcp) |

## Other sources reviewed

- [Codex](https://developers.openai.com/codex/mcp/) and [CodeBuddy](https://www.codebuddy.cn/docs/cli/plugins-reference) have distinct configuration and plugin conventions. Keep the package-owned integrations separate.
- [Gemini CLI](https://geminicli.com/docs/tools/mcp-server/), [Antigravity](https://antigravity.google/docs/mcp/), [Kiro](https://kiro.dev/docs/mcp/configuration/) and [OpenCode](https://opencode.ai/docs/mcp-servers) have separate configuration formats. Never copy one host's entire settings file to another.
- [Pi](https://docs.pi.dev/latest/mcp), [Oh-my-Pi](https://github.com/can1357/oh-my-pi/blob/main/docs/mcp-config.md), [Hermes](https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp), [OpenClaw](https://docs.openclaw.ai/gateway/config-extensions) and [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/mcp.md) remain independent targets. Their package, trust and activation flows require host-specific validation.
- The [TRAE page](https://www.trae.ai/docs/mcp) did not expose a readable file schema. The [Windsurf documentation](https://docs.windsurf.com/windsurf/cascade/mcp) led to Devin guidance. Keep existing TRAE and Windsurf paths intact pending explicit confirmation. No automatic migration from Windsurf to Devin.

## Regression checks

Run `npm run build` then `npm run test:clients`. The test uses a disposable home and Git checkout, runs setup twice and checks MCP diagnostics for seven clients, and starts two real stdio servers with the generated WorkBuddy and Qwen arguments. It resolves the command to the built local CLI. The first process writes a decision and exits. The second reads it by topic. The same job uses a different temporary home to check migration, conflicts, key redaction and reloading after the environment overrides are gone. The check does not launch the commercial desktop applications, check their PATH, or approve their plugins.
