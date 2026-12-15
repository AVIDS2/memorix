# 00 · 2025–2026 前沿 Agent 记忆与具身智能对标及 Memorix 战略重塑

> **建立日期**：2026-12-11  
> **调研范围**：高星开源同行（`claude-mem` / `OpenViking` / `Hindsight` / `Basic Memory` / `Mem0` / `Zep·Graphiti` / `Letta` / `Cognee`）、2025–2026 权威论文（`A-MEM` / `MemOS` / `MIRIX` / `Sleep-Time Compute` / `Memory-R1` / `MEM1`）、Coding Agent 原生记忆生态与 Context Rot 实证研究。

---

## 一、江湖真实格局：头部高星同行凭什么赢得开发者？

| 项目 | 热度 / 定位 | 核心架构范式 | 给 Memorix 的硬核启示 |
|---|---|---|---|
| **claude-mem** (`thedotmack/claude-mem`) | ~122K+ Stars · Coding Agent 会话记忆 | 零摩擦钩子捕获 → AI 压缩 → 下次会话高信噪比注入 | **少即是多**：极致专注“编码续接与不踩重复坑”，没有背 20 万行无关包袱 |
| **Hindsight** (`hindsightai/hindsight`) | ~65K+ Stars · 自进化记忆 | 提炼可复用过程教训，而非回放原始聊天日志 | 记忆的价值在于**改变下次行为**，不是做全文搜索引擎 |
| **OpenViking** (`volcengine/OpenViking`) | ~43K+ Stars · Context Database | `viking://` 虚拟文件系统 + L0 摘要 / L1 索引 / L2 详情三级加载 | **可审查性**胜过黑盒向量库；渐进披露必须严格分层控 Token |
| **Basic Memory** (`basicmachines-co/basic-memory`) | ~4.9K+ Stars · Local-First MCP | 本地纯 Markdown + wikilinks，人与 Agent 共同编辑并进 Git | 工程师信任“能直接看见、修改和版本控制”的透明记忆 |
| **Zep / Graphiti** | 头部时序图谱引擎 | **Bi-Temporal 知识图谱**（有效时间 + 事务时间，非破坏性失效） | 代码与事实都在高速演进，**覆盖写 = 毁历史，不失效 = 喂毒药** |
| **Letta (MemGPT)** | OS 级 Agent 记忆 | 分层可自编辑内存块 + **Sleep-Time Compute（后台睡眠整理）** | 重型合并、去重、矛盾消解绝不能卡在用户在线热路径 |
| **Mem0** | 通用事实中间件 | 极低延迟（~50ms）增量 `ADD/UPDATE/DELETE/NOOP` 抽取 | 在线热路径必须轻快、预算恒定 |

---

## 二、2025–2026 权威论文与具身/长程智能的 5 大范式跃迁

1. **从“存储检索”走向“Context Engineering & 主动遗忘”（Chroma Context Rot / MEM1 / SWE-bench 实证）**
   - 长上下文在远未撞 Token 上限前就会出现显著 **Context Rot（注意力稀释）**；
   - 未经严格准入与时效校验的“过度检索（Over-Retrieval）”在编码任务中实测是**负收益（净噪音）**；
   - **恒定上下文预算 + 严格弃权门控（Abstention）+ 主动遗忘**才是现代记忆引擎的第一原则。
2. **Bi-Temporal 时效失效与追溯性重上下文（Zep/Graphiti + NeurIPS 2025 A-MEM）**
   - 每条工程事实都绑定 `validFrom / validUntil / supersededBy` 与关联代码快照/文件哈希；
   - 新提交或新决策落盘时，主动回头**重上下文并失效（Retroactive Invalidation）**冲突旧记录，杜绝把半年前的僵尸上下文塞进今天的新任务。
3. **Sleep-Time Compute / Dreaming（Letta / arXiv 2025–2026）**
   - 在线热路径只做 `<20ms` 轻量落盘与快速读取；
   - 实体关联、冲突裁决、记忆压缩、技能提炼、过时归档全部交给**后台闲时睡眠计算**完成。
4. **结果驱动的记忆治理（具身智能 & RL 前沿：Memory-R1）**
   - 用真实的下游任务成败与反馈信号（`helped / conflicted / corrected`）驱动记忆的 `ADD / UPDATE / DELETE / NOOP` 策略，而非僵化的静态正则打分。
5. **MCP 工具面极简主义（2026 Coding Agent 生态共识）**
   - 原生 Auto-Memory（Claude Code `~/.claude`、Cursor `.mdc`、Codex `~/.codex`）的最大死穴是**跨工具信息孤岛**——这正是 Memorix 不可替代的生态位；
   - 但实证表明外部 MCP Server 暴露工具超过 **5 个** 就会引发 LLM 工具选择混淆与延迟上升。默认接入面必须极致克制（≤5 个高频核心工具），高级维护全部沉入 CLI/Dashboard/后台睡眠任务。

---

## 三、Memorix 脱胎换骨战略（3 大战役，重回年轻与领先）

### 核心定位重申
> **Memorix = 跨 Coding Agent 的本地优先、代码证据驱动的时序记忆内核（Cross-Agent Temporal Memory Kernel）。**  
> 专注打赢原生 Auto-Memory 的“跨工具孤岛”与通用记忆的“代码漂移/僵尸上下文”两大死穴，坚决告别 30 万行大杂烩包袱。

### 战役一：立刻清屎山 + 治愈“僵尸上下文”体验（✅ 已完成 · 2026-12-11）
1. **根治 Autopilot Brief 僵尸注入**：
   - ✅ 已为 `Previous session` 续接引入新鲜度窗口、高近期权重与时间衰减、空白分区自动折叠隐藏。
2. **大刀砍除重复代码与防御性垃圾**：
   - ✅ 已抽提共享 `src/dashboard/shared-routes.ts` 消除 `serve-http.ts` 重复路由；
   - ✅ 已建立单一权威 `src/config/provider-registry.ts` 替换多处散落硬编码，并建立 `tests/integration/plugin-skills-parity.test.ts` 消除 35 份插件技能漂移；
   - ✅ 已修复 `resolveObservations`、`CodeGraph`、`toml-loader`、`dotenv-loader`、`memorix-hook` 与 Issue `#431` 等 P0 故障与安全隐患。

### 战役二：拆上帝文件 + 纯净原生内核现代化（✅ 已完成 · 2026-12-12）
1. **拆解 `src/server.ts`（5,896 行 → 90 行薄装配壳 + 10 个领域工具模块）并全面升级原生 MCP v2**：
   - ✅ 已彻底移除 `modern-mcp-bridge.ts` 的 v1↔v2 `InMemoryTransport` 套娃桥，改用预编译 `zod/v4` JSON Schema + `MemorixRuntime` 直连 `@modelcontextprotocol/server` v2，通过全部 4 组 MCP Smoke 与 2026 Core Conformance；
   - ✅ 已将 `micro` 工具面收敛为 8 个高频核心工具（将巨型多模态 `memorix_media` 迁至 `lite`+）。
2. **收敛运行时上下文与衍生视图生命周期**：
   - ✅ 已将高频热路径配置收敛至不可变 `RuntimeContext`，修复 `FTS` / `CodeGraph` 衍生视图 `close()` 误关共享权威 SQLite 漏洞并引入 `DerivedViewLifecycle`；
   - ✅ 所有写/删/去重/合并/留存/清理/导入/Dashboard 删除已全部接入统一 canonical write + P2 Outbox 与 `retrySqliteBusy` / `retrySqliteBusySync` 保护。

### 战役三：前沿代差能力与战略减负（✅ 已完成 · 2026-12-12）
1. **代码驱动的 Bi-Temporal 失效链（`validFrom` / `validUntil` / `supersededBy`）**：
   - ✅ 已落地 SQLite schema migration `1.12-observation-bitemporal`、写入/更新/取代维护、Sleep-Time 过期检测，并将全部双时态过滤与排序衰减策略收编至 `src/core/retrieval-policy.ts` + `RetrievalFacade`（支持 `asOf` 时间旅行与 `includeExpired`）。
2. **Sleep-Time Consolidation（睡眠整理引擎）**：
   - ✅ 已落地 `src/memory/sleep-reflection.ts` 并接入持久化 `MaintenanceJobWorker`（`kind: 'sleep-reflection'`），实现非破坏、100% 幂等的重复模式提炼与过期/被取代证据标记。
3. **透明可审查投影（借鉴 OpenViking / Basic Memory）**：
   - ✅ 已落地 `src/memory/markdown-projection.ts` 与 CLI `memorix memory project-md` / `export-md`，生成带 YAML frontmatter、Bi-Temporal 元数据、Evidence 溯源与双向 `[[wikilinks]]` 的确定性增量 Markdown 视图（`.projection-manifest.json` 保护用户手写文件）。
4. **本地常驻 IPC Hook 通道（Unix Socket / Windows Named Pipe）**：
   - ✅ 已落地 `src/hooks/ipc-protocol.ts`、`src/hooks/ipc-client.ts`、`src/hooks/ipc-server.ts` 并接入 `hook-entry.ts`（仅 10.76 KB）、`commands/hook.ts` 与 `serve-http.ts`，守护进程存活时跳过加载 7.76 MB `hook-runtime.js`，未存活时零 stdin 丢失无缝回退。
5. **非核心重资产边界定调（✅ 已决策：Freeze & Isolate，v2.0 按需拆仓）**：
   - `packages/*`（20.5 万行 Pi fork / `memcode` / 半成品 OpenTUI）、`src/media/`（付费图视频生成）、`src/orchestrate/`（独立编排器）：在 1.11.x/1.12.x 周期保持现有 CLI 兼容并**冻结新增功能投入**，90% 研发火力聚焦核心 Memory Kernel；在 `v2.0` 架构升级窗口再评估拆分为独立伴生包/仓库。
