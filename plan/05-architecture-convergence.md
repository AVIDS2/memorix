# 05 · 1.11 架构收敛与中长期拆债路线

> 本文件跟踪在完成 `01–04` 立即止血后，围绕 [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md) 与 [docs/ROADMAP-1.9.12-2.0.md](../docs/ROADMAP-1.9.12-2.0.md) 持续推进的深层架构治理任务。

## Phase A — 消除高痛点重复与漂移（已完成）
- [x] **修复 `plugins/` 35 份手抄 `SKILL.md` 漂移**：统一 `claude`/`codebuddy`/`codex`/`copilot`/`cursor` 下的 `memorix-memory/SKILL.md`，修复 `src/integrations/registry.ts` 中 `claude-code.ts` 路径，并新增 `tests/integration/plugin-skills-parity.test.ts` 自动化漂移门禁。
- [x] **补齐 LLM Provider 遗漏**：新建唯一权威 `src/config/provider-registry.ts`，统一替换 `resolved-config.ts` 7 层嵌套三元表达式及多处散落 Provider 硬编码。
- [x] **消除 Dashboard 双份后端重复**：抽提 `src/dashboard/shared-routes.ts`（含严格 `path.relative` 防穿越校验），由 `src/dashboard/server.ts` 与 `src/cli/commands/serve-http.ts` 共享核心路由实现。

## 战役二 — MCP 内核现代化与上帝文件拆解（已完成 · 2026-12-12）
- [x] **拆解 5,896 行 `src/server.ts`**：拆为 90 行薄装配入口 + `src/server/server-context.ts` + `src/server/server-runtime.ts`（合并重复 alias 迁移、前置 `teamStore` 初始化）+ `src/server/tools/` 下 10 个领域模块（48 工具）+ `coercion.ts`，消除 `server.registerTool` monkey-patch。
- [x] **原生 MCP v2 迁移（拆除 v1↔v2 `InMemoryTransport` 套娃桥）**：改造 `src/server/modern-mcp-bridge.ts` 直接复用 `createMemorixRuntime()` 与预编译 `zod/v4` JSON Schema 直连 `@modelcontextprotocol/server` v2 `McpServer`，彻底移除 `LegacyClient` + `LegacyInMemoryTransport` 内存回环；通过全部 4 组协议级 Smoke 与 MCP 2026 Core Conformance。
- [x] **精炼 `micro` 工具面**：将 245 行巨型多模态 schema `memorix_media` 迁至 `lite`+，`micro` 收敛为 8 个低 token 纯代码记忆核心工具，同步更新中英文 README 与全部 profile 测试。

## Phase B — 1.11 P2 统一权威写入管线与 Outbox 全覆盖（已完成 · 2026-12-12）
- [x] 将 `importFromJson`、`cleanup`、`consolidation`、`retention`、`deduplication`、Dashboard 删除全部纳入统一 canonical write + `observation-project` / `vector-backfill` outbox，修复 `tx.enqueueMaintenanceJob` pending payload 更新与失败任务 revive，并让 `observation-project` worker 支持清理已删记录的 `evidence_cards` / `observation_code_refs` / LanceDB 残留。
- [x] 为 `SqliteBackend`、`CodeGraphStore`、`GraphSqliteStore`、`EvidenceCardStore`、`LongTermMemoryStore` 统一接入 `retrySqliteBusy` / `retrySqliteBusySync`。

## Phase C — 1.11/1.12 P1/P3 内核填实与前沿代差能力（已完成 · 2026-12-12）
- [x] 修复 `fts-view.ts` 与 `codegraph/derived-view.ts` 的 `close()` 不得误关共享权威 SQLite 连接；新增 `DerivedViewLifecycle` 接入 `server-runtime.ts` 与 `codegraph-refresh` 生产生命周期。
- [x] 收敛 `memorix_store`、`memorix_project_context`、`deferredInit` 等高频热路径配置读取至不可变 `RuntimeContext`。
- [x] 落地前沿 **Sleep-Time 后台反思巩固引擎**（`src/memory/sleep-reflection.ts`），接入持久化 `MaintenanceJobWorker` 队列实现非破坏、100% 幂等的重复模式提炼（`LongTermMemory` 候选）与过期/被取代证据标记。
- [x] **Bi-Temporal 失效链与 `RetrievalPolicy` 收编**：SQLite 迁移 `1.12-observation-bitemporal` 持久化 `validFrom` / `validUntil` / `supersededBy`，将时间衰减、双时态过滤（`asOf` / `includeExpired`）、准入偏好、已展示降权与 Token 预算裁剪统一收编至 `src/core/retrieval-policy.ts` 与 `RetrievalFacade`。
- [x] **透明可审查 Markdown 投影视图**：新增 `src/memory/markdown-projection.ts` 与 CLI `memorix memory project-md` / `export-md`，支持 YAML frontmatter、双向 `[[wikilinks]]`、Bi-Temporal 字段、Evidence 溯源、`--dry-run` 预览与 `.projection-manifest.json` 幂等增量落盘。
- [x] **本地常驻 IPC Hook 高速通道**：新增 `src/hooks/ipc-protocol.ts`、`ipc-client.ts`、`ipc-server.ts` 并接入 `hook-entry.ts`（10.76 KB）、`commands/hook.ts` 与 `serve-http.ts`（Windows Named Pipe / POSIX UDS），实现先连后读 stdin 零丢失回退与 daemon 单例隔离保护。
- [x] **长期资产治理边界定调（Freeze & Isolate）**：明确 `packages/*`、`src/media/`、`src/orchestrate/` 在 1.11.x/1.12.x 周期仅做稳定维护与小 PR 接纳，90% 研发聚焦核心 Memory Kernel；彻底去除进程级全局缓存/拆仓留待 `v2.0` 架构大版本推进。
