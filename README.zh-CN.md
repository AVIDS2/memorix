<p align="center"><img src="assets/logo.png" alt="Memorix" width="108" height="108"></p>
<h1 align="center">Memorix</h1>
<p align="center"><strong>换个编程助手，继续用同一份项目记忆。</strong></p>

<p align="center">
  <a href="https://www.npmjs.com/package/memorix"><img src="https://img.shields.io/npm/v/memorix?label=npm&color=2563eb" alt="npm"></a>
  <a href="https://github.com/AVIDS2/memorix/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/AVIDS2/memorix/ci.yml?branch=main&label=CI" alt="CI"></a>
  <a href="https://www.npmjs.com/package/memorix"><img src="https://img.shields.io/npm/dm/memorix?color=087f8c" alt="Downloads per month"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache_2.0-596780" alt="Apache 2.0"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="#quick-start">快速开始</a> · <a href="#clients">接入工具</a> · <a href="docs/README.md">文档</a> · <a href="https://mem.rglens.com">官网</a>
</p>

你告诉 Claude Code，跑测试必须用单独的缓存目录。第二天打开 WorkBuddy，它怎么知道该用哪个路径？

Memorix 把这条约定保存到本机的 SQLite 数据库。只要打开同一个 Git 项目，不同助手都可以查到它。你可以随时在终端核对、纠正或归档。基础存储和搜索支持离线使用，无需模型密钥。

<a id="quick-start"></a>
## 第一次使用

准备好 **Node.js 22.19 或更高版本**和 Git。在一个测试仓库中执行以下命令，写入一条本地记忆。

```sh
npm install -g memorix
memorix memory store --topic-key tests/cache --title "测试缓存" --text "跑测试前，将 LAB_CACHE 设为 /mnt/fast/cache。"
memorix memory detail --topic-key tests/cache
```

**再开一个终端**，进入同一个仓库，重复最后一条命令。你应该能看到 `LAB_CACHE` 和保存的路径。Memorix 只记住这条约定，不会替你修改环境变量。

| 接下来可能遇到的情况 | 怎么做 |
| --- | --- |
| 缓存搬到了另一块盘 | 用相同的 `--topic-key` 再存一次新路径。记录 ID 不变，修订号递增。 |
| 忘记了当时用的键名 | 运行 `memorix search "测试缓存"`，再用 `memorix memory detail --id 42` 查看原文。把 42 换成实际 ID。 |
| 项目不再需要这条约定 | 运行 `memorix memory resolve --id 42 --status archived`。以后用同一个键写入会恢复原记录，回执会明确提示。 |

<a id="clients"></a>
## 接入编程助手

以 WorkBuddy 为例，先预览安装内容，再写入用户配置并检查。

```sh
memorix setup --agent workbuddy --global --dry-run
memorix setup --agent workbuddy --global
memorix doctor agents --agent workbuddy --scope global
```

重启 WorkBuddy，按提示允许加载 MCP 服务，打开刚才的仓库。在新对话里试试这句话。

> 用 Memorix 读取这个项目里键名为 `tests/cache` 的记忆。跑测试前要设置哪个环境变量？它的值是什么？

使用其他工具时，把上面的 `workbuddy` 换成对应的名称。不同工具会安装各自支持的插件、MCP 服务或 Hook。

| 编程工具 | 安装时使用的名称 |
| --- | --- |
| Claude Code · Codex · GitHub Copilot · Cursor | `claude` · `codex` · `copilot` · `cursor` |
| WorkBuddy · CodeBuddy Code · Qwen Code · Gemini CLI | `workbuddy` · `codebuddy` · `qwen` · `gemini-cli` |
| Cline CLI · Devin Local · Windsurf · TRAE | `cline` · `devin` · `windsurf` · `trae` |
| OpenCode · Kiro · Antigravity · Grok Build | `opencode` · `kiro` · `antigravity` · `grok` |
| Pi · Oh My Pi · Hermes Agent · OpenClaw · DeepSeek Harness | `pi` · `omp` · `hermes` · `openclaw` · `dsh` |

[配置位置与验证范围](docs/CLIENT_COMPATIBILITY.md) · [各工具支持哪些功能](docs/INTEGRATIONS.md) · [MCP 官方注册表](https://registry.modelcontextprotocol.io/?q=io.github.AVIDS2%2Fmemorix)

<details>
<summary>手动配置 MCP 与绑定项目</summary>

如果客户端使用 `mcpServers`，将下列条目合并到已有配置中。请确保客户端能在自己的 PATH 中找到 `memorix`。

```json
{
  "mcpServers": {
    "memorix": { "command": "memorix", "args": ["serve", "--mode", "lite"] }
  }
}
```

需要多个客户端共用 HTTP 服务时，运行 `memorix background start` 并参考[接入指南](docs/SETUP.md)。调用 `memorix_session_start` 时传入准确的 Git 根目录。如果父目录下有多个仓库，Memorix 会列出候选目录，请你明确选择。

</details>

## 换了助手，哪些东西还能用？

- **项目决策与个人习惯**。构建命令、踩过的坑、只有你的电脑才有的配置，都可以记。会变的内容可以用固定键名更新。
- **依据和时间**。先搜索，再查看原始记录。给约定标明生效和失效时间，就能区分现在该用的做法与当时的历史选择。[记忆 API](docs/API_REFERENCE.md)
- **可以复查的经验**。复用建议前，先看它来自哪次任务。在自带的终端助手 `memcode` 中输入 `/memory review 7`，将 7 换成实际 ID。[Memcode 指南](docs/MEMCODE.md)

CLI、MCP 和 Memcode 共用一套记忆服务。SQLite 保存原始记录，搜索索引可以重建。Memcode 基于 Pi 的单一分支开发，通过扩展接入记忆。[架构说明](docs/ARCHITECTURE.md)

## 模型配置与隐私

需要模型能力时，运行 `memorix init --global`。个人密钥放在 `~/.memorix/config.toml`，团队可共享的偏好放在仓库根目录的 `memorix.toml`。用 `memorix config models` 检查各项设置来自哪里。

```toml
[agent]
thinking = "off"

[memory.llm]
thinking = "off"
```

编程和后台记忆整理可以分别选择思考等级。在 Memcode 里输入 `/thinking` 查看当前模型支持的档位，或用 `memcode --thinking high` 临时调高。部分模型强制开启推理。[模型兼容性和迁移指南](docs/CONFIGURATION.md#thinking-levels)

记忆默认保存在本机。编程助手可能将检索到的内容发送给它使用的模型，开启远程模型或同步也可能把数据发出本机。请勿把密钥存入记忆或共享配置。

<a id="benchmarks"></a>
## 本地运行开销

![使用常驻服务后，Hook 耗时中位数从 351.73 降到 78.66 毫秒。150 条记录约 10,267 个 Token，本次查询选出的摘要约 165 个。](assets/benchmark-local-zh.png)

这是 v2.4.0 在 Windows x64、Node 24.11.0 上的一次离线测试。左图比较两种启动方式，各测 10 次。右图比较 150 条测试记录的全文与一次查询返回的摘要，按每 4 个字符约 1 个 Token 估算。这些数据只衡量运行开销和上下文长度，不能用来判断代码修复成功率或给同类产品排名。

在源码仓库依次运行 `npm ci`、`npm run build`、`npm run benchmark:suite` 即可复测。[测试方法与限制](docs/BENCHMARKS.md) · [原始结果](docs/benchmarks/2.4.0.json)

## 更多资料

[Git 历史](docs/GIT_MEMORY.md) · [Docker compose 部署](docs/DOCKER.md) · [故障排查](docs/AGENT_OPERATOR_PLAYBOOK.md) · [参与开发](docs/DEVELOPMENT.md) · [更新日志](CHANGELOG.md) · [Apache 2.0 许可证](LICENSE)

社区项目 [omarchy-memorix](https://github.com/mbot11/omarchy-memorix) 为 Omarchy 提供只读记忆组件。感谢 [Pi](https://github.com/earendil-works/pi) 与 MCP 社区。

<details>
<summary>项目动态</summary>

<a href="https://mcptoplist.com/server/io.github.AVIDS2%2Fmemorix"><img src="https://mcptoplist.com/badge/io.github.AVIDS2%2Fmemorix.svg" alt="MCP Toplist"></a>

<a href="https://github.com/AVIDS2/memorix/stargazers">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://mem.rglens.com/metrics/star-history-dark.svg">
    <img src="https://mem.rglens.com/metrics/star-history-light.svg" alt="GitHub star history" width="100%">
  </picture>
</a>
</details>
