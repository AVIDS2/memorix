# 02 · CI 提速、macOS 15 分钟超时根治与发布流水线加固

## 根因诊断
1. `package.json#scripts.test` 硬编码 `--no-file-parallelism --maxWorkers=1`，覆盖了 `vitest.config.ts` 中 `main`（并行）+ `sequential`（15 个串行隔离文件）的分层配置。
2. `tests/stress/**` 6 个重型压力测试默认混在 `npm test` 中运行（单文件写入 6,000+ 记录）。
3. 测试中 spawn `dist/cli/*.js` 未注入 `__MEMORIX_HEAP=1`，每次触发双重 Node 冷启动。
4. `tests/server/mcp-discovery.test.ts` 的 `fs.rm` 缺少重试参数，导致 Windows NTFS 清理偶发 `ENOTEMPTY`。
5. `.github/workflows/ci.yml` 缺少 `check:plugin-release` 与明确的 `timeout-minutes`；`publish.yml` 与 `prepublishOnly` 存在全量构建测试重复执行，且 `npm audit signatures` 会因私有 workspace 引用而误报 404。

## 任务清单
- [ ] 将 `tests/stress/**` 从默认 `vitest.config.ts` 的 `main` 排除，新增独立脚本 `npm run test:stress`。
- [ ] 恢复 `npm test` 利用 `vitest.config.ts` 的双项目并行/串行分层（保持稳定并发上限避免 OOM）。
- [ ] 为 `tests/` 中高频 spawn `dist/cli/*.js` 的集成测试注入 `__MEMORIX_HEAP: '1'`，消除双重冷启动。
- [ ] 为 `tests/server/mcp-discovery.test.ts` 的 `fs.rm` 添加 `{ recursive: true, force: true, maxRetries: 5, retryDelay: 100 }`（并同步检查同类清理）。
- [ ] 在 `.github/workflows/ci.yml` 补齐 `npm run check:plugin-release`、`timeout-minutes` 配置。
- [ ] 修复 `.github/workflows/publish.yml` 与 `package.json#prepublishOnly` 的双重执行问题，避免发版流水线重复跑两次全量 build+test。

## 验收标准
- 本地 `npm test` 全量绿灯且执行耗时大幅下降。
- `tests/server/mcp-discovery.test.ts` 连续多次运行 100% 通过。
- `npm run check:mcp-registry` 与 `npm run check:plugin-release` 均通过。
