# ADR-0017：产品改名为 agent-deck

- 状态：accepted（2026-12-24）
- 关联：自更新渠道已由 [ADR-0030](0030-github-releases-self-update.md) 取代（“不发布 npm 包”仍有效）

## 背景

`claude-code-ui` 这个名字已经不成立：产品同时跑 Claude Code CLI、Codex CLI、Pi CLI 三种终端 coding agent；一个 Hub 可以把 WSL、Docker、SSH 主机上的 Side 挂到下面；除了 Claude Code 的 UI，还有文件/整机文件系统、git、终端、Spec/Tickets/Artifacts、addons、Relay 之外的多种访问方式。名字把产品绑在了单一 CLI 和"UI"上。

## 决定

改名为 **agent-deck**，一个名字贯穿所有表面：npm 包与 bin（`agent-deck`）、workspace scope（`@agent-deck/*`）、GitHub 仓库（`dxinli/agent-deck`）、展示名（`Agent Deck`）、config 目录（`~/.config/agent-deck`）、环境变量前缀（`AGENT_DECK_*`）、tmux 会话前缀（`adeck_<id>`）、WebSocket subprotocol、addon SDK 文件名与 manifest 字段（`agentDeck`）、git config 标记（`branch.<name>.agentDeckCreated`）、桌面条目与 PWA 名称。

不保留双读兼容：一次性迁移脚本 `scripts/migrate-from-claude-ui.mjs`（7.0.0 发布时提供，迁移完成后已删除）负责把 config 目录搬走、把正在跑的 tmux 会话 `ccui_*` 改名 `adeck_*`、改写已装的 `addon.json` 和仓库里的 git config 标记；网页端一次性拷贝 localStorage 里的旧 key；shell/systemd 里的 `CLAUDE_UI_*` 由用户手动改。旧会话不丢：CLI 进程在 tmux 里，transcript 在 CLI 自己的目录里。

不发布 npm 包：自更新仍查 npm `agent-deck`（查不到即静默无更新），安装走源码构建 + `scripts/release-local.mjs`。

## 后果

- 破坏性升级：版本号 7.0.0；升级必须跑一次迁移脚本（或手动重配）。
- 不再保留 `claude-ui` 别名，也不再有 `@claude-ui/*` 的包名。
- 文档全部按当前代码重写为中文（`AGENTS.md`、`CONTEXT.md`、`docs/`），上游的 `docs/spec.md`、`docs/site/`、上游 ADR 删除；仍有效的上游决策记录为 ADR-0018–0028。
