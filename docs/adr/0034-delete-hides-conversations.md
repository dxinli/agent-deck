# ADR-0034：Delete 隐藏会话，Transcript 的清除对齐 CLI 自身清理

- 状态：accepted（2026-12-28）
- 关联：修订 [ADR-0011](0011-tui-only-remove-sdk.md) 外部行的 Delete/只读边界；[ADR-0018](0018-transcript-is-the-only-session-store.md)（Transcript 是唯一会话存档）；C5。

## 背景

TUI Session 的 Delete 删的是 Daemon 的记录和 tmux，Transcript 留在磁盘；External terminal conversation 没有 Daemon 记录，行直接来自 CLI transcript 扫描。此前外部行不能 Delete，而 TUI Session Delete 后它的 transcript 仍可能作为 External 行重新出现。

用户要求统一：Delete 之后不管是外部 CLI 会话还是 TUI 会话都从会话列表隐藏、不可恢复；真正的 transcript 删除不由 agent-deck 执行，而是对齐各 CLI 自己的保留清理策略（例如 Claude Code 的 `cleanupPeriodDays`），Daemon 在后台观察 transcript 是否已被 CLI 清理，再做真正的元数据/内存清理。

## 决策

1. **统一 Delete 语义**：
   - TUI Session：先关闭/杀掉 tmux（运行中也可以，和 R15 一致），删除 daemon 记录、settings 与 FIFO。
   - External terminal conversation：只在终端 exited（未被外部 CLI 持有）时提供 Delete；被外部终端持有期间保持只读特例（不提供 Resume/Delete）。
   - 两者都把对应的 CLI conversation id（TUI 的当前 `cliSessionId` 与 `previousCliSessionIds`）写入 `<stateDir>/dismissed-conversations.json`。`session.list` 过滤这些 id，`tui.create resumeSessionId` 拒绝（`session_deleted`），打开的 tab 通过 `sessions.changed {deleted}` 关闭。
   - 会话记录本身不增加 `deleted` 状态字段；不可恢复由 dismissed conversation id 集合保证。
2. **Transcript 始终只读**：Delete 不删除、不改写任何 CLI JSONL（C5）。CLI 终端自己按它自己的保留策略清理 transcript。
3. **后台 housekeeping**：Daemon 定期（默认 5 分钟，测试可调 `housekeepingMs`）用各 CLI adapter 的只读 transcript 存在性检查对齐 CLI 清理：transcript 已消失时移除对应的 dismissed 记录；exited TUI 记录的 transcript 已消失时按空行规则移除记录并广播删除。adapter 的 transcript 存储不可用时保持现状，不误删。

## 后果

- 用户点击 Delete 后，TUI 与外部会话都立即从列表消失且不能被 Resume/收编。
- 被隐藏的 conversation id 会随 CLI 的清理自然收缩，不会永久占用内存/文件；agent-deck 不接管 transcript 生命周期。
- 外部行仍不可 Rename（需要写 transcript 或另建标题覆盖层）；只读特例只保留在外部终端仍持有会话时。
- 存量行为变化：外部 exited 行菜单从 “Continue in TUI” 改为统一的 “Resume”，并增加 Delete；旧测试与文档同步更新。
