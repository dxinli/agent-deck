# ADR-0013：标题来源与对话归属（修复会话标题污染）

- 状态：accepted（2026-12-20）
- 日期：2026-12-20
- 关联：修订 [DESIGN.md](../architecture/overview.md) §5/§9/§10、[SESSION-KINDS.md](../architecture/sessions.md) 不变式 I7/I8、[REQUIREMENTS.md](../architecture/overview.md) R13；C5、I1、I2、I5

## 背景

两个 TUI Session 出现相同标题并在 `/clear` 后看似“变成两个”：Continue in TUI 采纳外部对话时，`tui.create` 的 `userTitle` 由客户端声明、daemon 用 transcript `customTitle` 校验；但 `transcript-reader` 把 AI 生成的 `ai-title` 填进了 `customTitle`，于是 AI 标题被冻结为 `userTitle`，`/clear` 后不再重置，旧对话又以相同 AI 标题出现在外部行，再次 Continue in TUI 就产生第二个同标题会话。另有三个结构性问题：四个读取器（transcript 元数据、时间线、Codex、外部行）标题优先级不一致（`last-prompt` 被当标题）；TUI 行的派生标题只采纳一次，AI 标题出现后不更新；已退出 TUI 记录在对话被另一个外部 CLI 接管后仍认领对话，导致正在运行的当前会话从列表消失。

## 决策

1. **标题来源有明确来源与统一优先级**：Claude `custom-title`（用户显式）> `ai-title`（CLI 生成）> 旧 `summary` 行 > 首条人类 prompt（首行、80 字符）> 目录名；`last-prompt` 永远不是标题。Codex `session_index.jsonl` 的 `thread_name` > 首条人类 prompt（首行、80）> 目录名。`CliTranscriptInfo.customTitle` 只来自 `custom-title`，`aiTitle` 单独保存；外部行、TUI 行、Transcript 面板使用同一派生函数。
2. **`userTitle` 只表示显式用户改名**（`tui.rename`）。`tui.create` 不再接受 `userTitle`；Continue in TUI 的标题从被恢复的 transcript 派生，不是用户标题；`/clear` 或对话切换时未设用户标题的行回到目录名并重新派生（派生标题随当前对话更新，不冻结一次）。
3. **对话归属优先于过期记录**：已退出的 TUI 记录若其 `cliSessionId` 被另一个存活 CLI 持有（`heldByAny`，排除该记录自己的 pane pid 与受管 Pi 进程；刚 Close 的会话自身进程短暂残留不算接管），启动对账与漂移轮询移除该记录（清理其 settings/FIFO，不触碰 transcript，I5），对话作为外部终端对话行显示；正在外部终端运行的对话不再被 stale TUI 行遮蔽。
4. **历史数据保守修复**：启动时若记录 `userTitle: true` 且其标题等于同目录某个 transcript 的 `ai-title`、又不是任何 `custom-title`，清除 `userTitle` 并按当前对话重新派生标题；不等于 AI 标题或匹配 custom-title 的用户改名保持不变。

## 后果

- 标题不再因 Continue in TUI 或 `/clear` 被复制/冻结；同一对话在外部行、TUI 行与 Transcript 面板显示一致。
- `/clear` 后旧 transcript 只读保留（可在 CLI 内 `/resume` 找回），但作为当前 TUI Session 的 `previousCliSessionIds` 不再单独列为 External 行（后续修订）；显式 Rename 的用户标题仍跨 `/clear` 保留。
- 外部终端 `claude -r` 接管一个已退出 TUI 会话后，当前会话立即（最迟一个漂移周期）作为外部行出现在列表。
- 测试：`transcript-reader` 覆盖来源区分/`last-prompt`；timeline 覆盖 metadata 标题；manager 覆盖 AI 标题采纳不冻结、`/clear` 重派生、旧记录修复与外部持有者释放。
