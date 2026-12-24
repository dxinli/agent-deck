# Changelog

## 7.0.0

破坏性改名：`claude-code-ui` → `agent-deck`。产品现在同时跑 Claude Code / Codex / Pi 三种 CLI，并能把多台机器挂在同一个 Hub 下，旧名字不再成立。

### 改名

- 包 / 命令：`agent-deck`（旧 `claude-ui`）；workspace scope `@agent-deck/*`
- 配置目录：`~/.config/agent-deck`（旧 `~/.config/claude-ui`）；Windows `%APPDATA%\agent-deck`
- 环境变量：`AGENT_DECK_*`（旧 `CLAUDE_UI_*`）
- tmux 会话前缀：`adeck_<id>`（旧 `ccui_<id>`）
- addon：SDK 文件 `agent-deck-addon.{js,d.ts}`，manifest 字段 `agentDeck`（旧 `claudeUi`）
- git config：`branch.<name>.agentDeckCreated`（旧 `claudeUiCreated`）
- 桌面/快捷方式/应用名：`Agent Deck`；WebSocket subprotocol `agent-deck`
- 自更新的包名改为 `agent-deck`（本项目不发布 npm 包，查不到即不提示更新）

### 迁移（一次性）

- 7.0.0 发布时带一个一次性迁移脚本 `scripts/migrate-from-claude-ui.mjs`（`--dry-run` 预览）：停旧 daemon 后运行。搬 config 目录、把在跑的 tmux 会话 `ccui_<id>` 改名 `adeck_<id>`、改写已装 addon 的 `addon.json`、改写 `projects.json` 里各仓库的 git config 标记。每台 Side 各跑一次。**迁移完成后，脚本与网页端的一次性片段已从代码库删除（见 7.0.0 的提交）。**
- 网页端曾在加载时一次性把 `claude-ui.*` 的 localStorage key 拷到 `agent-deck.*`（token、标签页、草稿、主题不丢）；迁移完成后这段代码也已删除。
- 旧会话不丢：CLI 进程在 tmux 里，停止 daemon 不会杀它们；transcript 仍在 CLI 自己的目录里。daemon 起来后会认领改名后的会话。
- 手动一步：shell / systemd 里的 `CLAUDE_UI_*` 改成 `AGENT_DECK_*`。

### 文档

- 文档全部按当前代码重写为中文：`AGENTS.md`（由 `CLAUDE.md` 导入）、`README.md`、`CONTRIBUTING.md`、`CONTEXT.md`（术语表，清掉实现细节）、`docs/architecture/`、`docs/reference/`、`docs/testing.md`、`docs/agents/`。
- 删除上游遗留文档：`docs/spec.md`、`docs/site/`（VitePress 站点与 `docs` CI workflow 一并移除）、上游 ADR。
- fork 的 ADR 原号搬到 `docs/adr/`（0001–0016）；仍有效力的上游决策重新记录为 ADR 0018–0028（中文）；新增 `ADR-0017`（本次改名）。
- 删除已过时的外围文档：`packages/daemon/scripts/README.md`、`packages/web-svelte/{PORTING,MARKDOWN-SPIKE}.md`、`src/stubs.md`、`.claude/skills/implement-issue/`。

### 其它

- 移除未使用的 `jsonc-parser` 依赖；移除 `vitepress` / `vitepress-plugin-llms` 与 `docs:*` 脚本。
- 补上测试环境缺的 devDependency `jsdom`（`npm ci` 后 web 测试可跑）。
- 修复：git.ts 读 Created branch 标记时用了小写键名，与写入的 `agentDeckCreated` 大小写不一致。
