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

## Phase B — 1.11 P2 统一权威写入管线与 Outbox 全覆盖
- [ ] 将 `importFromJson`、`sync/store-port`、`cleanup`、`consolidation`、`retention`、`deduplication`、`migrateProjectIds`、HTTP/Dashboard 删除全部纳入统一 canonical write + `observation-project` / `vector-backfill` outbox，并让 `observation-project` worker 支持删除下游 LanceDB/Evidence/CodeGraph 残留。
- [ ] 为 `CodeGraphStore`、`GraphSqliteStore`、`EvidenceCardStore`、`LongTermMemoryStore` 写事务统一接入 `retrySqliteBusy`；为 LanceDB 写操作增加跨进程锁保护。

## Phase C — 1.11 P1/P3 内核填实与巨型文件拆解
- [ ] 将 `FTS`/`Orama`/`CodeGraph`/`Lance` 四个 `DerivedView` 适配器真正接入生产生命周期与 `DerivedViewRegistry`（修复 `DerivedView.close()` 不得误关共享权威 SQLite 连接）。
- [ ] 将 `orama-store.ts`（2,003 行）中的排序/准入/渐进披露策略逐步收编到 `RetrievalFacade`。
- [ ] 将 170+ 处散落 `process.env` 收敛进不可变 `RuntimeContext`，解除 HTTP 控制面 `withBusinessRuntimeQueue()` 全局串行瓶颈。
- [ ] 维持对 `packages/*`（Pi fork / `memcode`）、`src/media/`、`src/orchestrate/` 的 Freeze & Isolate 边界（仅维护稳定与安全，90% 精力聚焦 Memory Kernel），v2.0 再评估拆仓。
