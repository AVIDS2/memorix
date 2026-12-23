# MCP client compatibility

This audit covers client configuration and local protocol checks. A supported configuration does not guarantee approval by a host, a corporate policy or a particular desktop build. The CLI generates settings without opening a paid model session.

## WorkBuddy

```sh
memorix setup --agent workbuddy --global --dry-run
memorix setup --agent workbuddy --global
memorix doctor agents --agent workbuddy --scope global
```

Restart WorkBuddy or reload its MCP list. In the MCP panel check that **memorix** is enabled and can start. A desktop app must be able to find the installed `memorix` executable on its own PATH. User setup writes only `~/.workbuddy/mcp.json`. For project-only use, omit `--global` from setup. That writes `.workbuddy/mcp.json` and optionally adds repository guidance to `AGENTS.md`. Pick one scope. No CodeBuddy plugin or WorkBuddy lifecycle hook is installed.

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
| devin | Devin Local user `~/.config/devin/mcp_config.json` or project `.devin/mcp_config.json`. Leaves local overrides and tool approvals alone. | [Devin](https://docs.devin.ai/desktop/devin-local/customizations) |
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
