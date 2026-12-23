<p align="center"><img src="assets/logo.png" alt="Memorix" width="108" height="108"></p>
<h1 align="center">Memorix</h1>
<p align="center"><strong>Keep project decisions across coding agents, sessions and model changes.</strong></p>

<p align="center">
  <a href="https://www.npmjs.com/package/memorix"><img src="https://img.shields.io/npm/v/memorix?label=npm&color=2563eb" alt="npm"></a>
  <a href="https://github.com/AVIDS2/memorix/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/AVIDS2/memorix/ci.yml?branch=main&label=CI" alt="CI"></a>
  <a href="https://www.npmjs.com/package/memorix"><img src="https://img.shields.io/npm/dm/memorix?color=087f8c" alt="Downloads per month"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache_2.0-596780" alt="Apache 2.0"></a>
</p>

<p align="center">
  <a href="README.zh-CN.md">简体中文</a> · <a href="#quick-start">Quick start</a> · <a href="#clients">Integrations</a> · <a href="docs/README.md">Docs</a> · <a href="https://mem.rglens.com">Website</a>
</p>

You tell Claude Code that tests must use a separate cache. Tomorrow you open the same repo in WorkBuddy. How does it know which directory to use?

Memorix stores the decision in a local SQLite database and gives both agents a way to look it up by project. You can inspect it in a terminal, correct it once, or archive it when the constraint goes away. Basic storage and search work offline without a model key.

<a id="quick-start"></a>
## Try a handoff

Use Node.js **22.19+** and Git. Run these commands in a test repository. The example writes one local memory.

```sh
npm install -g memorix
memorix memory store --topic-key tests/cache --title "Test cache" --text "Set LAB_CACHE to /mnt/fast/cache before running tests."
memorix memory detail --topic-key tests/cache
```

Open a **new terminal** in the same repository and run the last command again. You should see `LAB_CACHE` and the saved path. Memorix remembers the instruction. It never sets the variable for you.

| When something changes | What to do |
| --- | --- |
| The cache moves | Repeat the store command with the same key and the new path. The record keeps its ID and advances one revision. |
| You forgot the key | Run `memorix search "test cache"` and inspect a result with `memorix memory detail --id 42`. Substitute its actual ID. |
| The rule expires | Run `memorix memory resolve --id 42 --status archived`. Writing to that key again restores the record and reports the restoration. |

<a id="clients"></a>
## Connect a coding agent

Pick one client. For example, preview WorkBuddy's global setup, apply it, then check the configuration.

```sh
memorix setup --agent workbuddy --global --dry-run
memorix setup --agent workbuddy --global
memorix doctor agents --agent workbuddy --scope global
```

Restart the client, approve the integration if prompted, and open the same checkout. Try this in a fresh conversation.

> Use Memorix to read the project memory with topic key `tests/cache`. Which environment variable do I need, and what is its value?

For another client, replace `workbuddy` with the corresponding setup name. Installation varies by host.

| Client | Setup name |
| --- | --- |
| Claude Code · Codex · GitHub Copilot · Cursor | `claude` · `codex` · `copilot` · `cursor` |
| WorkBuddy · CodeBuddy Code · Qwen Code · Gemini CLI | `workbuddy` · `codebuddy` · `qwen` · `gemini-cli` |
| Cline CLI · Devin Local · Windsurf · TRAE | `cline` · `devin` · `windsurf` · `trae` |
| OpenCode · Kiro · Antigravity · Grok Build | `opencode` · `kiro` · `antigravity` · `grok` |
| Pi · Oh My Pi · Hermes Agent · OpenClaw · DeepSeek Harness | `pi` · `omp` · `hermes` · `openclaw` · `dsh` |

[Client paths and tested coverage](docs/CLIENT_COMPATIBILITY.md) · [Plugins, hooks and skills](docs/INTEGRATIONS.md) · [Official MCP Registry](https://registry.modelcontextprotocol.io/?q=io.github.AVIDS2%2Fmemorix)

<details>
<summary>Manual MCP setup and project binding</summary>

For a host that accepts `mcpServers`, merge the following entry into its configuration. The client must be able to find `memorix` on its PATH.

```json
{
  "mcpServers": {
    "memorix": { "command": "memorix", "args": ["serve", "--mode", "lite"] }
  }
}
```

For a shared HTTP service, run `memorix background start` and follow the [setup guide](docs/SETUP.md). Pass the exact Git root to `memorix_session_start`. If a folder contains several repositories, Memorix asks you to choose one.

</details>

## What carries over

- **Decisions and exceptions.** Save a build command, a failed approach or a one-off machine setting. Use a topic key for facts that change in place.
- **Evidence and dates.** Search first, then fetch the source observation. Validity windows distinguish a current decision from an earlier one. [Memory API](docs/API_REFERENCE.md)
- **Reviewed experience.** Inspect the evidence behind a suggestion before reusing it. In the bundled `memcode` terminal agent, run `/memory review 7` with the relevant ID. [Memcode guide](docs/MEMCODE.md)

The CLI, MCP server and Memcode use the same memory service. SQLite holds the records. Search indexes can be rebuilt. Memcode is a Pi fork that connects through a memory extension. [Architecture](docs/ARCHITECTURE.md)

## Models and privacy

Run `memorix init --global` for optional model setup. Keep private keys in `~/.memorix/config.toml` and shared preferences in `memorix.toml` at the repository root. Check the source of each setting with `memorix config models`.

```toml
[agent]
thinking = "off"

[memory.llm]
thinking = "off"
```

Use `/thinking` in Memcode to see levels supported by the current model. For one launch, try `memcode --thinking high`. A provider may require reasoning. [Model support and migration](docs/CONFIGURATION.md#thinking-levels)

Memorix stores data locally by default. A connected agent can send retrieved text to its model. Optional remote model calls and sync can also send data off the machine. Keep secrets out of memories and shared settings.

<a id="benchmarks"></a>
## What it costs locally

![Median hook latency dropped from 351.73 to 78.66 ms with the local service. A brief used about 165 tokens versus 10,267 for all 150 records.](assets/benchmark-local.png)

One offline Windows x64 run of v2.4.0 on Node 24.11.0. The left panel measures 10 hook launches per mode. The right compares a single query brief against the full 150-record fixture, estimated at four characters per token. These measurements cover local overhead and context size. They do not measure coding accuracy or compare other products.

Reproduce from a source checkout with `npm ci`, `npm run build` and `npm run benchmark:suite`. [Method and limits](docs/BENCHMARKS.md) · [Raw results](docs/benchmarks/2.4.0.json)

## Explore further

[Git history](docs/GIT_MEMORY.md) · [Docker compose](docs/DOCKER.md) · [Troubleshooting](docs/AGENT_OPERATOR_PLAYBOOK.md) · [Contributing](docs/DEVELOPMENT.md) · [Changelog](CHANGELOG.md) · [Apache 2.0](LICENSE)

[omarchy-memorix](https://github.com/mbot11/omarchy-memorix) adds a read-only memory widget to Omarchy. Thanks to [Pi](https://github.com/earendil-works/pi) and the MCP community.

<details>
<summary>Project activity</summary>

<a href="https://mcptoplist.com/server/io.github.AVIDS2%2Fmemorix"><img src="https://mcptoplist.com/badge/io.github.AVIDS2%2Fmemorix.svg" alt="MCP Toplist"></a>

<a href="https://github.com/AVIDS2/memorix/stargazers">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://mem.rglens.com/metrics/star-history-dark.svg">
    <img src="https://mem.rglens.com/metrics/star-history-light.svg" alt="GitHub star history" width="100%">
  </picture>
</a>
</details>
