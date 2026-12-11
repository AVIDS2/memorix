# 04 · 社区 PR 审阅集成与 `v1.11.1` 发布准备

## 社区实时清单（2026-12-11 核验）

### Open PRs
1. **PR #434**（`agerescue`）— `fix(memory): keep non-Latin letters in suggested topic keys`
   - **定位**：P0 数据完整性修复（韩/日/俄/印/泰文标题不再坍缩为同一 topicKey 互相覆盖）。
   - **动作**：审阅完整 diff → 本地 cherry-pick/merge 保留作者署名 → 全量测试验证。
2. **PR #435**（`HeyImBG`）— `fix(git): list files of root commits and keep non-ASCII paths verbatim`
   - **定位**：P1 Git Memory 正确性修复（`git diff-tree --root --numstat -z`）。
   - **动作**：审阅完整 diff → 本地合入保留作者署名 → Windows 实机跑真实 git 仓库测试验证。
3. **PR #432**（`octo-patch`）— `feat(ai): register MiniMax M4 for direct Messages requests`
   - **定位**：P2 可选特性（`packages/ai` & `memcode`）。
   - **动作**：单独评估 API 契约、定价元数据与 `packages/ai` 测试及 `pi-upstream.json` 覆盖登记，不强行阻塞 `v1.11.1` 补丁主线。

### Open Issues
1. **Issue #431**（`zeral189`）：Pi 插件同步阻塞 + 重复事件触发。结合 `03-p0-bugs-and-security.md` 完成根治（覆盖 Pi/OMP/OpenClaw 与 `memorix-hook` 单进程化），起草诚恳、技术详实的回复草稿。
2. **Issue #327 / #313 / #49**：维持既定透明边界，不误关。

## 验收标准
- PR `#434`、`#435` 原作者提交完整保留且本地测试 100% 通过。
- 所有计划合入 `v1.11.1` 的改动记录同步回写 `ACTIVE_WORK.md`。
