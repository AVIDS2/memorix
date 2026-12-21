# 06 · v1.13 → v2.0 路线图：公开 Benchmark、Pi 官方薄封装瘦身与具身智能扩展

> **2026-12-17 路线更正**　下文移除四个工作区的方案仅记录 v2.0.0 的历史决策，已由 v2.0.2 的恢复提交取代。当前保留四个私有工作区。后续已统一为 Memcode fork，直接使用 Pi 1.10.0 终端源码并通过扩展接入记忆。下文的官方 Pi 切换入口也已退役。其余工作区按接口兼容性逐项移植。同步流程见 [开发指南](../docs/DEVELOPMENT.md#pi-synchronization-and-package-checks)。

> **建立日期**：2026-12-12  
> **基准版本**：`v1.12.0`（已全渠道上线：npm / GitHub Release / Official MCP Registry）  
> **战略定位**：从“跨 Coding Agent 的时序记忆内核”演进为**端侧通用的本地优先时序记忆内核（Edge-First Temporal Memory Kernel）**，借力当前开源高星社区认可度，平滑打通 **Coding Agent（软件工程）→ Embodied AI / 软硬件边缘设备（物理世界）** 的技术跃迁。

---

## 一、三大演进支柱总览

| 阶段 | 核心目标 | 商业/社区价值 |
|---|---|---|
| **Stage 1 · `v1.13` 实证与体验打磨** | 落地公开可复现的综合 Benchmark 套件 + README 实测数据可视化 + 打磨前 3 分钟“啊哈时刻” | 用硬数据建立同类对比护城河，拉高开源转化率与技术背书 |
| **Stage 2 · `v2.0` 路线 A（Pi 官方薄封装 + 极致瘦身 + 无锁控制面）** | 彻底告别 20 万行 Pi 硬 Fork，将 `memcode` 迁移为基于官方 `@earendil-works/pi-coding-agent@1.10+` 的薄封装/独立伴生包；将 `memorix` 主包从 **15.8 MB 瘦身至 ~3–4 MB**；拆掉 HTTP `withBusinessRuntimeQueue()` 进程级串行锁 | 永久零冲突同步 Pi 官方最新 Feature/模型/TUI；极大降低安装体积与维护负担 |
| **Stage 3 · `v2.x` Embodied Memory Core（具身智能 & 软硬件扩展）** | 抽象领域锚点（Git 仓库 → 通用设备/机器人锚点）、扩展时空与执行结果反馈模型（`spatialContext` + `outcome`）、提供跨语言低延迟 IPC/HTTP/ROS2 记忆桥 | 从饱和的纯软件工具跃升为端侧硬件/机器人可用的记忆底座，复用社区生态与品牌势能 |

---

## 二、Stage 1 · 公开可复现 Benchmark 套件（优先落地）

- **脚本入口**：`scripts/benchmark-v112-suite.mjs`（`npm run benchmark:suite`）与文档 `docs/BENCHMARKS.md`。
- **5 项端到端真实指标（100% 离线可复现，绝无虚构数据）**：
  1. **本地检索延迟**：1,000 条记忆下 SQLite/Orama 精确查询与宽查询 P50 / P95 / P99（ms）。
  2. **Bi-Temporal 抗“僵尸记忆”污染率**：在混入过期/被取代历史结论的数据集上，对比“无时态过滤”与“Memorix Bi-Temporal 默认检索”的过期泄露率（目标 `0%`）及 `asOf` 历史回溯准确率（目标 `100%`）。
  3. **Resident IPC Hook 加速比**：真实启动本地 Named Pipe / Unix Domain Socket 守护进程，实测常驻 IPC 往返延迟 vs 冷启动单进程 Hook 延迟。
  4. **Autopilot Workset Token 压缩比**：对比全量历史记忆灌入 vs Memory Autopilot 有预算 Workset 的 Token 占用节省比例。
  5. **透明 Markdown 投影幂等性能**：首次全量生成 vs 二次增量零写盘耗时。

---

## 三、Stage 2 · 路线 A：Pi 官方薄封装与 `v2.0` 架构瘦身

### 现状审计（2026-12-12）
- `src/` 核心代码对 20.5 万行 `packages/*` 仅有 **2 处耦合**：
  1. `src/cli/memcode-bootstrap.ts` → 加载 `dist/memcode/index.js` / `@memorix/memcode`；
  2. `src/media/minimax.ts` → 从 `@memorix/ai` 导入 `generateImages` 等少数 MiniMax H3 辅助函数。
- 官方 Pi 已发布 `@earendil-works/pi-coding-agent@1.10.0`（`bin: pi`），且我们已维护官方扩展 `plugins/pi/memorix/extensions/memorix.js`。

### 分步平滑迁移（零破坏）
1. **Step 2.1（v1.13 立即落地，向后 100% 兼容）**：
   - 在 `src/cli/memcode-bootstrap.ts` 新增 **Pi 官方薄封装引擎**（`MEMORIX_MEMCODE_ENGINE=pi|bundled|auto`）：检测到本地/全局 `@earendil-works/pi-coding-agent`（`pi`）时，自动以薄封装模式拉起官方 `pi` 并注入 Memorix 官方扩展（`plugins/pi/memorix/extensions/memorix.js`）与项目记忆上下文；未安装时回退内置 `bundled` 引擎。
2. **Step 2.2（解耦 MiniMax 媒体依赖）**：
   - 将 `src/media/minimax.ts` 所用的 MiniMax H3 请求逻辑内聚为 80 行零依赖原生 `fetch` 实现，彻底切断 `src/` 对 `@memorix/ai` 的最后一条依赖线。
3. **Step 2.3（`v2.0` 正式拆仓与主包瘦身）**：
   - 将 `packages/{ai,agent-core,tui,memcode}` 迁出为独立伴生包/仓库 `@memorix/memcode`（直接 `dependencies: { "@earendil-works/pi-coding-agent": "^1.10.0" }`）；
   - `memorix` 主包回归纯粹的 **Temporal Memory Kernel**（目标发布包体 `≤ 4 MB`）；
   - 彻底消除剩余模块级可变单例，拆掉 HTTP `withBusinessRuntimeQueue()` 全局串行锁，升级为真正并发隔离的 `ProjectRuntime`。

---

## 四、Stage 3 · 具身智能（Embodied AI / 软硬件边缘端）扩展架构

### 为什么 Memorix 内核天然适配具身智能？

| 具身智能 / 端侧硬件的核心痛点 | Memorix 现有内核的天然契合点 |
|---|---|
| **端侧离线优先 & 低算力部署**（Jetson / RK3588 / 树莓派 / 工控机断网运行） | 单文件 SQLite 权威库 + WAL + 零外部数据库依赖（无需云端/Neo4j/Docker），原生支持 Linux ARM64 |
| **物理世界高频状态变化**（物体移位、门开合、电池/环境状态改变） | **Bi-Temporal 双时态引擎**（`validFrom` / `validUntil` / `supersededBy` + `asOf`）天然表达物理事实的生命周期，防止过期世界模型误导动作规划 |
| **白天执行不卡顿、充电空闲期自进化**（Embodied Skill Consolidation） | **Sleep-Time 后台反思引擎**（`sleep-reflection`）可在机器人空闲/充电窗口将重复成功或失败的交互轨迹沉淀为可复用 **Procedural Skill** |
| **视觉/音频传感器数据体量大** | **受控多模态资产库**（`src/media/`）按内容哈希外置落盘，主记忆库只存结构化语义与摘要指针，绝不撑爆检索延迟 |
| **C++ / Python / ROS2 实时控制栈跨语言接入** | **本地常驻 IPC（Unix Domain Socket / Named Pipe）+ 本地 HTTP MCP**，控制循环毫秒级读写，无需嵌入 Node.js 进程 |

### 具身扩展的 3 个最小增量抽象（不污染 Coding Agent 体验）
1. **领域锚点抽象（`MemoryAnchor`）**：
   - 抽离 `AnchorResolver` 接口：软件模式继续用 `GitProjectAnchor`（默认零变化）；硬件/具身模式启用 `DeviceAnchor`（以 `deviceId` / `robotId` + `environmentId` 锚定本地 SQLite，不再强制要求 `.git` 目录）。
2. **时空与结果反馈槽位（`EmbodimentMetadata`）**：
   - 在 `Observation` 可选扩展元数据中预留 `spatialContext`（`frameId`, `zone`, `pose`, `anchorEntity`）与 `executionOutcome`（`success | failure | human_corrected`, `rewardSignal`），为具身强化学习（Memory-R1 范式）和视觉语言导航（VLN）提供一等公民数据结构。
3. **跨语言端侧协议与轻量 SDK（`memorix-ipc` / Python & ROS2 Bridge）**：
   - 在现有 `src/hooks/ipc-server.ts` NDJSON 协议基础上演进出通用本地记忆 IPC 通道（`store` / `query` / `invalidate` / `workset`），配套 100 行零依赖 Python 客户端（可直接挂入 ROS2 Node / Isaac / LeRobot / 端侧语音硬件），让硬件开发者 5 分钟拥有工业级本地时序记忆。

---

## 五、Checklist 进度跟踪

- [x] 核查 Pi 官方发布包（`@earendil-works/pi-coding-agent@1.10.0`）与 `src/` 耦合点（仅 2 处）
- [x] **Stage 1**：落地 `scripts/benchmark-suite.mjs`、`docs/BENCHMARKS.md` 与明暗自适应实测对比 SVG（已接入中英文 README）
- [x] **Stage 2.1**：落地 `src/cli/memcode-bootstrap.ts` 官方 Pi 薄封装切换引擎（`MEMORIX_MEMCODE_ENGINE=pi|bundled|auto`）与单元测试
- [x] **Stage 2.2**：解耦 `src/media/minimax.ts` 与 `src/cli/commands/media.ts` 对 `@memorix/ai` 的最后依赖，并新增 `tests/core/no-packages-coupling.test.ts` 零耦合架构守卫
- [x] **Stage 3**：落地通用非 Git `MemoryAnchor`（`src/core/memory-anchor.ts` + SDK `deviceId`/`anchor` 支持）、SQLite 迁移 `1.13-embodiment-metadata`（`SpatialContext` + `ExecutionOutcome` + Sleep-Time 失败/纠偏自动晋升 `procedural` 技能 + Markdown 投影渲染）、跨语言本地 Memory IPC 服务（`src/runtime/memory-ipc.ts` 接入 `serve-http.ts`）与零依赖 Python/ROS2 客户端（`clients/python/memorix_ipc.py`）
- [x] **Stage 2.3（`v2.0.0` 大版本拆仓完成）**：彻底移出 20 万行 `packages/*` 旧 Pi 硬 Fork、`tsup.memcode.config.ts`、`bun.lock` 与冗余 workspace 配置；将 `memorix memcode` 升级为默认对接官方 `@earendil-works/pi-coding-agent` 的纯薄封装，无参交互终端默认进入原生 Memorix Terminal Workbench；主仓 `tests/core/no-packages-coupling.test.ts` 收紧为零白名单架构锁死。
