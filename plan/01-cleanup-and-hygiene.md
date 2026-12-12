# 01 · 工作区卫生、冗余目录清理、规则重写与专属 Skills 建设

## 目标
彻底清理 Codex 长期迭代遗留的脏现场、过期工作区与误导性规则，建立面向长期迭代与社区维护的干净开发环境。

## 任务清单

### 1. 外部与仓库内冗余清理
- [x] 注销并清理遗留 Git worktrees（旧 `recovered` / `release-1.10.3` 等）。
- [x] 清理工作区父目录下的冗余旧版本/测试/归档副本目录与一次性 smoke 临时目录（不触碰主仓库与其他独立项目）。
- [x] 清理主仓库根目录散落的 `.tmp*`、`*.log`、`tmp-*` 临时文件。
- [x] 对齐本地 `main` 到 `origin/main`，清理已合并及过期本地开发分支。

### 2. 修复腐化规则与冲突文档
- [x] 重写 `.windsurfrules`，移除“无 SQLite / JSONL 主存储 / Node 20+”错误指令。
- [x] 移除过时的 `.agents/skills/windsurf-*` 规则技能，新建 3 个与 v1.11+ 对齐的专属项目 Skills：
  - `.agents/skills/memorix-dev-standards/SKILL.md`
  - `.agents/skills/memorix-community-triage/SKILL.md`
  - `.agents/skills/memorix-release-ops/SKILL.md`
- [x] 对齐 `GEMINI.md` 与 `AGENTS.md` / `CLAUDE.md`（明确 `memorix_session_start` 为可选，默认优先 `memorix_project_context`）。
- [x] 修正 `README.md` 开发启动命令顺序（先 `npm run build` / `build:workspaces` 再 `lint` & `test`）。
- [x] 清理 `.npmignore` 与 `package.json#files` 之间的矛盾条目。
- [x] 更新 `docs/DEVELOPMENT.md`、`docs/KNOWN_ISSUES_AND_ROADMAP.md`、`docs/AGENT_OPERATOR_PLAYBOOK.md` 和 `ACTIVE_WORK.md` 的过时版本号与矛盾段落。

### 3. 本地 Dogfooding 恢复
- [x] 将本机 Antigravity Memorix 插件连接至本地最新构建产物，确保开发期间可用 Memorix MCP 实战自测。

## 验收标准
- `git status` 与 `git worktree list` 干净，本地仅保留必要活跃分支。
- 所有规则文件之间零架构冲突，不再出现“no SQLite”或 `gray-matter` 误导。
