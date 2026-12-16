# 术语（GLOSSARY）

> 状态：draft · 2026-12-16（SDK 会话已删除；TUI 是本 fork 唯一的 Session 形态）
> 上游通用术语见 `CONTEXT.md`；与 fork 不一致的以本文件为准。

| 术语 | 定义 | 关联 |
|---|---|---|
| **Session** | 一条 Claude Code CLI 对话。在 claude-ui 中表现为 TUI Session（有 TUI 记录）或外部终端对话（无记录、只读）。不再有 Session kind 或 Engine 之分。 | C13、R15 |
| **TUI Session** | 本 fork 唯一由 claude-ui 管理的 Session：由 tmux + PTY 承载、在会话区渲染真实 Claude Code TUI。拥有 Session ID、Claude Session ID、Working Directory、Attach PTY、Live Output、Replay。 | C1、R1 |
| **外部终端对话** | 没有 claude-ui TUI 记录、只有 Transcript 的 Session（含旧 SDK 时代产生的 transcript）：列表中的只读行，可 Continue in TUI 接管。 | C5、R15 |
| **Claude Code CLI** | 由 `PATH` 或 `CLAUDE_UI_CLAUDE_BIN` 解析的真实 `claude` 可执行文件；TUI Session 驱动的唯一 harness。 | R10、R17 |
| **Attach PTY** | 每个 TUI Session 唯一的外层 PTY，用于把键盘输入送给 tmux，并让窗口尺寸跟随浏览器。 | C3、C4 |
| **Live Output** | 从 `pipe-pane` FIFO 读到的 pane 原始字节流；追加到 RingBuffer 并广播给订阅者。 | C7、R2 |
| **Replay** | 新 Attach 或重连时先发送的最近 Live Output / 屏幕快照；客户端清屏后写入。 | R2 |
| **Terminal Size** | 终端列数/行数。只有一个来源：Attach PTY 的 size；多客户端时最新一次 Resize 生效。 | C4 |
| **Transcript** | Claude Code 写在 `~/.claude/projects/<encoded-cwd>/<claudeSessionId>.jsonl` 的对话记录；只读，是消息/工具调用/图片的语义来源（由本 fork 的自写只读层解析）。 | C5、R5 |
| **Hook Event** | Claude Code 在生命周期中回调的事件：SessionStart、PreToolUse、PermissionRequest、UserPromptSubmit、PostToolUse、PostToolUseFailure、Stop、SubagentStop、SessionEnd 等。 | C6、R5 |
| **Activity** | 由 Hook Event 推导的会话活动状态：running、needs_input、idle、error；驱动 sidebar/标签状态。 | R13 |
| **Semantic Side Channel** | 用 Transcript + Hooks 提供结构化语义的旁路；不是终端屏幕解析。 | C2、R5 |
| **Permission Card** | 由 `PermissionRequest` hook 生成的网页审批卡；只读展示，不抢答，TUI 自己弹窗。 | R5 |
| **Interactive Command** | 只在真实 Claude Code TUI 中提供的斜杠命令，例如 `/ship`、`/steward`；claude-ui 的 TUI Session 可以使用。 | C1、R3 |
| **Shell Terminal** | 上游的纯 shell 终端实体，不是 Session；有自己的 PTY/Replay/输入，不与 TUI Session 混淆。 | R7 |
| **RingBuffer** | 有界的 Live Output 环形缓冲；按换行/ESC 边界裁剪，供 Replay。 | C7、DESIGN §8 |
| **Backpressure** | 慢客户端/慢 PTY 时的丢弃与重试策略；不得阻塞会话。 | C7、DESIGN §8 |
| **Session State** | 基态 `running` / `needs_input` / `idle` / `exited`；由进程与 hooks 推导。`running` 表示一个回合正在跑；CLI 停在 prompt（含刚启动、`/clear` 后）是 `idle`。`attached`（有订阅者）是叠加的徽标，不参与状态机。 | R1、R13 |
| **Working Directory** | Session 启动时的工作目录；必须在 allowlist roots 内。 | C9、R1 |
| **Claude Session ID** | Claude Code 的会话 ID；用于 `--session-id` / `--resume`。 | R1、R6 |
| **Session ID** | 本服务的稳定 Session 标识；用于 tmux 名 `ccui_<id>`、metadata、API。 | R1 |
| **P0 / P1 / P2 Parity** | P0=布局/视觉一致；P1=交互一致；P2=会话区终端例外；已删除的 SDK UI 不参与对比。 | R8、A4 |