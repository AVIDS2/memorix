<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme-hero-zh-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme-hero-zh.svg">
    <img src="assets/readme-hero-zh.svg" alt="Memorix — 面向 AI Coding Agent 的本地优先时序记忆内核" width="100%">
  </picture>
</p>

<h1 align="center">Memorix</h1>

<p align="center">
  <strong>换个编程助手，项目上下文也能接着用。</strong><br>
  在 Claude Code 记下项目决策，换到 Codex 或 WorkBuddy 也能查回来。记忆默认保存在本机。
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/memorix"><img src="https://img.shields.io/npm/v/memorix.svg?style=for-the-badge&logo=npm&color=cb3837" height="24" alt="npm"></a>
  <a href="https://www.npmjs.com/package/memorix"><img src="https://img.shields.io/npm/dm/memorix.svg?style=for-the-badge&logo=npm&label=downloads&color=7c3aed" height="24" alt="monthly downloads"></a>
  <a href="https://github.com/AVIDS2/memorix/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/AVIDS2/memorix/ci.yml?style=for-the-badge&label=CI&logo=github" height="24" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-2563eb?style=for-the-badge" height="24" alt="license"></a>
  <a href="https://github.com/AVIDS2/memorix"><img src="https://img.shields.io/github/stars/AVIDS2/memorix?style=for-the-badge&logo=github&color=facc15" height="24" alt="stars"></a>
</p>

<p align="center">
  <a href="https://registry.modelcontextprotocol.io/?q=io.github.AVIDS2%2Fmemorix"><img src="assets/tags/link-registry.svg" height="22" alt="官方 MCP Registry 收录" title="查看 Memorix 在 MCP 官方注册中心的发布记录"></a>
  <a href="https://glama.ai/mcp/servers/AVIDS2/memorix"><img src="assets/tags/link-glama.svg" height="22" alt="Glama 工具定义质量评分" title="查看 Glama 的 MCP 工具定义质量评分"></a>
  <a href="https://context7.com/avids2/memorix"><img src="assets/tags/link-context7.svg" height="22" alt="Context7 文档索引" title="在 Context7 检索 Memorix 文档"></a>
  <a href="https://mcptoplist.com/server/io.github.AVIDS2%2Fmemorix"><img src="https://mcptoplist.com/badge/io.github.AVIDS2%2Fmemorix.svg" alt="在 MCP Toplist 查看 Memorix" height="22" title="查看实时热度与活跃度排名"></a>
</p>

<p align="center">
  <a href="https://mem.rglens.com">官网</a> &middot;
  <a href="README.md">English</a> &middot;
  <a href="#支持你的-agent">Agents</a> &middot;
  <a href="#安装">安装</a> &middot;
  <a href="#快速开始">快速开始</a> &middot;
  <a href="#实测性能">实测数据</a> &middot;
  <a href="#系统架构">系统架构</a> &middot;
  <a href="#记忆模型">记忆模型</a> &middot;
  <a href="#memcode内置终端-agent">memcode</a> &middot;
  <a href="ACTIVE_WORK.md">当前工作</a> &middot;
  <a href="#文档">文档</a>
</p>

---

<h2 id="memorix-是什么"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-overview.svg"><img src="assets/tags/section-overview.svg" alt="Memorix 概览" height="32" /></picture></h2>

周五同事修好了构建，周一换个助手，它又建议你试一遍已经失败两次的方案。让它先查项目记忆，就能看到之前试过什么、最后怎么改，以及对应的提交。Memorix 用 Git 识别项目，将记录保存在本机 SQLite 中。

**[2.7.1 更新](CHANGELOG.md#271---2026-12-30)** · [多客户端共享](docs/STDIO_MEMORY.md#optional-local-sharing) · [具身记忆预览](#visual-replay) · [日常笔记本](docs/ASSISTANT.zh-CN.md) · [WorkBuddy 与 Qwen Code](#快速开始) · [模型配置与思考等级](#配置) · [项目选择与记忆恢复](#记忆模型)

**笔记多了，旧事也能找回。** 个人助手可以跨越 512 条活跃笔记检索，按整本笔记计算相关性。多开编辑器时，可选用共享服务，空闲时释放本地模型。运行 `memorix resources` 查看占用。[语义搜索升级说明](docs/SETUP.md#smaller-install)

<h2 id="支持你的-agent"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-agents.svg"><img src="assets/tags/section-agents.svg" alt="支持你的 Agent" height="32" /></picture></h2>

**MCP** 让助手读写记忆，支持 **Hooks** 的工具还可以自动记录事件。下面列出 21 种编程工具、内置 Memcode 和通用 MCP 接入方式。

<table>
<tr>
<td align="center" valign="top" width="16.6%">
<a href="https://claude.com/product/claude-code"><img src="https://github.com/anthropics.png?size=120" alt="Claude Code" width="46" height="46"></a><br>
<strong>Claude Code</strong><br>
<sub>官方插件 + MCP + hooks + skills</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://github.com/openai/codex"><img src="https://github.com/openai.png?size=120" alt="Codex CLI" width="46" height="46"></a><br>
<strong>Codex CLI</strong><br>
<sub>官方插件 + MCP + hooks + AGENTS.md</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://github.com/features/copilot"><img src="https://github.githubassets.com/images/modules/site/copilot/copilot.png" alt="GitHub Copilot CLI" width="46" height="46"></a><br>
<strong>Copilot CLI</strong><br>
<sub>插件 + MCP + hooks + skills</sub>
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
<sub>官方插件 + MCP + hooks + skills</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://opencode.ai"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/agents/opencode-dark.svg"><img src="assets/agents/opencode-light.svg" alt="OpenCode" width="46" height="46"></picture></a><br>
<strong>OpenCode</strong><br>
<sub>本地插件 + MCP + skills</sub>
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
<sub>内置终端 Agent</sub>
</td>
</tr>
<tr>
<td align="center" valign="top" width="16.6%">
<a href="https://docs.openclaw.ai"><img src="https://raw.githubusercontent.com/openclaw/openclaw/main/ui/public/favicon-still.svg" alt="OpenClaw" width="46" height="46"></a><br>
<strong>OpenClaw</strong><br>
<sub>bundle + MCP + 异步 hooks</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://hermes-agent.nousresearch.com"><img src="https://hermes-agent.nousresearch.com/icon.png" alt="Hermes Agent" width="46" height="46"></a><br>
<strong>Hermes Agent</strong><br>
<sub>插件 + MCP + hooks + skills</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://omp.sh"><img src="https://omp.sh/favicon.png" alt="Oh-my-Pi" width="46" height="46"></a><br>
<strong>Oh-my-Pi</strong><br>
<sub>package + MCP + 异步 hooks</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://github.com/deepseek-ai.png?size=120" alt="DeepSeek Harness" width="46" height="46"></a><br>
<strong>DeepSeek Harness</strong><br>
<sub>MCP patch + AGENTS.md + skills</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://github.com/xai-org/grok-build"><picture><source media="(prefers-color-scheme: dark)" srcset="https://media.x.ai/v1/website/spacexai-symbol-white-transparent-0c31957f.png"><img src="https://media.x.ai/v1/website/spacexai-symbol-black-transparent-6435cf42.png" alt="Grok Build" width="46" height="46"></picture></a><br>
<strong>Grok Build</strong><br>
<sub>原生 hooks + AGENTS.md</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://www.workbuddy.cn/"><img src="assets/agents/workbuddy.svg" alt="WorkBuddy" width="46" height="46"></a><br>
<strong>WorkBuddy</strong><br>
<sub>MCP + 项目指引</sub>
</td>
</tr>
<tr>
<td align="center" valign="top" width="16.6%">
<a href="https://www.codebuddy.cn/docs/cli/"><img src="assets/agents/codebuddy.svg" alt="CodeBuddy Code" width="46" height="46"></a><br>
<strong>CodeBuddy Code</strong><br>
<sub>插件 + MCP + hooks + skills</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://github.com/QwenLM/qwen-code"><img src="assets/agents/qwen.svg" alt="Qwen Code" width="46" height="46"></a><br>
<strong>Qwen Code</strong><br>
<sub>MCP + hooks + QWEN.md</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://github.com/cline/cline"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/agents/cline-dark.svg"><img src="assets/agents/cline-light.svg" alt="Cline CLI" width="46" height="46"></picture></a><br>
<strong>Cline CLI</strong><br>
<sub>用户级 MCP</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://docs.devin.ai/desktop/devin-local/customizations"><img src="assets/agents/devin.png" alt="Devin Local" width="46" height="46"></a><br>
<strong>Devin Local</strong><br>
<sub>项目或用户级 MCP</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="https://modelcontextprotocol.io"><img src="https://github.com/modelcontextprotocol.png?size=120" alt="Any MCP Client" width="46" height="46"></a><br>
<strong>MCP 客户端</strong><br>
<sub>stdio / HTTP</sub>
</td>
<td align="center" valign="top" width="16.6%">
<a href="docs/CLIENT_COMPATIBILITY.md"><img src="https://github.githubassets.com/images/icons/emoji/unicode/1f4d6.png" alt="接入指南" width="46" height="46"></a><br>
<strong><a href="docs/CLIENT_COMPATIBILITY.md">接入指南</a></strong><br>
<sub>路径与验证</sub>
</td>
</tr>
</table>

<p align="center">
  <sub>完整支持矩阵与生成文件说明见 <a href="docs/INTEGRATIONS.md">docs/INTEGRATIONS.md</a></sub>
</p>

<h2 id="安装"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-install.svg"><img src="assets/tags/section-install.svg" alt="安装" height="32" /></picture></h2>

准备好 **Node.js 22.19.0 或更高版本**。接入编程助手时，请进入 Git 仓库。本地存储与检索无需模型密钥。

```sh
npm install -g memorix
memorix doctor verify
```

**这条命令验证了什么？** Memorix 会在临时项目里存一条记忆，换个进程搜索并读回原文，随后清理测试数据。下一步再检查助手能否连接。

**只想记些日常安排？** 在任意目录运行 `memorix assistant --profile work`，无需 Git 仓库，也不用先配置智能体。[试试更改会议室](docs/ASSISTANT.zh-CN.md)

**从 2.6.1 之前的版本升级？** 如果项目 `.env` 里配置了 `MEMORIX_SYNC_*` 或 `MEMORIX_RERANK_CANDIDATE_LIMIT`，请先把这些设置移到自己的终端环境或 `~/.memorix/.env`。[升级与恢复](docs/SETUP.md#upgrade-and-recovery)

[精简安装](docs/SETUP.md#smaller-install) · [内存与磁盘管理](docs/STDIO_MEMORY.md#resource-controls) · [按助手选择安装命令](docs/SETUP.md#agent-setup-commands) · [手动配置 MCP](docs/SETUP.md#4-manual-mcp-client-setup)

<h2 id="快速开始"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-quick-start.svg"><img src="assets/tags/section-quick-start.svg" alt="快速开始" height="32" /></picture></h2>

### 1. 接入一个助手

以 WorkBuddy 为例，在一个可信的项目里先预览，再接入记忆工具并检查配置。这个操作会保留原有提示词和 Hooks。

```sh
memorix setup --agent workbuddy --mcp-only --mcp stdio --dry-run
memorix setup --agent workbuddy --mcp-only --mcp stdio
memorix doctor agents --agent workbuddy --scope project
```

重启 WorkBuddy，按提示启用服务。配置写入项目的 `.workbuddy/mcp.json`。CodeBuddy Code 的标识是 `codebuddy`。如需断开，给上面的第二条命令加上 `--remove`，已保存的记忆会保留。[接入与撤回](docs/SETUP.md#try-one-agent)

### 2. 记住一条项目约定

用固定键名记住项目的缓存路径。命令只保存文字，不会读取或修改环境变量。

```sh
memorix memory store --topic-key env/LAB_CACHE --title "测试缓存" --text "LAB_CACHE=/mnt/fast/cache"
```

### 3. 换个会话接着用

在同一仓库另开一个终端。记得键名就直接读取，忘了键名可以搜索。

```sh
memorix memory detail --topic-key env/LAB_CACHE
memorix search "测试缓存"
```

也可以在 WorkBuddy 新对话或另一个已接入的助手里问。

> 用 Memorix 查一下当前项目的 `env/LAB_CACHE`，跑测试时应该用哪个目录？

返回的路径应为 `/mnt/fast/cache`。如果目录搬迁，保留原键名、更新内容再存一次即可。[修订记录与可见性](docs/API_REFERENCE.md#saved-project-topics)

用的是其他工具？[查看配置路径和验证方法](docs/CLIENT_COMPATIBILITY.md)。CodeBuddy Code 插件用 `codebuddy`，WorkBuddy 桌面端用 `workbuddy`。

<a id="能力矩阵"></a>

### 换个助手，哪些信息能接着用？

| 你遇到的情况 | 可以怎么做 |
| --- | --- |
| 助手把以前记对的配置改错了 | 打开[主题历史](docs/API_REFERENCE.md#topic-history)，选中正确的旧版本，恢复为一条新修订。 |
| 多个项目都要用这台机器的特殊配置 | 存成[本地笔记](docs/LOCAL_CONTEXT_AND_REPAIRS.md#share-one-connection-note-across-selected-checkouts)，只授权需要它的项目目录。 |
| 同一组测试又失败了 | Memcode 会查找[上次通过测试的修复记录](docs/LOCAL_CONTEXT_AND_REPAIRS.md#a-passing-run-has-a-scope)，有明确匹配时给出提示。 |
| 两台电脑接着干同一件事 | 通过自己的中继[同步指定项目](docs/CONFIGURATION.md#optional-store-sync)。只接收更新的设备可以加 `--pull-only`。 |
| 接手项目，想知道当年为什么要绕开某个问题 | 从记忆查回原始依据、相关提交与代码符号。 |
| 同事已经改了方案，旧建议还在流传 | 查当前生效的决策，也可以回看某天有效的做法。 |
| 换到另一个编程助手，任务做了一半 | 先取一份任务摘要，需要细节时再打开原始记录。 |
| 想把个人经验交给团队 | 复核依据，选择共享范围，再导出方便审阅的 Markdown。 |

**周会换了会议室，时间还记得吗？** 运行 `memorix assistant --profile work`，每行输入一句。

```text
我们产品周会固定在松竹厅。
产品周会时间是每周二上午十点。
更正，产品周会改到云杉厅。
/exit
```

重新打开同一份笔记，问“产品周会的时间和地点是什么？”，应该能看到云杉厅和每周二上午十点。用 `/list` 查看记录，`/forget 1` 撤回编号为 1 的笔记。切换到 `--profile home` 就能把生活和工作分开。

命令行只展示匹配的原话。要让聊天应用自动使用这些信息，请在用户同意后，为每人建立独立工作区并启用 [Companion SDK](docs/COMPANION.md#integrate-everyday-memory) 的 `everyday: true`。自动笔记默认保留 30 天，以“记住”开头的内容可长期保留，直到主动撤回。

[查看完整能力矩阵与命令速查](docs/API_REFERENCE.md#capability-guide) · [2.7.1 完整更新记录](CHANGELOG.md#271---2026-12-30)

<h3 id="visual-replay">具身记忆 · 实验预览</h3>

同一个货架换了光照，助手能找到上次的记录吗？运行下面的演示，观察它何时给出历史记录、何时要求复核，以及切换环境后如何保持安静。仅用合成指纹和临时数据库，无需硬件、Python 或模型密钥。

```sh
npx --yes --package=memorix@2.7.1 memorix-replay-demo
```

下图来自另一项离线测试。95 组归档画面经过相同亮度曲线变换，正确找回从 **37 组提高到 94 组**。阴影、噪声和亮度变化叠加时，找回 61 组。近似匹配仅供复核。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/visual-replay-zh-dark.svg">
  <img src="assets/visual-replay-zh.svg" alt="相同亮度变换下找回 37 和 94 组，复合干扰下找回 61 组" width="100%">
</picture>

[运行说明与实验边界](docs/REPLAY.zh-CN.md) · [客户端实测](docs/AGENT_CLIENT_ACCEPTANCE.md)

<h3 id="实测性能">本地性能实测</h3>

运行同一个 CLI Hook，冷启动耗时中位数为 **351.73 毫秒**，开启常驻服务后为 **78.66 毫秒**。测试环境为 Windows x64 和 Node.js 24.11.0。

<p align="center">
  <a href="docs/BENCHMARKS.md">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="assets/readme-benchmarks-zh-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="assets/readme-benchmarks-zh.svg">
      <img src="assets/readme-benchmarks-zh.svg" alt="Hook 耗时、上下文长度、检索分位数和 30 组决策的查询结果，点击查看完整数据。" width="100%">
    </picture>
  </a>
</p>

**图 1 · Memorix 2.4.0 本地测试。** **a**，柱高为中位数，误差线标出 10 次实测的最小值和最大值。**b**，在 1,000 条记录上分别执行 100 次精确查询和 100 次宽泛查询，横线连接相同分位数。**c**，比较 150 条记录的全文与一次查询摘要，按每 4 个字符约 1 个 Token 估算。**d**，用 30 组新旧决策分别查询当前状态和 2026 年 3 月 1 日的状态。每格表示命中该类决策的查询次数。

这些结果只描述本机开销和这组样例的检索表现，不能推断代码修复成功率或产品排名。

[测试方法与限制](docs/BENCHMARKS.md) · [原始 JSON](docs/benchmarks/2.4.0.json) · [绘图脚本](scripts/plot-readme-benchmark.py)

<h3 id="系统架构">系统架构一览</h3>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme-architecture-zh-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme-architecture-zh.svg">
    <img src="assets/readme-architecture-zh.svg" alt="记忆写入与召回，从项目选择到返回上下文" width="100%">
  </picture>
</p>

**图 2 · 项目记忆的写入与召回。** **a**，记忆服务将记录存入 SQLite，虚线表示后台更新检索索引。**b**，检索时核对访问权限和记录在指定时间的有效性，再按预算生成摘要。[架构说明](docs/ARCHITECTURE.md) · [模块边界](ARCHITECTURE_CHARTER.md)

<h2 id="记忆模型"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-memory-model.svg"><img src="assets/tags/section-memory-model.svg" alt="记忆模型" height="32" /></picture></h2>

**选对项目。** 调用 `memorix_session_start` 时传入 Git 根目录。若传入的父目录包含多个仓库，2.4.0 会列出候选项，等你指定具体目录。若只找到一个仓库，回执会写明选中了哪个。

**更新与恢复。** 使用相同的 `topicKey` 写入时，记录 ID 保持不变，修订号递增。如果原记录已归档，写入会恢复该记录，回执显示 `restored from archived`，CLI 的 JSON 和 SDK 结果提供 `restoredFrom`。想让旧记录继续归档时，请换一个键名。

| 层级 | 存什么 | 适合回答 |
| --- | --- | --- |
| **Observation Memory** | 事实、坑点、修复、实现说明，附带双时态有效性（`validFrom` / `validUntil` / `supersededBy`） | “这套机制**现在**是怎么工作的？” |
| **Reasoning Memory** | 设计依据、备选方案、约束、权衡与风险 | “当时为什么做这个选择？” |
| **Git Memory** | 从 commit 提炼出的工程事实 | “最近改了什么、动了哪些文件？” |
| **Code Memory** | 文件、TS/JS 符号、import 关系与记忆到源码的新鲜度 | “现在应该优先看哪几个文件？” |
| **受管理的长期记忆** | 有来源证据、经过审核的情景/语义/程序锚点 | “以后遇到同类任务应遵循什么经验？” |

默认查询会过滤过期或被替代的决策，回看过去的做法可以传入 `asOf`。后台整理会把重复观察归为保留出处的候选经验，跨项目复用前可先复核。

运行 `memorix context "发布检查"` 获取任务摘要，用 `memorix resume "发布检查"` 接续近期工作。[记忆 API 与可见性](docs/API_REFERENCE.md)

<h2 id="memcode内置终端-agent"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-memcode.svg"><img src="assets/tags/section-memcode.svg" alt="memcode" height="32" /></picture></h2>

Memcode 是内置的终端编程助手，使用一套基于 Pi 的运行时，通过扩展接入 Memorix。无需另装 Pi CLI，就能与其他 MCP 客户端共用项目记忆。输入 `/memory` 查看扩展命令，输入 `/memory review 7` 查看第 7 条记忆的依据。

```bash
memorix          # 交互终端默认直接进入内置 memcode
memcode          # 直接启动内置 memcode
memcode --memory-mode manual  # 手动调用 /memory，关闭自动召回与采集
memcode -p "summarize this repo"
```

详细用法见 [docs/MEMCODE.md](docs/MEMCODE.md)。

**把 Memcode 当成随手记。** 在可信项目里使用自动模式，输入 `/memory local auto on`，然后说“我的 Atlas 导出文件都放在 /media/east”。在同一目录新开对话，问“Atlas 导出文件放在哪？”用 `/memory local auto off` 暂停，用 `/memory local list` 查看。笔记以明文保存，密码请放在密码管理器里。[授权和删除](docs/LOCAL_CONTEXT_AND_REPAIRS.md) · [四种记忆模式](docs/MEMCODE.md#automatic-memory-modes)

<h2 id="配置"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-configuration.svg"><img src="assets/tags/section-configuration.svg" alt="配置" height="32" /></picture></h2>

运行 `memorix init --defaults` 创建个人配置 `~/.memorix/config.toml`，已有文件会保留。需要交互式引导时用 `memorix init --global`。密钥只放在个人配置或环境变量里。助手可能会把召回的内容发送给模型。

**什么时候主动提醒？** 在 `auto` 模式下，[支持自动召回的 Hooks](docs/CONFIGURATION.md#automatic-prompt-recall) 每次最多提示一条相关记忆，匹配弱或有歧义时保持安静。只接入 MCP 工具时，助手按需查询。[2.7.0](docs/SETUP.md#quiet-recall-in-a-new-installation) 首次为单个支持的工具安装全局 hooks 时自动启用按需召回。私人笔记需另外授权。

**思考等级。** Memcode 和后台记忆整理可独立设置，默认均为 `off`。两者都可选择 `off`、`minimal`、`low`、`medium`、`high` 或 `xhigh`。编辑个人文件中已有的对应小节即可。

```toml
[agent]
thinking = "off"

[memory.llm]
thinking = "off"
```

在 Memcode 输入 `/thinking` 查看当前模型支持的档位，用 `memcode --thinking high` 临时调高。恢复的会话和 Memcode 已保存的偏好优先于 TOML 默认值。强制推理的模型可能使用最低可用档位。[模型兼容性](docs/CONFIGURATION.md#thinking-levels)

运行 `memorix config models` 查看实际生效的配置与来源。[预览环境变量迁移](docs/CONFIGURATION.md#moving-model-settings-into-one-file) · [模型与向量服务配置](docs/CONFIGURATION.md) · [Hopscotch](docs/CONFIGURATION.md#hopscotch-memory-preset) · [TrustedRouter](docs/CONFIGURATION.md#trustedrouter-memory-preset) · [Xindu](docs/CONFIGURATION.md#xindu-memory-preset)

<h2 id="运行模式"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-runtime.svg"><img src="assets/tags/section-runtime.svg" alt="运行模式" height="32" /></picture></h2>

| 你想做什么 | 运行命令 |
| --- | --- |
| 手动启动极简 stdio MCP（`micro`，8 工具） | `memorix serve` |
| 启动共享 HTTP MCP + Dashboard + 常驻 Hook IPC + Sleep-Time 引擎 | `memorix background start` |
| 前台调试 HTTP MCP | `memorix serve-http --port 3211` |
| 打开交互式终端记忆控制台 | `memorix workbench` |
| 启动内置终端 Coding Agent（`memcode`） | `memorix` 或 `memcode` |

手动启动 stdio 和 `--mcp-only --mcp stdio` 使用 `micro`（8 个工具），常规接入生成的 stdio 配置使用 `lite`（21 个工具）。[选择运行方式](docs/SETUP.md#3-choose-your-runtime) · [CLI 与 Markdown 导出](docs/API_REFERENCE.md#cli-recipes) · [媒体](docs/API_REFERENCE.md#memorix-media) · [卸载](docs/SETUP.md#8-uninstall)

<h2 id="docker"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-docker.svg"><img src="assets/tags/section-docker.svg" alt="Docker" height="32" /></picture></h2>

Docker 仅作为 VPS / 托管环境的 HTTP 部署方式（本机开发与 stdio MCP 不需要 Docker）：

```bash
docker compose up --build -d
```

服务地址：Dashboard `http://localhost:3211` · MCP `http://localhost:3211/mcp` · Health `http://localhost:3211/health`。如需项目级 Git 与配置识别，请确保容器可访问传入 `projectRoot` 的仓库路径。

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

[SDK 写入、查询与关闭示例](docs/API_REFERENCE.md#typescript-sdk)

<h2 id="文档"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/section-docs.svg"><img src="assets/tags/section-docs.svg" alt="文档" height="32" /></picture></h2>

| 文档 | 适用场景 |
| --- | --- |
| [文档地图](docs/README.md) | 快速找到对应专题 |
| [安装与接入](docs/SETUP.md) | 安装、`memorix setup`、stdio vs HTTP 选择 |
| [客户端兼容性](docs/CLIENT_COMPATIBILITY.md) | 配置文件路径、接入检查与桌面端授权 |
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

**从源码体验一次交接。** 在仓库根目录执行 `npm ci` 和 `npm run build` 后，运行 `npm run test:memcode-memory`。脚本创建临时项目，通过 CLI 纠正一条决策，再检查 Memcode 发给本机模拟模型的内容，无需模型密钥。[纠正机制](docs/MEMCODE.md#correcting-a-delivered-observation) · [评测方法](docs/BENCHMARKS.md#engineering-experience-protocol) · [后续规划](plan/07-verified-engineering-experience.md)

```bash
git clone https://github.com/AVIDS2/memorix.git
cd memorix
npm install
npm run build
npm run lint
npm test
```

## 社区生态

社区开发者基于 Memorix 构建的工具

- [omarchy-memorix](https://github.com/mbot11/omarchy-memorix) — 原生 [Omarchy](https://omarchy.org) 状态栏组件：展示记忆池统计、实时全局搜索、按项目分布、近期记忆与 workbench 快捷启动器。直接只读访问 `~/.memorix/data`，无守护进程、无遥测。

- [DSH Memorix Panel](https://github.com/biubiu23333333/dsh-memorix-panel) 支持在 DSH 网页界面里浏览、新建、归档和恢复记忆。

[收录平台与徽章说明](docs/ECOSYSTEM.md#中文说明) · 如果你也开发了相关工具，欢迎提 PR 补充。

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
