# Memorix 全局治理与长期迭代计划 (`plan/`)

**2.7.2 候选版**　优先保护同步重试中的隐私和项目隔离。自托管访问、私有捕获同步、中继清理均需单独启用。[远端部署](../docs/REMOTE_CLI.md)与[检索评测](https://github.com/AVIDS2/memorix/issues/592)继续跟踪真实使用反馈。

**2.7.0 maintenance** · [Offline replay](../docs/REPLAY.md) shipped as a preview. Verify provider changes against the shared catalog, CLI, TUI, and credential isolation tests. Track host-specific evidence in [client acceptance](../docs/AGENT_CLIENT_ACCEPTANCE.md).

**v2.6.2**　[日常笔记本](../docs/ASSISTANT.zh-CN.md)和 [Companion SDK](../docs/COMPANION.md) 支持工作和个人场景。验收覆盖重启后找回原话、单独更正时间或地点、临时变更、撤回和过期清理。现有接入默认行为保持不变。

**v2.6.1**　[安装和升级](../docs/SETUP.md#try-one-agent)覆盖跨进程自检、单项目试用、卸载与旧版记忆读取。[个人笔记与修复经验](../docs/LOCAL_CONTEXT_AND_REPAIRS.md)分别按项目授权与测试证据管理。多设备同步和检索修复见[更新记录](../CHANGELOG.md#261---2026-12-27)。

**v2.6.0**　[可信赖的长期记忆](../docs/API_REFERENCE.md#topic-history)覆盖主题修订与恢复、互补证据检索、引用核对、助手控制、冷启动及跨进程回归。评测将证据覆盖与最终回答分开计量。

**v2.5.0**　优先保护用户配置和自定义钩子。以[通用助手 SDK](../docs/COMPANION.md)提供可选记忆，保留原接入默认值。验收覆盖跨进程召回、隔离、更正和撤回。

**v2.4.0**　统一[个人配置与思考等级](../docs/CONFIGURATION.md)，完善[编程工具接入](../docs/CLIENT_COMPATIBILITY.md)，验证项目绑定、主题恢复和代码索引。发布记录见 [ACTIVE_WORK](../ACTIVE_WORK.md)。

**当前主线**　[07 · 可验证工程经验与跨助手协作](07-verified-engineering-experience.md) 负责目标、验证顺序与实施登记。基线为 v2.2.0。历史计划中的完成状态仅适用于当时的交付范围。

**v2.2.0 发布范围**（2026-12-19）聚焦 [MemCode 记忆扩展](../docs/MEMCODE.md#automatic-memory-modes)，
覆盖按轮召回、项目隔离、写入与压缩生命周期、Memcode 离线验收。

**v2.1.0 发布范围**（2026-12-17）包含 Pi 1.10.0 终端同步、记忆扩展、项目隔离、
大库读取、CodeGraph 维护、HTTP 和安装修复。后续版本评估 #49 与 #313 的扩展边界，
不在内核中预置邮件服务或托管后端。#297 单独按社区收录事项处理。

> **建立日期**：2026-12-11  
> **基准版本**：`v1.11.0` (`origin/main` @ `67c5179`)  
> **定位**：Memorix 主仓库的长期工程规划目录，承接“彻底拨乱反正 → `v1.11.1` 质量与体验补丁 → 1.11 内核真落地 → 长期生态演进”的全生命周期计划。公开运行状态摘要仍同步维护在根 [ACTIVE_WORK.md](../ACTIVE_WORK.md)。

---

## 一、计划索引与执行状态

| 编号 | 计划文件 | 核心目标 | 优先级 | 状态 |
|---|---|---|---|---|
| **00** | [00-frontier-benchmark-and-strategy.md](00-frontier-benchmark-and-strategy.md) | 2025–2026 前沿高星同行、权威论文与具身/RL 记忆范式对标及 Memorix 三大战役重塑战略 | 战略锚点 | 全部三大战役已落地 |
| **01** | [01-cleanup-and-hygiene.md](01-cleanup-and-hygiene.md) | 清理外部冗余旧版本/测试目录、Git 过期 worktree/分支、根目录垃圾文件、重写腐化规则/文档并建立 3 大专属 Agent Skills | P0 | 已完成 |
| **02** | [02-ci-and-release-reliability.md](02-ci-and-release-reliability.md) | 根治 macOS CI 15 分钟超时、修复 Windows `ENOTEMPTY` flaky、补齐 `check:plugin-release` 与发布流水线去重 | P0 | 已完成 |
| **03** | [03-p0-bugs-and-security.md](03-p0-bugs-and-security.md) | 修复 `resolveObservations` 权威先提交/删键/懒加载缺陷、`withFreshIndex` 击穿懒加载、`CodeGraph` 同步 `VACUUM` + SQL 变量上限、`toml-loader` 原型污染、`memorix-hook` 多层派生与 Issue #431 (Pi/OMP/OpenClaw 同步阻塞) | P0 | 已完成 |
| **04** | [04-community-and-1.11.1.md](04-community-and-1.11.1.md) | 审阅集成社区 PR `#434`、`#435`、`#432`，闭环 Issue `#431` 并完成 `v1.11.1` 全渠道发布 | P0 | 已完成（npm / GitHub / MCP Registry 全绿） |
| **05** | [05-architecture-convergence.md](05-architecture-convergence.md) | 1.11/1.12 P2/P3 内核真落地与前沿演进（Provider 单一注册表、Dashboard 去重、`server.ts` 领域拆解、原生 MCP v2 去套娃桥、`DerivedViewLifecycle`、全 Store SQLite 重试 + Outbox 闭环、`RuntimeContext` 收敛、Sleep-Time 反思巩固、Bi-Temporal + `RetrievalPolicy`、Markdown 投影视图、本地常驻 IPC Hook 通道） | P1 | 全部完成（`v1.12.0` 已全渠道上线） |
| **06** | [06-v2-roadmap-and-embodied-extension.md](06-v2-roadmap-and-embodied-extension.md) | `v1.13 → v2.0` 公开 Benchmark 实证、Pi 同步与 memcode 内置工作区维护（原拆仓方案已被取代）及面向具身智能/端侧软硬件的 `MemoryAnchor` 与 IPC 扩展 | P1 | v2.0.2 已恢复工作区。本地默认版已同步 Pi 1.10.0 终端源码，记忆通过扩展接入 |
| **07** | [07-verified-engineering-experience.md](07-verified-engineering-experience.md) | 纠正与撤销、受控召回、工作流证据、配对评测、具身与算子试验 | P0 | 第一阶段已实现，真实编程收益待测 |

---

## 二、不可违背的工程红线

1. **SQLite 唯一权威真相**：所有持久化记录必须先提交 SQLite 事务，再刷新衍生视图（Orama / FTS5 / LanceDB / CodeGraph / Evidence）。
2. **最小外科手术原则**：每次改动聚焦明确问题，严禁为单次场景引入过度抽象或破坏既有公共契约（MCP / CLI / SDK / Plugins）。
3. **验证驱动完成**：所有 Bug 修复必须配有可复现回归测试；每次里程碑必须通过 `npm run lint`、`npm run build`、核心与全量测试以及关键 smoke 校验。
4. **隐私与安全卫生**：`ACTIVE_WORK.md` 与 `plan/` 严禁包含本机绝对路径、账号凭据、Token 或私密工作流日志。
5. **社区尊重原则**：合入外部社区 PR 保留原作者 commit 与署名，公开沟通保持诚实、有据可查、尊重边界。
