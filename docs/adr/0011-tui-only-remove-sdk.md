# ADR-0011：TUI 是唯一的 Session 形态（删除 SDK 会话并硬分叉）

- 状态：draft（2026-12-16 盘问确认，评审后 accepted）
- 日期：2026-12-16
- 关联：取代 [ADR-0004](0004-keep-upstream-shell-and-daemon.md)、[ADR-0006](0006-add-tui-session-mode.md)、[ADR-0010](0010-upstream-pin-and-rebase.md)；约束 C1、C5、C10、C13；[SESSION-KINDS.md](../architecture/sessions.md)

## 背景

上游 `agent-deck` 的会话引擎、协议和 UI 围绕 Claude Agent SDK 与 OpenCode Engine 构建；本 fork 原先保留 SDK 会话作为兼容模式（ADR-0006），并承诺改动隔离、每月 rebase（ADR-0004/0010）。

实际使用中 TUI 是唯一需要的形态：

- `/ship`、`/steward` 等 **Interactive Command** 只在真实 TUI 中存在，SDK 会话看不到；
- 两套会话路径（kind、handoff、双列表、SDK 设置与组件）带来持续的维护与 UI 分支成本；
- SDK 的 `listSessions()` 每次调用让 daemon RSS 永久增长约 4 MB（`packages/daemon/src/server.ts:1785`），全量扫描 5900 条 transcript 约 1.3 GB（现靠分页/复制 hack 缓解，未根治）；`session-scan` worker 还在进程内再加载一份 SDK；
- 删除上游核心功能后，无法继续“上游公共行为不变、每月 rebase”的承诺。

## 决策

1. **会话形态**：删除所有 `kind=sdk` 的 Engine——Claude Agent SDK 会话与 OpenCode 1/2 引擎；**TUI Session 是唯一的 Session 形态**。不存在 Session kind、handoff、composer 或 SDK 兼容模式。
2. **随 SDK 删除的能力**：composer、SDK timeline、prompt queue、auto-continue、quick compact / cold cache、orchestration / worker、inline task、aside、discussion、back marks、fork 子代理、终端访问 MCP、daemon MCP server、handoff、归档/标签、SDK 模型/命令/config 查询、plan usage / usage ring。
3. **保留**：TUI Session（tmux + Attach PTY + FIFO/RingBuffer + Transcript/Hooks 旁路 + 只读语义面板/图片/权限卡）、Shell Terminal、files/git/graph/worktree、共享 settings、addons、通知、sides/launcher、PWA。
4. **数据与旧 transcript**：
   - 启动时删除废弃的 `transcript-kinds.json` 与 `sessions.json`；旧 `settings.json` 中被删字段读取时忽略、保存时丢弃；
   - 不写、不删、不改写任何 Claude transcript（C5）；
   - 没有 TUI 记录的 transcript（包括以前 SDK 产生的）一律作为**外部终端对话**行出现在唯一会话列表：只读、可查看 transcript/图片；未被活跃 CLI 持有时可 **Resume** 接管；不能 rename/restart/close；Delete 隐藏会话（ADR-0034）。
5. **协议按 TUI-only 清理**（字段可变）：删除 `mode: "sdk" | "tui"`、`engine`、`model`、`permissionMode`、`effort`、`permissionModes`、`agent`、`capabilities`、`linkedSessionId`、`coordinator*`、`archived`，`tuiState` 并入统一状态 `running/needs_input/idle/exited`，`externalTui` 更名为 `external`；保留 `cliSessionId`、`title`、`lastActivity`、`transcript`、`terminalId`。删除 `tui.handoff`、`session.rename/delete/archive` 与全部 SDK 专属消息/事件；唯一列表由图 `session.list` 提供；只读 Transcript 渲染继续用 `Part` 模型与 `tui.transcript`。
6. **自写 transcript 读取层**：新增只读本地模块替代 SDK 的 `listSessions` / `getSessionInfo` / `getSessionMessages` / `listSubagents` / `getSubagentMessages`，覆盖列表扫描（head/tail 元数据、增量 patch）、主链拼接、锚点分页、子代理 `subagents/agent-*.jsonl`、图片引用、`resumeTarget`/外部行探测；不做 rename/delete/fork/tag/archive 写操作；删除 `session-scan` 的 SDK worker。
7. **Claude CLI 来源**：从 `PATH` 解析 `claude`（保留 `AGENT_DECK_CLAUDE_BIN` 覆盖）；版本显示/更新使用该二进制；找不到时报 `claude_missing`；不再通过 SDK 平台包内置 CLI。
8. **外围功能**：
   - Git commit message 生成保留，改为一次性 `claude -p` 调用；保留 `commitMessageInstruction`（全局+项目）与 `commitMessageModel`（默认 haiku）；删除 Engine 选择器、OpenCode model、warm 开关/进程；取消时 abort 子进程；
   - Claude 账号切换保留：TUI 启动时向 tmux 注入对应凭据环境变量；
   - MCP / plugins / skills / marketplace 配置对话框保留：自写最小 CLI control 通道客户端（或 CLI 子命令）替代 SDK `openQuery`，不再依赖 SDK；
   - plan usage / usage ring 删除（SDK control API，TUI 无数据源）。
9. **UI**：单一列表（无 `TUI | SDK` 分段控件、归档视图、EngineTag、kind 徽标、handoff 入口）；新建会话始终是 TUI 启动块；删除 SDK 专属设置行、项目覆盖项与组件；旧 SDK tab/hash 若对应 transcript 则重映射到外部终端对话行，否则移除；旧侧栏 kind 与 SDK view cache 丢弃。
10. **上游关系**：正式硬分叉，已放弃 upstream。移除 `upstream` remote；本 fork 以 `main` 为唯一基线独立演进，不再同步、rebase 或 cherry-pick 上游改动；上游文档（`docs/spec.md`、`docs/site/`、`docs/adr/`）仅作历史参考，与 fork 不一致处以下 `docs/` 与根 `CONTEXT.md` 为准。上游 ADR 0018/0017 不再适用于本 fork。

## 为什么

- TUI 是唯一能运行 `/ship`、`/steward` 的形态；保留 SDK 会话只增加维护与 UI 分支成本，没有产品收益。
- 删除 SDK 同时消除 `listSessions()` 的 RSS 泄漏与全量扫描内存尖峰、移除二次加载 SDK 的 worker 与大量平台依赖。
- 删掉上游核心功能后，继续宣称“改动隔离、每月 rebase”是不诚实的；硬分叉是正确的记录方式。

## 后果

- daemon 不再依赖 `@anthropic-ai/claude-agent-sdk`、`@modelcontextprotocol/sdk`、`@opencode/client`；安装包变小，但 Claude Code CLI 需要用户另行安装并登录。
- 新增代码集中在自写 transcript 读取层、最小 CLI control 通道、commit message 一次性调用与账号环境注入。
- 上游 SDK 相关修复/功能不再自动继承；需要时手工移植。
- 协议、前端组件、设置、测试减少一大块；验收需覆盖旧数据迁移、外部行行为与配置通道。
- 外部行不可 rename；Delete 隐藏会话直到 CLI 自身清理 transcript（ADR-0034），transcript 保持只读（C5）。

## 备选

- **保留 SDK 会话作为兼容模式（原 ADR-0006）**：维持两套会话路径、双列表与 handoff，与 terminal-first 目标不符。
- **保留 OpenCode Engine**：TUI 之外的第二种 Engine，仍需 chat/composer UI 与整套设置。
- **继续每月 rebase**：删除上游核心功能会让冲突集长期膨胀，不可持续。

## 证据

- 2026-12-16 盘问确认全部决策：删除范围、硬分叉、旧数据归属、外围功能、CLI 来源、配置 UI、单一列表、tab 迁移、外部行只读、commit message 设置、transcript 读取层。
- `packages/daemon/src/server.ts:1785` 注释：SDK `listSessions()` 每次调用 daemon RSS 永久增长约 4 MB；`packages/daemon/src/session-scan.ts`：5900 条 transcript 约 1.3 GB，现靠分页与 slice 复制缓解。