# 05 · 1.11 架构收敛与中长期拆债路线

> 本文件跟踪在完成 `01–04` 立即止血后，围绕 [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md) 与 [docs/ROADMAP-1.9.12-2.0.md](../docs/ROADMAP-1.9.12-2.0.md) 持续推进的深层架构治理任务。

## Phase A — 消除高痛点重复与漂移（本轮立即推进首批）
- [ ] **修复 `plugins/` 35 份手抄 `SKILL.md` 漂移**：统一 `claude`/`codebuddy`/`codex`/`copilot`/`cursor` 下的 `memorix-memory/SKILL.md`（修正 `codebuddy` 串入 Claude Code 提示与缺失 `memorix_graph_context`），并修复 `src/integrations/registry.ts` 中 `claude-code.ts` / `cursor` / `opencode` 路径契约不一致。
- [ ] **补齐 LLM Provider 遗漏**：修复 `src/multimodal/image-loader.ts`、`src/dashboard/server.ts`、`src/cli/tui/ConfigureView.tsx`、`src/config/yaml-loader.ts` 遗漏 `atlascloud` / `litellm` 的散弹式缺口，抽提共享 Provider 元数据表作为单一数据源。
- [ ] **消除 Dashboard 双份后端（1,025 行重复）**：抽提 `src/dashboard/api-handler.ts`，由 `src/dashboard/server.ts` 与 `src/cli/commands/serve-http.ts` 共享同一套路由实现（后续逐步迁移）。

## Phase B — 1.11 P2 统一权威写入管线与 Outbox 全覆盖
- [ ] 将 `importFromJson`、`sync/store-port`、`cleanup`、`consolidation`、`retention`、`deduplication`、`migrateProjectIds`、HTTP/Dashboard 删除全部纳入统一 canonical write + `observation-project` / `vector-backfill` outbox，并让 `observation-project` worker 支持删除下游 LanceDB/Evidence/CodeGraph 残留。
- [ ] 为 `CodeGraphStore`、`GraphSqliteStore`、`EvidenceCardStore`、`LongTermMemoryStore` 写事务统一接入 `retrySqliteBusy`；为 LanceDB 写操作增加跨进程锁保护。

## Phase C — 1.11 P1/P3 内核填实与巨型文件拆解
- [ ] 将 `FTS`/`Orama`/`CodeGraph`/`Lance` 四个 `DerivedView` 适配器真正接入生产生命周期与 `DerivedViewRegistry`（修复 `DerivedView.close()` 不得误关共享权威 SQLite 连接）。
- [ ] 将 `orama-store.ts`（2,003 行）中的排序/准入/渐进披露策略逐步收编到 `RetrievalFacade`。
- [ ] 按领域拆分 `src/server.ts`（5,896 行）的 48 个工具注册模块，并将 170+ 处散落 `process.env` 收敛进不可变 `RuntimeContext`，解除 HTTP 控制面 `withBusinessRuntimeQueue()` 全局串行瓶颈。
- [ ] 梳理 `packages/*`（Pi fork）与 `src/media/` 边界，评估冻结半成品 `@opentui/react` TUI 并纳入 workspace 测试进 CI。
