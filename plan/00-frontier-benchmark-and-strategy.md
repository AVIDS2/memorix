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

### 战役一：立刻清屎山 + 治愈“僵尸上下文”体验（当前优先执行）
1. **根治 Autopilot Brief 僵尸注入**：
   - 给 `Previous session` 续接引入严格的**新鲜度窗口**（超过 14 天或已明显过期/版本跨代的僵尸会话不再作为“上一轮进度”强推）；
   - 恢复简报的事实与风险排序优先**高近期权重 + 时间衰减**，禁止半年前的旧记录压过今天刚写入的高价值变更；
   - 空白分区（无内容时的 `Cautions`、`Current project facts`）自动折叠隐藏，杜绝输出空标题污染上下文。
2. **大刀砍除重复代码与防御性垃圾**：
   - 抽提共享 `src/dashboard/api-handler.ts`，直接删除 `src/cli/commands/serve-http.ts` 中复制粘贴的 ~1,025 行重复 Dashboard API 路由；
   - 建立单一权威 **Provider Registry**（替代散落 7+ 文件的硬编码与 7 层嵌套三元表达式）和 **统一 Agent Capability Registry**（合并 4 套枚举 + 单源同步 `plugins/*/skills`）；
   - 系统审计并收敛 `src/` 中 282 处静默吞错 `catch {}`，区分“有回执的预期降级”与“必须暴露的真实故障”。

### 战役二：拆上帝文件 + 纯净原生内核现代化
1. **拆解 `src/server.ts`（5,895 行 → 装配壳 + 领域工具模块）并全面升级原生 MCP v2**：
   - 彻底移除 `modern-mcp-bridge.ts` 的 v1↔v2 进程内套娃桥和 `@modelcontextprotocol/sdk` v1 遗留依赖；
   - 将默认 `micro` MCP 工具面进一步精炼（核心读写/上下文/检索/详情聚焦至最精简的高信噪比接口，避免工具混淆）。
2. **消灭全局可变单例与 220 处 `process.env` 直读**：
   - 引入按 `projectId` 隔离的 `ProjectRuntime` 实例 + 不可变 `RuntimeContext`，彻底拆除 HTTP 控制面的 `withBusinessRuntimeQueue()` 全局串行锁；
   - 将 `FTS / Orama / CodeGraph / Lance` 四个 `DerivedView` 真正接入生产生命周期，所有写/删/同步/合并/导入统一走 P2 Outbox。

### 战役三：前沿代差能力与战略减负
1. **代码驱动的 Bi-Temporal 失效链（`validFrom` / `validUntil` / `supersededBy`）**：
   - Git commit / CodeGraph 检测到 `filesModified` 或绑定符号发生实质变更时，自动标记关联记忆为 `stale/superseded` 并在睡眠整理周期触发重上下文（A-MEM 范式）。
2. **Sleep-Time Consolidation（睡眠整理引擎）**：
   - 利用后台守护进程闲时窗口执行去重、冲突裁决、情节→语义压缩与可执行 Skill 演化，前台读写保持 `<20ms`。
3. **透明可审查投影（借鉴 OpenViking / Basic Memory）**：
   - 提供只读/可控同步的 Markdown / 虚拟路径视图，让开发者能直接审阅、修正或 Git 跟踪核心项目记忆。
4. **本地常驻 IPC Hook 通道（Unix Socket / Windows Named Pipe）**：
   - 后台守护进程存活时 Hook 直接 `<5ms` 零冷启动通信，未存活时无缝回退单进程 `memorix-hook`。
5. **非核心重资产边界定调（已决策：Freeze & Isolate，v2.0 按需拆仓）**：
   - `packages/*`（20.5 万行 Pi fork / `memcode` / 半成品 OpenTUI）、`src/media/`（付费图视频生成）、`src/orchestrate/`（独立编排器）：在 1.11.x 周期保持现有 CLI 兼容并**冻结新增功能投入**，90% 研发火力聚焦核心 Memory Kernel；在 `v2.0` 架构升级窗口再评估拆分为独立伴生包/仓库。
