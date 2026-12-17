<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme-hero-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme-hero.svg">
    <img src="assets/readme-hero.svg" alt="Memorix — 面向 AI Coding Agent 的本地优先时序记忆内核" width="760">
  </picture>
</p>

<h1 align="center">Memorix</h1>

<p align="center">
  <strong>面向 AI Coding Agent 的本地优先、代码证据驱动的时序记忆内核。</strong><br>
  让 Claude Code、Codex、CodeBuddy Code、Cursor、Windsurf、Copilot、Gemini CLI、OpenCode、Grok Build、OpenClaw、Hermes Agent、Oh-my-Pi、Pi、Kiro、Antigravity、Trae、DeepSeek Harness、WorkBuddy 和任何 MCP 客户端共用同一套项目记忆。
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/memorix"><img src="https://img.shields.io/npm/v/memorix.svg?style=for-the-badge&logo=npm&color=cb3837" alt="npm"></a>
  <a href="https://www.npmjs.com/package/memorix"><img src="https://img.shields.io/npm/dm/memorix.svg?style=for-the-badge&logo=npm&label=monthly%20downloads&color=7c3aed" alt="monthly downloads"></a>
  <a href="https://github.com/AVIDS2/memorix/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/AVIDS2/memorix/ci.yml?style=for-the-badge&label=CI&logo=github" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-2563eb?style=for-the-badge" alt="license"></a>
  <a href="https://github.com/AVIDS2/memorix"><img src="https://img.shields.io/github/stars/AVIDS2/memorix?style=for-the-badge&logo=github&color=facc15" alt="stars"></a>
</p>

<p align="center">
  <a href="https://registry.modelcontextprotocol.io/?q=io.github.AVIDS2%2Fmemorix">已收录至官方 MCP Registry</a>
  &nbsp;&middot;&nbsp;
  <a href="https://mcptoplist.com/server/io.github.AVIDS2%2Fmemorix"><img src="https://mcptoplist.com/badge/io.github.AVIDS2%2Fmemorix.svg" alt="在 MCP Toplist 查看 Memorix" height="20"></a>
</p>

<p align="center">
  <a href="https://mem.rglens.com">官网</a> &middot;
  <a href="README.md">English</a> &middot;
  <a href="#系统架构">系统架构</a> &middot;
  <a href="#安装">安装</a> &middot;
  <a href="#支持你的-agent">Agents</a> &middot;
  <a href="#快速开始">快速开始</a> &middot;
  <a href="#记忆模型">记忆模型</a> &middot;
  <a href="#memcode内置终端-agent">memcode</a> &middot;
  <a href="ACTIVE_WORK.md">当前工作</a> &middot;
  <a href="#文档">文档</a>
</p>

---

> 维护者当前工作状态和公开边界统一记录在 [ACTIVE_WORK.md](ACTIVE_WORK.md)。

<h2 id="memorix-是什么"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-overview.svg"><img src="assets/tags/section-overview.svg" alt="Memorix 概览" height="32" /></picture></h2>

Memorix 让不同的编程助手在同一个项目里共享决策、失败尝试和修复经验。记录保存在本地 SQLite 中，Git 仓库用于识别项目。你可以选择哪些记忆允许共享。

**按名字记住项目约定。** 例如，你希望这个项目的缓存始终放在专用数据盘。在 Git 仓库里写一次，换个终端或换个助手，仍能用同一个名字直接取回。

```sh
memorix memory store --topic-key env/LAB_CACHE --text "这个项目的 LAB_CACHE 使用专用数据盘"
memorix memory detail --topic-key env/LAB_CACHE
```

修改第一条命令里的文字再运行，就能更新同一条记录。MCP 客户端可调用 `memorix_detail`，参数为 `{"topicKey":"env/LAB_CACHE"}`。命令只保存你写的文字，不读取或修改系统环境变量。默认对有权访问该项目记忆的成员可见，请把密码和令牌保存在密钥管理器里。[可见范围、修订与停用](docs/API_REFERENCE.md#saved-project-topics)

用 `memcode --memory-mode manual` 启动后，可以按需读写这些记录，同时关闭自动召回和采集。[四种记忆模式对照](docs/MEMCODE.md#automatic-memory-modes)

例如，同事用 Claude Code 找到了 Windows 构建失败的临时解决办法。你在 Codex 里接手同一项目时，可以查到这个办法和出处。等上游修复了问题，给旧建议标记一次纠正，MemCode 就会停止自动推荐它。

**从源码体验一次交接。** 在仓库根目录执行 `npm ci` 和 `npm run build` 后，运行 `npm run test:memcode-memory`。脚本创建临时项目，通过 CLI 纠正一条决策，再检查Memcode 发给本机模拟模型的内容，无需模型密钥。[纠正机制](docs/MEMCODE.md#correcting-a-delivered-observation) · [评测方法](docs/BENCHMARKS.md#engineering-experience-protocol) · [后续规划](plan/07-verified-engineering-experience.md)

<h3 id="系统架构">系统架构一览</h3>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme-architecture-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme-architecture.svg">
    <img src="assets/readme-architecture.svg" alt="Memorix v2.0 架构全景图" width="100%">
  </picture>
</p>

<h3 id="实测性能">实测性能基准（100% 离线可复现）</h3>

<p align="center">
  <a href="docs/BENCHMARKS.md">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="assets/readme-benchmarks-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="assets/readme-benchmarks.svg">
      <img src="assets/readme-benchmarks.svg" alt="Memorix v2.0 实测基准数据" width="100%">
    </picture>
  </a>
</p>

<p align="center">
  <sub>使用 <code>npm run benchmark:suite</code> 即可在本地一键复现。完整指标与测试方法见 <a href="docs/BENCHMARKS.md">docs/BENCHMARKS.md</a>。</sub>
</p>

### Memorix v2.0 核心代差能力

| 核心支柱 | 解决什么痛点 | 实现机制 |
| --- | --- | --- |
| **原生 MCP v2 内核** | 告别 v1↔v2 内存套娃桥接与臃肿工具列表导致的大模型选型混乱 | 直连 `@modelcontextprotocol/server` v2（通过 `MCP 2026 Core` 一致性校验），提供极简 `micro`（8 工具）与 `lite`（21 工具）profile |
| **Bi-Temporal 双时态失效链** | 代码演进飞快，半年前的过期结论直接注入只会“毒害”当前任务 | 每条记忆持久化 `validFrom` / `validUntil` / `supersededBy`；`RetrievalFacade` 默认过滤已过期/被取代事实，并支持 `asOf` 时间旅行回溯 |
| **Sleep-Time 后台睡眠反思** | 复杂的去重、聚簇和长期提炼绝不该阻塞前台编码热路径 | 后台持久化 `sleep-reflection` 任务在闲时自动聚簇高频模式生成带证据溯源的长期记忆候选，并幂等标记过时证据卡 |
| **透明可审查 Markdown 投影** | 工程师更信任能直接阅读、Git Diff 和用 Obsidian 浏览的记忆 | `memorix memory project-md` 生成确定性 Markdown 目录树，自带 YAML frontmatter、双时态表、证据溯源与双向 `[[wikilinks]]` |
| **本地常驻 IPC Hook 通道** | 每次工具调用都冷启动重型运行时会拖慢 IDE 和终端响应 | 仅 **10.7 KB** 的轻量 Hook 入口通过 Windows Named Pipe / POSIX Unix Socket 直连常驻守护进程，跳过 7.7 MB 冷启动；未启动时零 stdin 丢失回退 |
| **SQLite 权威库 + 可重建视图** | 彻底本地优先、零厂商锁定、不怕索引损坏 | SQLite 为唯一真相（ACID Outbox + `SQLITE_BUSY` 自动重试）；Orama、SQLite FTS5、LanceDB、CodeGraph 均作为可安全重建的衍生视图 |

### 为什么开发者选择 Memorix

| 常见痛点 | Memorix 提供的解法 |
| --- | --- |
| 新开的对话忘了上一轮刚查出来的结论 | 有预算的 Memory Autopilot 任务简报、会话摘要、时间线与按需展开 |
| 不同编程工具各记各的、形成信息孤岛 | 通过 MCP、常驻 Hooks、CLI、SDK 与内置 `memcode` 共享同一本地记忆池 |
| 旧方案早就被改掉了，Agent 还照旧思路写代码 | 双时态失效窗口（`validUntil` / `supersededBy`）与 CodeGraph 代码新鲜度核验 |
| Git 记录了 diff，但 Agent 很难检索工程意图 | Git Memory 提取 commit 工程事实；Reasoning Memory 留存决策依据与权衡 |
| 黑盒向量库看不见、改不了、不敢信 | `memorix workbench` 终端台、本地 Web Dashboard 与可审查 `project-md` Markdown 视图 |
| 多 Agent 并行开发容易改乱文件与上下文 | `memorix orchestrate` 协调隔离 worktree、文件锁、交接与验证门禁 |

<h3 id="能力矩阵">能力矩阵</h3>

| 能力 | 作用 | 入口 |
| --- | --- | --- |
| **Memory Autopilot** | 按任务类型（bugfix / feature / release / onboarding / refactor）生成紧凑 Workset，附起步文件、当前事实、风险提示与紧凑 JSON 回执 | `memorix context "..." --brief-json`、`memorix resume "..."`、`memorix_project_context` |
| **Observation 与双时态记忆** | 当前 Git 项目内可检索的事实、修复、坑点与决策，完整记录 `validFrom` / `validUntil` / `supersededBy` | `memorix memory`、MCP memory tools |
| **受管理的长期记忆** | 有来源证据、可审核的情景/语义/程序记忆；仅显式标记的 `user + portable` 条目可跨本机项目复用 | `memorix memory long-term` |
| **Sleep-Time 后台反思** | 非破坏、100% 幂等的闲时记忆整理：自动沉淀重复模式为长期记忆候选并标记过期/被取代证据 | `memorix background start` 自动驱动 |
| **透明可审查 Markdown 投影** | 按隐私边界导出确定性 Markdown 目录树（`INDEX.md`、`entities/`、`observations/`、`long-term/`），支持增量跳过与保护用户手写笔记 | `memorix memory project-md [--out <dir>] [--dry-run]` |
| **Code Memory 与 Git Memory** | 本地代码快照、TS/JS 符号图谱、记忆到代码新鲜度检查，以及从 commit 提炼工程事实 | `memorix codegraph`、`memorix ingest commit`、git hook |
| **Reasoning 与知识工作区** | 架构权衡与决策依据、有审核门槛的 Claim、Markdown 知识页与规范化项目工作流 | `memorix reasoning`、`memorix knowledge` |
| **Agent 一键接入与体检** | 为 18+ Agent 一键安装插件包 / 扩展 / MCP / hooks / rules / skills，并支持配置漂移检查与自动修复 | `memorix setup --agent <agent> --global`、`memorix doctor agents` |
| **常驻 IPC Hooks 与 Skills** | 极速 Named Pipe / UDS 钩子捕获（自动无缝回退），以及从高价值经验提炼出的可复用项目技能 | `memorix hooks`、`memorix skills` |
| **Workbench、Dashboard 与 HTTP** | 交互式终端控制台、本地 Web UI 与共享 HTTP MCP 控制面，支持预览确认式清理、合并与去重 | `memorix workbench`、`memorix dashboard`、`memorix background start` |
| **多 Agent 编排与团队锁** | 任务规划、隔离 worktree、文件锁、收件箱消息、验证门禁与 review loop | `memorix orchestrate`、`memorix team`、`memorix lock` |
| **内置 `memcode`、CLI 与 SDK** | 开箱即用的魔改 Pi 终端 Coding Agent（`memcode`，采用 Pi 1.10.0 终端界面和原生记忆扩展）、运维 CLI 与强类型 `createMemoryClient()` SDK | `memorix`、`memcode`、`memorix/sdk` |
| **可选多设备同步** | 经过隐私过滤的记忆事件同步（绝不上传 SQLite/WAL 原库），支持 GitHub JSONL / 文件系统 / S3 / Postgres | `memorix sync store status\|push\|pull` |

<h2 id="支持你的-agent"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-agents.svg"><img src="assets/tags/section-agents.svg" alt="支持你的 Agent" height="32" /></picture></h2>

Memorix 直接复用每个 Agent 原生支持的扩展形态：插件包、MCP、hooks、项目规则、skills 或内置终端 Agent。`memorix setup` 会自动选择最合适的接入形态，并默认采用轻量 stdio MCP。

<table>
<tr>
<td align="center" width="16.6%">
<a href="https://claude.com/product/claude-code"><img src="https://github.com/anthropics.png?size=120" alt="Claude Code" width="46" height="46"></a><br>
<strong>Claude Code</strong><br>
<sub>官方插件 + MCP + hooks + skills</sub>
</td>
<td align="center" width="16.6%">
<a href="https://github.com/openai/codex"><img src="https://github.com/openai.png?size=120" alt="Codex CLI" width="46" height="46"></a><br>
<strong>Codex CLI</strong><br>
<sub>官方插件 + MCP + hooks + AGENTS.md</sub>
</td>
<td align="center" width="16.6%">
<a href="https://github.com/features/copilot"><img src="https://github.githubassets.com/images/modules/site/copilot/copilot.png" alt="GitHub Copilot CLI" width="46" height="46"></a><br>
<strong>Copilot CLI</strong><br>
<sub>插件 + MCP + hooks + skills</sub>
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
<sub>官方插件 + MCP + hooks + skills</sub>
</td>
<td align="center" width="16.6%">
<a href="https://github.com/opencode-ai/opencode"><picture><source media="(prefers-color-scheme: dark)" srcset="https://svgl.app/library/opencode-dark.svg"><img src="https://svgl.app/library/opencode.svg" alt="OpenCode" width="46" height="46"></picture></a><br>
<strong>OpenCode</strong><br>
<sub>本地插件 + MCP + skills</sub>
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
<sub>内置终端 Agent</sub>
</td>
</tr>
<tr>
<td align="center" width="16.6%">
<a href="https://docs.openclaw.ai"><img src="https://raw.githubusercontent.com/openclaw/openclaw/main/ui/public/favicon.svg" alt="OpenClaw" width="46" height="46"></a><br>
<strong>OpenClaw</strong><br>
<sub>bundle + MCP + 异步 hooks</sub>
</td>
<td align="center" width="16.6%">
<a href="https://hermes-agent.nousresearch.com"><img src="https://hermes-agent.nousresearch.com/icon.png" alt="Hermes Agent" width="46" height="46"></a><br>
<strong>Hermes Agent</strong><br>
<sub>插件 + MCP + hooks + skills</sub>
</td>
<td align="center" width="16.6%">
<a href="https://omp.sh"><img src="https://omp.sh/favicon.png" alt="Oh-my-Pi" width="46" height="46"></a><br>
<strong>Oh-my-Pi</strong><br>
<sub>package + MCP + 异步 hooks</sub>
</td>
<td align="center" width="16.6%">
<a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://github.com/deepseek-ai.png?size=120" alt="DeepSeek Harness" width="46" height="46"></a><br>
<strong>DeepSeek Harness</strong><br>
<sub>MCP patch + AGENTS.md + skills</sub>
</td>
<td align="center" width="16.6%">
<a href="https://github.com/xai-org/grok-build"><picture><source media="(prefers-color-scheme: dark)" srcset="https://media.x.ai/v1/website/spacexai-symbol-white-transparent-0c31957f.png"><img src="https://media.x.ai/v1/website/spacexai-symbol-black-transparent-6435cf42.png" alt="Grok Build" width="46" height="46"></picture></a><br>
<strong>Grok Build</strong><br>
<sub>原生 hooks + AGENTS.md</sub>
</td>
<td align="center" width="16.6%">
<a href="https://modelcontextprotocol.io"><img src="https://github.com/modelcontextprotocol.png?size=120" alt="Any MCP Client" width="46" height="46"></a><br>
<strong>任何 MCP 客户端</strong><br>
<sub>CodeBuddy · WorkBuddy · stdio/HTTP</sub>
</td>
</tr>
</table>

<p align="center">
  <sub>完整支持矩阵与生成文件说明见 <a href="docs/INTEGRATIONS.md">docs/INTEGRATIONS.md</a></sub>
</p>

| 入口形态 | 职责 | 启动命令 |
| --- | --- | --- |
| **CLI (`memorix`)** | 直接运维入口：安装、检索/写入、Markdown 投影、Git Memory、Dashboard、编排与体检 | `memorix ...` |
| **Stdio MCP (`memorix serve`)** | 面向 IDE 与 Agent 的轻量 stdio MCP 服务；默认 `--mode micro`（8 工具）降低 token 占用 | `memorix serve` |
| **常驻 HTTP + IPC (`memorix background start`)** | 共享 HTTP MCP 端点（`:3211/mcp`）、Web Dashboard、Sleep-Time 反思引擎与本地 Named Pipe / UDS Hook IPC | `memorix background start` |
| **多设备同步（可选）** | 经隐私过滤的事件中继（不上传 SQLite/WAL 原库）；默认当前项目，可选 `--scope user` | `memorix sync store status` |

<h2 id="安装"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-install.svg"><img src="assets/tags/section-install.svg" alt="安装" height="32" /></picture></h2>

**环境要求：** Node.js `>=22.19.0` 与 Git（项目身份锚定到真实 Git 根目录）。

```bash
npm install -g memorix
memorix init --global                   # 可选：生成 ~/.memorix/config.toml
memorix setup --agent claude --global   # 或 codex、cursor、antigravity、copilot、windsurf、pi ...
```

磁盘空间紧张时，可以用 `npm install -g memorix --omit=optional` 精简安装。这样会跳过 LanceDB 向量搜索组件和 `better-sqlite3` 插件。CLI、MCP 和 Memcode 仍能通过 Node 内置的 SQLite 读写指定名称的项目配置。Intel Mac 没有可用的 LanceDB 0.40 原生包，仍可使用 SQLite 和 Orama 进行本地搜索。

`memorix init` 会写入全局 `~/.memorix/config.toml` 与可选仓库级 `<git-root>/memorix.toml`（仍兼容读取旧版 `memorix.yml`、`.env` 与 `config.json`）。只有需要单独给某个仓库写本地规则或 hooks 时，才在该仓库目录里运行不带 `--global` 的 `memorix setup`。

<h2 id="快速开始"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-quick-start.svg"><img src="assets/tags/section-quick-start.svg" alt="快速开始" height="32" /></picture></h2>

### 1. 一条命令接入你的 Agent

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

如果你只想保留 MCP 与使用规范、不需要自动 hook 捕获，加上 `--noHooks` 即可。

<details>
<summary><strong>查看各 Agent（18 个目标）的具体安装内容</strong></summary>

- **Claude Code**：安装官方 Memorix 插件包、追加 `CLAUDE.md` 使用规范，未加 `--noHooks` 时启用自动捕获。
- **Codex**：安装用户级 Memorix 插件（含 stdio MCP、skills 和生命周期 hooks），不改动项目级 `.codex` 或模型/权限设置；首次提示时在 `/hooks` 确认一次即可。
- **GitHub Copilot CLI**：安装 Copilot 插件包与官方 Memorix skills。
- **Pi**：安装 Pi extension/skills 包与原生 MCP 配置（`~/.pi/agent/mcp.json` 或 `.pi/mcp.json`），全部采用异步非阻塞 hooks。
- **Cursor / Windsurf / Kiro / Trae**：写入各 IDE 支持的 MCP、rules、steering 与 hooks 配置。
- **Gemini CLI**：安装 extension 包、`GEMINI.md`、hooks 与 skills。
- **OpenCode**：安装本地插件、`opencode.json`、skills 与 `AGENTS.md` 指引。
- **Antigravity**：安装官方插件包（`plugin.json`、`mcp_config.json`、`hooks.json`、rules、skills）到 `~/.gemini/config/plugins/memorix` 或 `.agents/plugins/memorix`。
- **OpenClaw**：安装兼容 bundle（`.mcp.json`、官方 skills 与异步 `HOOK.md`/`handler.ts` hook pack）。
- **Hermes Agent**：安装至 Hermes home（`%LOCALAPPDATA%\hermes`、`~/.hermes` 或 `HERMES_HOME`），启用插件、注册 hooks/命令/skills 并写入 MCP 配置。
- **CodeBuddy Code**：安装用户级本地市场插件至 `~/.codebuddy/memorix-local`，不改动既有模型与权限配置。
- **Oh-my-Pi**：安装 `omp.extensions` 包（含异步 extension hooks、`memorix` 命令、skills）并写入 MCP 配置。
- **DeepSeek Harness**：向 `$DSH_HOME/cordis.patch.yml` 写入 `@deepseek-ai/dsh-mcp-client`，追加 `AGENTS.md` 规范并安装 skills。
- **WorkBuddy**：向 `~/.workbuddy/mcp.json`（或 `<project>/.workbuddy/mcp.json`）写入 Memorix MCP 配置并追加 `AGENTS.md` 规范。
- **Grok Build**：安装原生生命周期 hooks 至 `~/.grok/hooks/memorix.json` 并写入 `~/.grok/AGENTS.md`（传 `--mcp http` 可同时写入 HTTP MCP 配置）。

</details>

**通用手动 stdio MCP 配置**（适用于任何 MCP 宿主）：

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

> 使用 `npx` 启动或测试收录平台时请使用完整命令 `npx -y memorix serve`。手动维护 Claude Code 配置时建议加入 `"alwaysLoad": true`（`memorix doctor agents --agent claude` 可自动检查修复）。

**可选：启动共享 HTTP 后台服务 + 常驻 Hook IPC + Web Dashboard：**

```bash
memorix background start
# MCP 端点：http://localhost:3211/mcp · Web Dashboard：http://localhost:3211
# 同时自动拉起本地 Named Pipe / Unix Domain Socket，实现 <5ms 常驻 Hook 通信
```

### 2. 从 CLI 直接运维与投影

```bash
# 按任务视角获取 Memory Autopilot 简报与续接上下文
memorix --cwd /path/to/repo context "排查 SSE 重连偶发 409" --brief-json
memorix --cwd /path/to/repo resume "继续推进发布检查"

# 检索记忆与架构决策
memorix memory search --query "release blocker"
memorix reasoning search --query "why sqlite"

# 将 SQLite 记忆投影为人类/Obsidian/Git 可审查的 Markdown + [[wikilinks]] 目录树
memorix memory project-md --dry-run
memorix memory project-md --out ./.memorix/projection

# 受管理的长期记忆生命周期
memorix memory long-term add --kind procedural --scope user --portability portable \
  --title "发版验证规范" --text "发布前必须跑通全量测试与打包 smoke。"
memorix memory long-term approve --id <id> --reason "已由维护者确认"

# Git Memory 与交互式终端控制台
memorix git-hook --force
memorix ingest log --count 20
memorix workbench
```

### 3. 透明可审查 Markdown 投影（`memorix memory project-md`）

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

<sub>确定性 YAML frontmatter、<code>valid_from</code> / <code>valid_until</code> / <code>superseded_by</code> 双时态表、Evidence 溯源与双向 <code>[[wikilinks]]</code>。二次运行零冗余写盘，清理旧投影时绝不碰你的手写笔记。</sub>

<details>
<summary><strong>受控媒体与完整卸载命令</strong></summary>

#### 受控媒体（显式按需启用）

导入的本地资产会被哈希并存放在 Git 工作区之外（默认上限 100 MiB；自动视觉分析上限 20 MiB，超限时留下清晰的文本回退）。`memorix_media` 包含在 `lite`、`team` 和 `full` profile 中（已移出极简 `micro` profile）。MCP 付费图像/视频生成默认关闭，仅在显式设置 `MEMORIX_MCP_MEDIA_GENERATION=1` 时开启。

```bash
memorix media import --path ./architecture.png --json
memorix media attach --asset <asset-id> --title "系统架构图" --json
memorix media derive-pdf --asset <asset-id> --attach --json
memorix media derive-audio --asset <asset-id> --attach --json
memorix media generate image --prompt "清晰的系统架构图" --json
memorix media status --job <media-job-id> --json
```

#### 卸载

```bash
memorix uninstall --dry-run
memorix uninstall --background --hooks
memorix uninstall --yes --background --hooks --purge-data
npm uninstall -g memorix
```

`memorix uninstall` 会列出需手动清理的 MCP 配置文件路径，不会悄悄改动第三方配置文件。

</details>

<h2 id="记忆模型"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-memory-model.svg"><img src="assets/tags/section-memory-model.svg" alt="记忆模型" height="32" /></picture></h2>

| 层级 | 存什么 | 适合回答 |
| --- | --- | --- |
| **Observation Memory** | 事实、坑点、修复、实现说明，附带双时态有效性（`validFrom` / `validUntil` / `supersededBy`） | “这套机制**现在**是怎么工作的？” |
| **Reasoning Memory** | 设计依据、备选方案、约束、权衡与风险 | “当时为什么做这个选择？” |
| **Git Memory** | 从 commit 提炼出的工程事实 | “最近改了什么、动了哪些文件？” |
| **Code Memory** | 文件、TS/JS 符号、import 关系与记忆到源码的新鲜度 | “现在应该优先看哪几个文件？” |
| **受管理的长期记忆** | 有来源证据、经过审核的情景/语义/程序锚点 | “以后遇到同类任务应遵循什么经验？” |
| **Compact Continuity** | 近期宿主原生上下文压缩摘要与生命周期检查点 | “上次上下文压缩后保留了什么？” |

- **默认开启双时态保鲜**：`RetrievalFacade` 统一执行 `RetrievalPolicy`（时间衰减、准入加权、已展示降权与双时态过滤），已过期或被新方案取代的记忆不会干扰当前任务；传入 `asOf` 即可回看任意历史时刻的项目真相。
- **Sleep-Time 后台睡眠整理**：后台守护进程闲时运行 `sleep-reflection`，将高频重复的工程观测聚簇提炼为带溯源证据的长期记忆候选，并自动标记过时/被取代的证据卡，非破坏且 100% 幂等。
- **严格的准入与隐私边界**：显式通过 `memorix_store` 请求生成的长期记忆会携证据自动 qualify；hook / Git 自动捕获保持 pending 候选直至审核。只有人工创建或用户确认的 `user + portable` 条目可跨本机项目复用；`personal` 个人记忆绝不会泄露到共享导出或 Markdown 投影。
- **恒定预算的 Memory Autopilot**：`memorix context "..."` 按任务视角生成紧凑 Workset 与选择回执；`memorix resume "..."` 仅补入新鲜有效的续接上下文，拒绝把半年前的聊天记录整段倾倒进提示词。

<h2 id="运行模式"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-runtime.svg"><img src="assets/tags/section-runtime.svg" alt="运行模式" height="32" /></picture></h2>

| 你想做什么 | 运行命令 |
| --- | --- |
| 为某个 Agent 安装接入包 | `memorix setup --agent <agent> --global` |
| 检查或修复 Agent 接入配置 | `memorix doctor agents`、`memorix repair agents` |
| 手动启动极简 stdio MCP（`micro`，8 工具） | `memorix serve` |
| 启动共享 HTTP MCP + Dashboard + 常驻 Hook IPC + Sleep-Time 引擎 | `memorix background start` |
| 前台调试 HTTP MCP | `memorix serve-http --port 3211` |
| 投影生成透明可审查 Markdown 视图 | `memorix memory project-md [--out <dir>] [--dry-run]` |
| 管理长期记忆生命周期 | `memorix memory long-term list\|show\|add\|promote\|qualify\|approve\|archive\|supersede` |
| 从检索中退役/清空记忆 | `memorix purge`（当前项目） / `memorix purge --all --yes` |
| 查看原生上下文压缩检查点 | `memorix checkpoint list\|show\|context\|archive` |
| 打开交互式终端记忆控制台 | `memorix workbench` |
| 启动内置终端 Coding Agent（`memcode`） | `memorix` 或 `memcode` |
| 启动多 worker 编排任务 | `memorix orchestrate --goal "..."` |

**MCP 工具档位（Profiles）：** `memorix serve` 默认 `--mode micro`（**8 个工具**），最大限度减少纯代码记忆场景的 schema token 消耗；`memorix setup` 默认写入 `--mode lite`（**21 个工具**）覆盖日常记忆、连续性、媒体与会话；团队协作使用 `--mode team`（**29 个工具**）；完整高级与兼容工具使用 `--mode full`（**48 个工具**）。

<h2 id="memcode内置终端-agent"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-memcode.svg"><img src="assets/tags/section-memcode.svg" alt="memcode" height="32" /></picture></h2>

`memcode` 是 Memorix 内置的基于 Pi 深度定制的终端 Coding Agent：无需另装 Pi CLI，直接共享当前项目的 Memorix 记忆池，默认使用 Pi 1.10.0 的终端渲染器。输入 `/thinking` 选择推理等级，输入 `/memory` 查看记忆扩展命令。输入 `/memory review 7` 查看第 7 条记忆的验证记录和暂停原因。旧版 Pi 切换参数的处理见[迁移说明](docs/MEMCODE.md#one-memcode-runtime)。

```bash
memorix          # 交互终端默认直接进入内置 memcode
memcode          # 直接启动内置 memcode
memcode --memory-mode manual  # 手动调用 /memory，关闭自动召回与采集
memcode -p "summarize this repo"
```

详细用法见 [docs/MEMCODE.md](docs/MEMCODE.md)。

<h2 id="配置"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-configuration.svg"><img src="assets/tags/section-configuration.svg" alt="配置" height="32" /></picture></h2>

最小 `~/.memorix/config.toml`（LLM 记忆整理与 Embedding 均为可选能力，零配置下本地 BM25 / FTS5 开箱即用）：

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

密钥请存放在 `~/.memorix/config.toml` 或用户环境变量中，绝不要提交进 Git。

<details>
<summary><strong>支持的记忆 LLM 与 Embedding 预设（OpenRouter、LiteLLM、Atlas Cloud、Requesty、API Route、Cheaper Inference、Runcrate、Morse、Atlara、Hopscotch、MiniMax）</strong></summary>

| 预设 | `[memory.llm] provider` | Endpoint | 环境变量（或 `MEMORIX_LLM_API_KEY`） |
| --- | --- | --- | --- |
| **OpenRouter Embeddings** | `embedding.provider = "api"` | `https://openrouter.ai/api/v1`（`qwen/qwen3-embedding-8b`） | `OPENROUTER_API_KEY` / `MEMORIX_EMBEDDING_API_KEY` |
| **LiteLLM Proxy** | `litellm` | 本地或托管 LiteLLM OpenAI 兼容代理 | `LITELLM_API_KEY` |
| **Atlas Cloud** | `atlascloud` | `https://api.atlascloud.ai/v1` | `ATLASCLOUD_API_KEY` |
| **Requesty** | `requesty` | `https://router.requesty.ai/v1` | `REQUESTY_API_KEY` |
| **[API Route](https://www.api-route.com)** | `apiroute` | `https://global.api-route.com/v1`（`deepseek-v4.1-flash`） | `API_ROUTE_API_KEY` |
| **[Cheaper Inference](https://cheaperinference.com)** | `cheaperinference` | `https://api.cheaperinference.com/v1`（`gpt-5.4-mini`） | `CHEAPER_INFERENCE_API_KEY` |
| **[Runcrate](https://runcrate.ai)** | `runcrate` | `https://api.runcrate.ai/v1`（`deepseek-ai/DeepSeek-V4.1-Flash`） | `RUNCRATE_API_KEY` |
| **[Morse](https://trymorse.ai/inference?src=gh-memorix)** | `morse` | `https://inference.trymorse.ai/v1`（`z-ai/glm-5.3-flash-uncensored`） | `MORSE_API_KEY` |
| **[Atlara](https://atlara.ai)** | `atlara` | `https://api.atlara.ai/v1`（`DeepSeek-V4.1-Flash`） | `ATLARA_API_KEY` |
| **[Hopscotch](https://hopscotchlabs.ai)** | `hopscotch` | `https://api.hopscotchlabs.ai/v1`（`z-ai/glm-5.3`） | `HOPSCOTCH_API_KEY` |
| **MiniMax 媒体生成** | CLI / 按需开启 MCP | 国际区与中国区 Endpoint | `MINIMAX_API_KEY` / `MINIMAX_CN_API_KEY` |

完整预设参数与说明见 [docs/CONFIGURATION.md](docs/CONFIGURATION.md)。

</details>

<h2 id="docker"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-docker.svg"><img src="assets/tags/section-docker.svg" alt="Docker" height="32" /></picture></h2>

Docker 仅作为 VPS / 托管环境的 HTTP 部署方式（本机开发与 stdio MCP 不需要 Docker）：

```bash
docker compose up --build -d
```

服务地址：Dashboard `http://localhost:3211` · MCP `http://localhost:3211/mcp` · Health `http://localhost:3211/health`。如需项目级 Git 与配置识别，请确保容器可访问传入 `projectRoot` 的仓库路径。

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

**具身智能与边缘硬件（无需 Git）：** 向 `createMemoryClient()` 传入 `{ deviceId, environmentId, dataDir }` 即可无 Git 启动本地时序记忆内核，支持 `spatialContext`（坐标系/区域/3D 位姿）与 `executionOutcome`（任务成败与人工纠偏反馈）；ROS2 / Jetson / Python 节点可直接通过零依赖本地 IPC 客户端（[clients/python/memorix_ipc.py](clients/python/memorix_ipc.py)）亚毫秒级接入。

<h2 id="文档"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-docs.svg"><img src="assets/tags/section-docs.svg" alt="文档" height="32" /></picture></h2>

| 文档 | 适用场景 |
| --- | --- |
| [文档地图](docs/README.md) | 快速找到对应专题 |
| [安装与接入](docs/SETUP.md) | 安装、`memorix setup`、stdio vs HTTP 选择 |
| [集成形态](docs/INTEGRATIONS.md) | 插件包、MCP、项目规则、hooks 与 skills 支持矩阵 |
| [配置指南](docs/CONFIGURATION.md) | TOML 配置、Provider 预设与兼容文件 |
| [API 参考](docs/API_REFERENCE.md) | MCP 工具与 CLI 命令参考 |
| [Git Memory](docs/GIT_MEMORY.md) | commit 摄入与工程事实检索 |
| [Docker](docs/DOCKER.md) | 容器化 HTTP 控制面部署 |
| [memcode](docs/MEMCODE.md) | 内置魔改 Pi 终端 Coding Agent 与 Memorix 记忆集成 |
| [Agent Playbook](docs/AGENT_OPERATOR_PLAYBOOK.md) | 面向 AI Agent 的安装、绑定、hooks 与排障手册 |
| [开发指南](docs/DEVELOPMENT.md) | 贡献、测试与发布检查 |
| [更新日志](CHANGELOG.md) | 各版本变更记录 |

LLM 友好摘要：[llms.txt](llms.txt) · [llms-full.txt](llms-full.txt)。

<h2 id="开发"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-development.svg"><img src="assets/tags/section-development.svg" alt="开发" height="32" /></picture></h2>

```bash
git clone https://github.com/AVIDS2/memorix.git
cd memorix
npm install
npm run build
npm run lint
npm test
```

## 社区生态

基于 Memorix 构建的桌面与 Shell 集成：

- [omarchy-memorix](https://github.com/mbot11/omarchy-memorix) — 原生 [Omarchy](https://omarchy.org) 状态栏组件：展示记忆池统计、实时全局搜索、按项目分布、近期记忆与 workbench 快捷启动器。直接只读访问 `~/.memorix/data`，无守护进程、无遥测。

如果你也基于 Memorix 做出了好东西，欢迎提 PR 列在这里。

<h2 id="鸣谢"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-acknowledgements.svg"><img src="assets/tags/section-acknowledgements.svg" alt="鸣谢" height="32" /></picture></h2>

Memorix 汲取了 MCP 生态及 `mcp-memory-service`、`MemCP`、`claude-mem`、`Mem0`、`Zep/Graphiti`、`Letta`、`OpenViking`、`Basic Memory` 等前沿记忆系统的设计灵感。内置 `memcode` 终端 Agent 基于 Pi 技术栈（`@earendil-works/pi-coding-agent`）演进而来，并深度集成 Memorix 记忆内核。

<h2 id="license"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-license.svg"><img src="assets/tags/section-license.svg" alt="License" height="32" /></picture></h2>

[Apache 2.0](LICENSE)

<h2 id="star-history">Star 历史</h2>

<a href="https://github.com/AVIDS2/memorix/stargazers">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://mem.rglens.com/metrics/star-history-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="https://mem.rglens.com/metrics/star-history-light.svg">
    <img alt="Memorix Star History" src="https://mem.rglens.com/metrics/star-history-light.svg" width="100%">
  </picture>
</a>

<sub>由 GitHub 隐私安全的 Star History API 自动更新，不再生成自动 PR。</sub>
