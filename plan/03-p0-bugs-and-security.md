# 03 · P0 代码缺陷、安全漏洞与 Hook 阻塞彻底修复

## 任务清单

### 1. Hook 轻量架构修复与 Issue #431 根治
- [x] **消除 `memorix-hook` 多层 `spawnSync` 派生**：从 `tsup.cli.config.ts` 中将 `cli/hook` 与 `cli/hook-runtime` 从默认 4GB `cliBanner` 中解耦（仅保留必要 shebang，不再触发自重启），让 `memorix-hook` fast-path 真正单进程毫秒级返回。
- [x] **修复 Issue #431（Pi）及同类插件（OMP / OpenClaw）同步阻塞**：
  - `plugins/pi/memorix/extensions/memorix.js`：改用轻量 `memorix-hook` 优先（带 fallback）、将非注入类遥测事件（`tool_result`、`agent_end`、`session_before_compact`、`session_compact`、`session_shutdown`）改为**异步非阻塞串行有界队列**（fire-and-forget + 单写者保序 + 队列上限防积压），**移除重复的 `tool_execution_end` 监听**，注入 `__MEMORIX_HEAP=1`。
  - `plugins/omp/memorix/extensions/memorix.js`：同步应用相同的异步有界队列、去重 `tool_execution_end` 与 `memorix-hook` 优先策略。
  - `plugins/openclaw/memorix/hooks/memorix/handler.ts`：将 `spawnSync` 改造为异步 `spawn`（Promise + 超时保护），不再阻塞宿主 async event loop。
- [x] 补充针对 Pi/OMP/OpenClaw 插件及 `memorix-hook` 单进程零重启动的单元测试。

### 2026-12-17 跨层复验

- [x] 发布包启动器从临时安装路径执行，校验 Hook、原生 memcode 与内嵌 SDK。
- [x] SQLite 按 ID 读取、时间线分页、跨进程写入后的懒加载、IPC 范围和 UTF-8 分帧已补充回归测试。
- [x] 编辑事件和启动扫描遵守 `auto_refresh`，普通刷新不执行全库整理。
- [ ] 私密报告渠道已启用。收到可复现材料后再确认 #441 的影响范围和处理结果。

### 2. 核心存储与检索 P0 Bug 修复
- [x] **修复 `resolveObservations()`**（`src/memory/observations.ts`）：
  - 改为**先提交 SQLite 权威事务**（包含 `observation-project` outbox 登记），成功后再更新内存缓存与 Orama 索引。
  - 修复异步向量回调中的删键 bug：统一使用 `makeOramaObservationId(obs.projectId, obs.id)` 替代错误旧键 `obs-${obsId}`。
  - 修复 `largeCorpusLazyMode` 下只查空内存数组导致误报 `notFound` 的问题：在 `!corpusLoaded` 时按 ID 回查 `store.getById(id)`。
- [x] **修复 `largeCorpusLazyMode` 被 `withFreshIndex()` 击穿**：
  - 审查 `compactDetail`、`getTimeline`、`updateObservationAdmission` 等无需全量 Orama 语料的读/写路径，传入 `{ loadCorpus: false }`（或在懒加载模式下优先走 SQLite 直查，避免意外触发 `store.loadAll()`）。
  - 修复 `backfillVectorEmbeddings()` 在 `!corpusLoaded` 时过滤 `status: 'active'` 导致非 active 记录缺失向量被静默丢弃的问题。
- [x] **修复 `CodeGraphStore.recordCodeStateSnapshot()`**（`src/codegraph/store.ts`）：
  - 过期符号删除改为分批 chunk（如每批 400 个 ID），彻底规避 SQLite `too many SQL variables` 崩溃。
  - 移除每次快照清理后在热路径上同步执行全库 `VACUUM` 的高危阻塞（改为仅轻量清理或由独立维护任务显式触发 `compactStorage()`）。
- [x] 修复 `src/store/orama-store.ts:1776` 的 `'core core'` 标签拼写 Bug。

### 3. 配置安全漏洞修复
- [x] **修复 `src/config/toml-loader.ts` 原型污染漏洞**：在 `ensureTable()` 和键写入路径显式拦截 `__proto__`、`constructor`、`prototype`（并使用无原型安全检查），补充恶意 TOML 回归测试。
- [x] **加固 `src/config/dotenv-loader.ts`**：增加显式允许前缀/白名单保护或防止不受信任项目 `.env` 覆盖关键控制面安全变量（如 `MEMORIX_HTTP_ALLOW_UNAUTHENTICATED_BIND`、`MEMORIX_CODEGRAPH_EXTERNAL_COMMAND`），补充安全回归测试。

## 验收标准
- 每个修复项均有对应的红→绿单元测试覆盖。
- `npm run lint`、`npm run build`、`npm test` 全量通过。
