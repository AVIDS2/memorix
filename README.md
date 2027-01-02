<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme-hero-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme-hero.svg">
    <img src="assets/readme-hero.svg" alt="Memorix — Local-first temporal memory kernel for AI coding agents" width="100%">
  </picture>
</p>

<h1 align="center">Memorix</h1>

<p align="center">
  <strong>Switch coding agents without losing project context.</strong><br>
  Save a decision in Claude Code. Find it in Codex or WorkBuddy. Your memory stays local by default.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/memorix"><img src="https://img.shields.io/npm/v/memorix.svg?style=for-the-badge&logo=npm&color=cb3837" height="24" alt="npm"></a>
  <a href="https://www.npmjs.com/package/memorix"><img src="https://img.shields.io/npm/dm/memorix.svg?style=for-the-badge&logo=npm&label=downloads&color=7c3aed" height="24" alt="monthly downloads"></a>
  <a href="https://github.com/AVIDS2/memorix/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/AVIDS2/memorix/ci.yml?style=for-the-badge&label=CI&logo=github" height="24" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-2563eb?style=for-the-badge" height="24" alt="license"></a>
  <a href="https://github.com/AVIDS2/memorix"><img src="https://img.shields.io/github/stars/AVIDS2/memorix?style=for-the-badge&logo=github&color=facc15" height="24" alt="stars"></a>
</p>

<p align="center">
  <a href="https://registry.modelcontextprotocol.io/?q=io.github.AVIDS2%2Fmemorix"><img src="assets/tags/link-registry.svg" height="22" alt="Official MCP Registry" title="View the official MCP Registry entry"></a>
  <a href="https://glama.ai/mcp/servers/AVIDS2/memorix"><img src="assets/tags/link-glama.svg" height="22" alt="Glama tool definition quality score" title="Inspect the MCP tools and their descriptions on Glama"></a>
  <a href="https://context7.com/avids2/memorix"><img src="assets/tags/link-context7.svg" height="22" alt="Context7 documentation" title="Look up Memorix documentation on Context7"></a>
  <a href="https://mcptoplist.com/server/io.github.AVIDS2%2Fmemorix"><img src="https://mcptoplist.com/badge/io.github.AVIDS2%2Fmemorix.svg" alt="View Memorix on MCP Toplist" height="22" title="Live popularity and activity ranking"></a>
</p>

<p align="center">
  <a href="https://mem.rglens.com">Site</a> &middot;
  <a href="README.zh-CN.md">中文文档</a> &middot;
  <a href="#works-with-your-agent">Agents</a> &middot;
  <a href="#install">Install</a> &middot;
  <a href="#quick-start">Quick Start</a> &middot;
  <a href="#benchmarks">Benchmarks</a> &middot;
  <a href="#architecture">Architecture</a> &middot;
  <a href="#memory-model">Memory</a> &middot;
  <a href="#memcode-bundled-terminal-agent">memcode</a> &middot;
  <a href="ACTIVE_WORK.md">Active Work</a> &middot;
  <a href="#docs">Docs</a>
</p>

---

<h2 id="what-memorix-is"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-overview.svg"><img src="assets/tags/section-overview.svg" alt="Memorix Overview" height="32" /></picture></h2>

A teammate fixed the build last Friday. Today a different agent suggests the same fix that failed twice. Memorix lets it look up the failed attempts, the decision you kept, and the commit that explains it. Git identifies the project. SQLite keeps the records on your machine.

**[New in 2.7.2](CHANGELOG.md#272---2027-01-02)** · [Shared local service](docs/STDIO_MEMORY.md#optional-local-sharing) · [Embodied memory preview](#visual-replay) · [Everyday notebooks](docs/COMPANION.md#try-a-local-notebook) · [WorkBuddy and Qwen Code](#quick-start) · [Model settings and thinking levels](#configuration) · [Project selection and topic restoration](#memory-model)

**Keep finding older notes as your notebook grows.** The assistant ranks across more than 512 active notes. Multiple editors can share a local service that unloads idle models. Check usage with `memorix resources`. [Upgrading semantic search](docs/SETUP.md#smaller-install)

<h2 id="works-with-your-agent"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-agents.svg"><img src="assets/tags/section-agents.svg" alt="Works with every agent" height="32" /></picture></h2>

**MCP** lets an assistant read and write memory. **Hooks** can capture events automatically. Choose from 21 coding tools, the bundled Memcode agent or a generic MCP client.

<table>
<tr>
<td align="center" valign="top" width="16.6%">
<a href="https://claude.com/product/claude-code"><img src="https://github.com/anthropics.png?size=120" alt="Claude Code" width="46" height="46"></a><br>
<strong>Claude Code</strong><br>
<sub>plugin + MCP + hooks + skills</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://github.com/openai/codex"><img src="https://github.com/openai.png?size=120" alt="Codex CLI" width="46" height="46"></a><br>
<strong>Codex CLI</strong><br>
<sub>plugin + MCP + hooks + AGENTS.md</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://github.com/features/copilot"><img src="https://github.githubassets.com/images/modules/site/copilot/copilot.png" alt="GitHub Copilot CLI" width="46" height="46"></a><br>
<strong>Copilot CLI</strong><br>
<sub>plugin + MCP + hooks + skills</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://cursor.com"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/agents/cursor-dark.svg"><img src="assets/agents/cursor-light.svg" alt="Cursor" width="46" height="46"></picture></a><br>
<strong>Cursor</strong><br>
<sub>MCP + rules + skills</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://windsurf.com"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/agents/windsurf-dark.svg"><img src="assets/agents/windsurf-light.svg" alt="Windsurf" width="46" height="46"></picture></a><br>
<strong>Windsurf</strong><br>
<sub>MCP + rules + hooks</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://github.com/google-gemini/gemini-cli"><img src="https://github.com/google-gemini.png?size=120" alt="Gemini CLI" width="46" height="46"></a><br>
<strong>Gemini CLI</strong><br>
<sub>extension + MCP + hooks + skills</sub>
</td>
</tr>
<tr>
<td align="center" valign="top" width="16.6%">
<a href="https://antigravity.google"><img src="https://antigravity.google/assets/image/antigravity-logo.png" alt="Antigravity" width="46" height="46"></a><br>
<strong>Antigravity</strong><br>
<sub>plugin + MCP + hooks + skills</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://opencode.ai"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/agents/opencode-dark.svg"><img src="assets/agents/opencode-light.svg" alt="OpenCode" width="46" height="46"></picture></a><br>
<strong>OpenCode</strong><br>
<sub>local plugin + MCP + skills</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://pi.dev"><img src="https://pi.dev/favicon.svg" alt="pi coding agent" width="46" height="46"></a><br>
<strong>pi coding agent</strong><br>
<sub>package + extension + MCP</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://kiro.dev"><img src="https://kiro.dev/icon.svg" alt="Kiro" width="46" height="46"></a><br>
<strong>Kiro</strong><br>
<sub>MCP + steering + hooks</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://www.trae.ai"><img src="https://github.com/Trae-AI.png?size=120" alt="Trae" width="46" height="46"></a><br>
<strong>Trae</strong><br>
<sub>MCP + project rules</sub>
</td>
<td align="center" valign="top" width="16.6%">
<img src="assets/logo.png" alt="memcode" width="46" height="46"><br>
<strong>memcode</strong><br>
<sub>bundled terminal agent</sub>
</td>
</tr>
<tr>
<td align="center" valign="top" width="16.6%">
<a href="https://docs.openclaw.ai"><img src="https://raw.githubusercontent.com/openclaw/openclaw/main/ui/public/favicon-still.svg" alt="OpenClaw" width="46" height="46"></a><br>
<strong>OpenClaw</strong><br>
<sub>bundle + MCP + async hooks</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://hermes-agent.nousresearch.com"><img src="https://hermes-agent.nousresearch.com/icon.png" alt="Hermes Agent" width="46" height="46"></a><br>
<strong>Hermes Agent</strong><br>
<sub>plugin + MCP + hooks + skills</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://omp.sh"><img src="https://omp.sh/favicon.png" alt="Oh-my-Pi" width="46" height="46"></a><br>
<strong>Oh-my-Pi</strong><br>
<sub>package + MCP + async hooks</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://github.com/deepseek-ai.png?size=120" alt="DeepSeek Harness" width="46" height="46"></a><br>
<strong>DeepSeek Harness</strong><br>
<sub>MCP patch + AGENTS.md + skills</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://github.com/xai-org/grok-build"><picture><source media="(prefers-color-scheme: dark)" srcset="https://media.x.ai/v1/website/spacexai-symbol-white-transparent-0c31957f.png"><img src="https://media.x.ai/v1/website/spacexai-symbol-black-transparent-6435cf42.png" alt="Grok Build" width="46" height="46"></picture></a><br>
<strong>Grok Build</strong><br>
<sub>native hooks + AGENTS.md</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://www.workbuddy.cn/"><img src="assets/agents/workbuddy.svg" alt="WorkBuddy" width="46" height="46"></a><br>
<strong>WorkBuddy</strong><br>
<sub>MCP + project guidance</sub>
</td>
</tr>
<tr>
<td align="center" valign="top" width="16.6%">
<a href="https://www.codebuddy.cn/docs/cli/"><img src="assets/agents/codebuddy.svg" alt="CodeBuddy Code" width="46" height="46"></a><br>
<strong>CodeBuddy Code</strong><br>
<sub>plugin + MCP + hooks + skills</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://github.com/QwenLM/qwen-code"><img src="assets/agents/qwen.svg" alt="Qwen Code" width="46" height="46"></a><br>
<strong>Qwen Code</strong><br>
<sub>MCP + hooks + QWEN.md</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://github.com/cline/cline"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/agents/cline-dark.svg"><img src="assets/agents/cline-light.svg" alt="Cline CLI" width="46" height="46"></picture></a><br>
<strong>Cline CLI</strong><br>
<sub>user MCP config</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://docs.devin.ai/desktop/devin-local/customizations"><img src="assets/agents/devin.png" alt="Devin Local" width="46" height="46"></a><br>
<strong>Devin Local</strong><br>
<sub>project or user MCP</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://modelcontextprotocol.io"><img src="https://github.com/modelcontextprotocol.png?size=120" alt="Any MCP Client" width="46" height="46"></a><br>
<strong>Any MCP Client</strong><br>
<sub>stdio / HTTP</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="docs/CLIENT_COMPATIBILITY.md"><img src="https://github.githubassets.com/images/icons/emoji/unicode/1f4d6.png" alt="Setup guide" width="46" height="46"></a><br>
<strong><a href="docs/CLIENT_COMPATIBILITY.md">Setup guide</a></strong><br>
<sub>paths + checks</sub>
</td>
</tr>
</table>

<p align="center">
  <sub>Full support matrix and generated file details: <a href="docs/INTEGRATIONS.md">docs/INTEGRATIONS.md</a></sub>
</p>

<h2 id="install"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-install.svg"><img src="assets/tags/section-install.svg" alt="Install" height="32" /></picture></h2>

Use **Node.js 22.19.0 or later**. For coding agents, open a Git repository. Local storage and search work without a model key.

```sh
npm install -g memorix
memorix doctor verify
```

**What did that check?** Memorix saves a sample in a temporary project, starts a fresh process, finds the note and reads it back. It cleans up afterward. The next step checks your assistant.

**Just want a notebook?** Run `memorix assistant --profile work` in any folder. No Git repository or agent setup required. [Try a meeting update](docs/COMPANION.md#try-a-local-notebook)

**Upgrading from before 2.6.1?** If your project `.env` sets `MEMORIX_SYNC_*` or `MEMORIX_RERANK_CANDIDATE_LIMIT`, move those settings to your shell or `~/.memorix/.env` first. [Upgrade and recovery](docs/SETUP.md#upgrade-and-recovery)

[Smaller install](docs/SETUP.md#smaller-install) · [Memory and disk usage](docs/STDIO_MEMORY.md#resource-controls) · [Choose your agent](docs/SETUP.md#agent-setup-commands) · [Manual MCP setup](docs/SETUP.md#4-manual-mcp-client-setup)

<h2 id="quick-start"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-quick-start.svg"><img src="assets/tags/section-quick-start.svg" alt="Quick Start" height="32" /></picture></h2>

### 1. Connect one assistant

Try WorkBuddy in one trusted repository. Preview the change, add the memory tools, then check the entry. This leaves your instructions and hooks alone.

```sh
memorix setup --agent workbuddy --mcp-only --mcp stdio --dry-run
memorix setup --agent workbuddy --mcp-only --mcp stdio
memorix doctor agents --agent workbuddy --scope project
```

Restart WorkBuddy and approve the server if prompted. This adds an entry to `.workbuddy/mcp.json`. For CodeBuddy Code use `codebuddy`. To disconnect, run the setup command again with `--remove`. [How removal works](docs/SETUP.md#try-one-agent)

### 2. Save one project setting

Store the cache location under a stable key. This saves a note without reading or changing the environment variable.

```sh
memorix memory store --topic-key env/LAB_CACHE --title "Cache" --text "LAB_CACHE=/mnt/fast/cache"
```

### 3. Pick it up in a new session

Open a second terminal in the same repository. Check the note by name, or search its text if you forgot the key.

```sh
memorix memory detail --topic-key env/LAB_CACHE
memorix search "Cache"
```

Try the same lookup in a new WorkBuddy chat or another connected assistant.

> Use Memorix to look up `env/LAB_CACHE` in this project. Which directory should I use for tests?

The answer should include `/mnt/fast/cache`. If the path changes, run the store command again with the same key and the new value. [Topic history and visibility](docs/API_REFERENCE.md#saved-project-topics)

Using another client? [Find its config file and verification steps](docs/CLIENT_COMPATIBILITY.md). Use `codebuddy` for the CodeBuddy Code plugin and `workbuddy` for the WorkBuddy desktop app.

<a id="capabilities"></a>

### What carries across sessions?

| When you need to… | What to use |
| --- | --- |
| Remember a machine-specific setting | Keep a [local note](docs/LOCAL_CONTEXT_AND_REPAIRS.md#share-one-connection-note-across-selected-checkouts) and grant access only to the checkouts that need it. |
| Avoid repeating a failed fix | Memcode can surface a [verified repair](docs/LOCAL_CONTEXT_AND_REPAIRS.md#a-passing-run-has-a-scope) when the same test suite fails again. |
| Work on two machines | [Sync selected projects](docs/CONFIGURATION.md#optional-store-sync) with a relay you control. Add `--pull-only` for a device that should only receive updates. |
| Undo a mistaken topic update | Inspect [previous versions](docs/API_REFERENCE.md#topic-history) and restore the right one as a new revision. |
| Check why a workaround exists | Follow a memory back to its source, related commits and code symbols. |
| Decide if old advice still applies | Check the current decision or look up the rule that was valid on a particular date. |
| Resume a task in another assistant | Ask for a short task brief, then open the original records you need. |
| Share lessons with a team | Review the evidence, choose a scope and export a readable Markdown view. |

**What if the meeting moves?** In `memorix assistant --profile work`, enter one line at a time.

```text
Our design review room is Maple.
Our design review time is Tuesday at 10 am.
Correction, our design review room is Cedar.
/exit
```

Open the same profile again and ask `What time and room for the design review?` You should see Cedar and Tuesday at 10 am. Use `/list` to inspect notes or `/forget 1` to withdraw note 1. Choose `--profile home` for a separate notebook.

The CLI returns matching notes. To use them in a chat app, enable `everyday: true` in the [Companion SDK](docs/COMPANION.md#integrate-everyday-memory) for each consenting user in a separate workspace. Automatic notes expire after 30 days by default. Start with `Remember` to keep a note until you withdraw it.

[Browse the full capability and command reference](docs/API_REFERENCE.md#capability-guide) · [All 2.7.2 changes](CHANGELOG.md#272---2027-01-02)

<h3 id="visual-replay">Embodied memory · experimental preview</h3>

Could an assistant recognize the same shelf after the lighting changes? Replay four cases with synthetic fingerprints and a temporary database. See when it retrieves an observation, asks for a fresh check or stays silent. No hardware, Python or model key required.

```sh
npx --yes --package=memorix@2.7.2 memorix-replay-demo
```

A separate offline test used 95 archived windows. Under the same thumbnail tone change, correct matches rose **from 37 to 94**. With shadow, noise and a tone change together, 61 matched. Approximate matches only suggest what to review.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/visual-replay-dark.svg">
  <img src="assets/visual-replay.svg" alt="Correct matches out of 95 windows under changes in lighting and noise" width="100%">
</picture>

[Replay guide and limitations](docs/REPLAY.md) · [Agent client checks](docs/AGENT_CLIENT_ACCEPTANCE.md)

<h3 id="benchmarks">Local benchmarks</h3>

Median CLI hook latency fell from **351.73 ms** on cold starts to **78.66 ms** with the resident service. Both paths ran on one Windows x64 machine with Node.js 24.11.0.

<p align="center">
  <a href="docs/BENCHMARKS.md">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="assets/readme-benchmarks-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="assets/readme-benchmarks.svg">
      <img src="assets/readme-benchmarks.svg" alt="Hook latency, context size, search percentiles and recall in 30 decision pairs. See the linked benchmark report for data." width="100%">
    </picture>
  </a>
</p>

**Figure 1 · Local tests of Memorix 2.4.0.** **a**, Bars show medians and whiskers span the minimum and maximum of ten runs. **b**, Each query type ran 100 times over 1,000 records. Lines connect matching percentiles. **c**, Estimated tokens for all 150 notes and one query brief, using four characters per token. **d**, Each cell counts queries that returned the indicated type of decision. The same 30 pairs were queried for the current state and for 1 March 2026.

These results describe local overhead and retrieval on this fixture. They do not measure coding success or rank competing products.

[Method and limitations](docs/BENCHMARKS.md) · [Raw JSON](docs/benchmarks/2.4.0.json) · [Chart source](scripts/plot-readme-benchmark.py)

<h3 id="architecture">Architecture at a Glance</h3>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme-architecture-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme-architecture.svg">
    <img src="assets/readme-architecture.svg" alt="Memory writes and retrieval, from project selection to agent context" width="100%">
  </picture>
</p>

**Figure 2 · How project memory travels.** **a**, The memory service stores records in SQLite. The dashed arrow shows background index updates. **b**, Search checks which records are visible and valid at the requested time before assembling a brief. [Architecture](docs/ARCHITECTURE.md) · [Module boundaries](ARCHITECTURE_CHARTER.md)

<h2 id="memory-model"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-memory-model.svg"><img src="assets/tags/section-memory-model.svg" alt="Memory Model" height="32" /></picture></h2>

**Project selection.** Pass the Git root to `memorix_session_start`. If the parent folder contains several repositories, 2.4.0 lists the candidates and asks you to choose. If there is just one, the response names it.

**Topic updates.** Writing to the same `topicKey` updates the record and increments its revision. Writing to an archived key brings the record back. Look for `restored from archived` in the receipt or `restoredFrom` in CLI JSON and SDK results. To keep the archived record separate, use a new key.

| Layer | Stores | Best for |
| --- | --- | --- |
| **Observation Memory** | Facts, gotchas, fixes, implementation notes with Bi-Temporal validity (`validFrom` / `validUntil` / `supersededBy`) | *"How does this work right now?"* |
| **Reasoning Memory** | Design rationale, alternatives, constraints, trade-offs, risks | *"Why did we choose this?"* |
| **Git Memory** | Commit-derived engineering facts | *"What changed and where?"* |
| **Code Memory** | Files, TS/JS symbols, import edges, memory-to-code freshness | *"Which live code should I inspect first?"* |
| **Curated Long-Term Memory** | Reviewed episodic, semantic, or procedural anchors with evidence provenance | *"What durable rule or lesson applies next time?"* |

Use `asOf` for a historical lookup. By default, retrieval filters expired and superseded decisions. Background reflection groups repeated observations into candidates that retain their sources. Review a candidate before sharing it across projects.

For a short task brief, run `memorix context "release checks"`. Use `memorix resume "release checks"` to pick up recent work. [Memory API and visibility](docs/API_REFERENCE.md)

<h2 id="memcode-bundled-terminal-agent"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-memcode.svg"><img src="assets/tags/section-memcode.svg" alt="memcode" height="32" /></picture></h2>

Memcode is the bundled terminal agent. It runs a single Pi fork and connects to Memorix through a memory extension. You can use it alongside your MCP clients without installing a second Pi CLI. Use `/memory` to inspect the extension or `/memory review 7` to review the evidence behind record 7.

```bash
memorix          # interactive terminals open built-in memcode
memcode          # direct command
memcode --memory-mode manual  # use /memory commands without automatic recall or capture
memcode -p "summarize this repo"
```

See [docs/MEMCODE.md](docs/MEMCODE.md) for the full memcode guide.

**Keep a personal notebook.** In a trusted checkout, run `/memory local auto on` in Memcode’s automatic mode. Say “My Atlas exports always go to /media/east.” Ask where they go in a new chat in that checkout. Use `/memory local auto off` to pause or `/memory local list` to review. Notes are plain text. Keep passwords in a password manager. [Access and deletion](docs/LOCAL_CONTEXT_AND_REPAIRS.md) · [Four memory modes](docs/MEMCODE.md#automatic-memory-modes)

<h2 id="configuration"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-configuration.svg"><img src="assets/tags/section-configuration.svg" alt="Configuration" height="32" /></picture></h2>

Run `memorix init --defaults` to create `~/.memorix/config.toml` without changing an existing file. For an interactive setup, use `memorix init --global`. Keep keys in your private configuration or shell. Recalled text can reach the assistant’s model.

**When should memory appear?** [Supported prompt hooks](docs/CONFIGURATION.md#automatic-prompt-recall) in `auto` mode offer one relevant hint and stay quiet on weak or ambiguous matches. MCP-only setup leaves lookup to the assistant. [Version 2.7.0](docs/SETUP.md#quiet-recall-in-a-new-installation) enables this for a fresh supported global setup. Personal notes require separate permission.

**Thinking levels.** Memcode and background memory processing each default to `off`. Choose `off`, `minimal`, `low`, `medium`, `high` or `xhigh` separately. Edit the existing sections in your user file.

```toml
[agent]
thinking = "off"

[memory.llm]
thinking = "off"
```

In Memcode, `/thinking` lists the levels your model supports. Use `memcode --thinking high` for one launch. Restored sessions and saved Memcode preferences take priority over the TOML default. Models that require reasoning may use the lowest supported level. [Provider behavior](docs/CONFIGURATION.md#thinking-levels)

Run `memorix config models` to see which settings are active. [Preview an environment variable migration](docs/CONFIGURATION.md#moving-model-settings-into-one-file) · [Provider settings](docs/CONFIGURATION.md) · [Hopscotch](docs/CONFIGURATION.md#hopscotch-memory-preset) · [TrustedRouter](docs/CONFIGURATION.md#trustedrouter-memory-preset) · [Xindu](docs/CONFIGURATION.md#xindu-memory-preset)

<h2 id="runtime-modes"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-runtime.svg"><img src="assets/tags/section-runtime.svg" alt="Runtime Modes" height="32" /></picture></h2>

| Goal | Command |
| --- | --- |
| Expose compact stdio MCP (`micro`, 8 tools) | `memorix serve` |
| Run shared HTTP MCP + Dashboard + Hook IPC + Sleep-Time worker | `memorix background start` |
| Debug HTTP MCP in the foreground | `memorix serve-http --port 3211` |
| Open interactive terminal control plane | `memorix workbench` |
| Launch built-in terminal Coding Agent (`memcode`) | `memorix` or `memcode` |

Manual stdio and `--mcp-only --mcp stdio` use `micro` (8 tools). Standard generated stdio entries use `lite` (21 tools). [Compare runtimes](docs/SETUP.md#3-choose-your-runtime) · [CLI and Markdown export](docs/API_REFERENCE.md#cli-recipes) · [Media](docs/API_REFERENCE.md#memorix-media) · [Uninstall](docs/SETUP.md#8-uninstall)

<h2 id="docker"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-docker.svg"><img src="assets/tags/section-docker.svg" alt="Docker" height="32" /></picture></h2>

Docker is an optional VPS/hosted HTTP deployment path (not required for local development or stdio MCP):

```bash
docker compose up --build -d
```

Endpoints: Dashboard `http://localhost:3211` · MCP `http://localhost:3211/mcp` · Health `http://localhost:3211/health`. Ensure the container can access repository paths passed via `projectRoot`.

<h2 id="sdk"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-sdk.svg"><img src="assets/tags/section-sdk.svg" alt="SDK" height="32" /></picture></h2>

```ts
import { createMemoryClient } from 'memorix/sdk';

const client = await createMemoryClient({ projectRoot: process.cwd() });
try {
  console.log(await client.search({ query: 'LAB_CACHE' }));
} finally {
  await client.close();
}
```

[Store, query and close a client](docs/API_REFERENCE.md#typescript-sdk)

<h2 id="docs"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-docs.svg"><img src="assets/tags/section-docs.svg" alt="Docs" height="32" /></picture></h2>

| Guide | When to read |
| --- | --- |
| [Docs Map](docs/README.md) | Shortest route to the right reference |
| [Setup Guide](docs/SETUP.md) | Installing, `memorix setup`, stdio vs HTTP |
| [Client compatibility](docs/CLIENT_COMPATIBILITY.md) | File paths, setup checks and desktop approvals |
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

**Try the handoff locally from this checkout.** After `npm ci` and `npm run build`, run `npm run test:memcode-memory`. It creates a temporary project, corrects a decision through the CLI, and checks what the Memcode fork sends to a loopback model. No model key is required. [How corrections work](docs/MEMCODE.md#correcting-a-delivered-observation) · [What the tests measure](docs/BENCHMARKS.md#engineering-experience-protocol)

```bash
git clone https://github.com/AVIDS2/memorix.git
cd memorix
npm install
npm run build
npm run lint
npm test
```

## Community

Community integrations built on Memorix:

- [omarchy-memorix](https://github.com/mbot11/omarchy-memorix) — a native [Omarchy](https://omarchy.org) shell bar widget: pool stats, live global search, per-project breakdown, recent memories, and a workbench launcher. Read-only over `~/.memorix/data`; no daemons, no telemetry.

- [DSH Memorix Panel](https://github.com/biubiu23333333/dsh-memorix-panel) lets you browse, create, archive and restore memories in the DSH web interface.

[Registry listings and how to read the badges](docs/ECOSYSTEM.md) · Built something on top of Memorix? Open a PR to list it here.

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
