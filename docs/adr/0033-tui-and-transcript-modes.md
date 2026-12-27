# ADR-0033：TUI 与 Transcript 两种互斥视图；Turn navigator 从只读 Transcript 定位

- 状态：accepted（2026-12-26）
- 关联：ADR-0003（Transcript 只读语义旁路）、ADR-0011（TUI-only）、ADR-0028（Svelte 5）

## 背景

用户要在一个 Session 内快速跳到某条自己提过的问题。其他 agent 产品在聊天区右侧放一条纵向导航条（刻度 + 悬停卡片）。

agent-deck 的主区域是真实 CLI 的全屏 TUI（alternate screen）：它只显示当前屏幕，没有稳定的历史消息滚动位置；不变量又禁止抓屏生成语义。因此“点击导航条把真实终端滚到那条提问”无法可靠跨 CLI 实现。原有的 Transcript 是并排只读侧栏，空间不足以承载记录浏览与导航。

## 决定

- 一个 TUI Session 的 main area 采用两种互斥模式：
  - **TUI mode**：真实 CLI 终端占满 main area，只做交互；不显示 Turn navigator。
  - **Transcript mode**：只读 Transcript 占满 main area；终端组件卸载并 detach，CLI 在 tmux 中继续运行（不发送输入和尺寸）；切回 TUI mode 重新 attach 并回放当前屏幕快照。
  - External terminal conversation 只有 Transcript mode；模式不写入 workspace layout。
- **Turn navigator**：Transcript mode 右侧纵向导航条，每个顶层人类 `user_text`（Turn 起点）一个刻度；排除 subagent、系统/harness 注入与 slash command（`user_text.command?: true`），纯图片提问保留；悬停/聚焦显示提问 + 该 Turn 第一条顶层 `assistant_text` 摘要。点击/键盘在 Transcript 内定位：已加载部分用虚拟时间线 reveal，未加载锚点用 `tui.transcript` 的 `anchor` 加载页，`after`/`newer` 向前翻页。`md` 以下（手机）改为 Transcript 右下角浮动按钮打开底部抽屉列表（提问 + 回答摘要，点按跳转并关闭；打开时定位到当前 Turn）：触屏没有悬停，刻度条太窄且预览卡片不可发现。
- **全量提问索引**：reader 的 `PromptIndex` 与 `PartWindow` 吃同一串 `Part`，在现有扫描与 append 中同步构建，并随 reader Entry 共用 16 项 LRU；`tui.transcriptPrompts` 用前缀游标返回 `reset` 或 `updated`/`added` 增量，`transcriptId`/`branchKey`/`epoch` 变化时重置。
- **锚点快路径**：锚点记录文件字节偏移，`tui.transcript` 的 `anchor`/`after` 页优先按偏移做范围转换（O(page)）；Claude 分支/回退链、Pi 非当前分支、Codex 压缩 rollout 等非常规形态回退一次全量扫描。detached 窗口期间 `transcript.changed` 只刷新导航条，`Jump to latest` 回最新页并恢复实时跟随。
- **用户提示词清理**：在 CLI 归一化层剥离系统注入块（Pi 的 `<skill>`，Claude 的 `<system-reminder>`/`<skill>`，Codex 的 harness 消息等）；Transcript 气泡与 Turn navigator 共用清理后的正文，纯注入消息不产生 `user_text`。Transcript 顶部不再显示聚合图片预览条，图片只在各自消息气泡中显示。

## 取舍

- 放弃“在真实 TUI 画面里滚到某条历史提问”：跨 CLI 不可靠，且需要抓屏解析。
- 选择互斥模式而非并排侧栏：Transcript 获得完整宽度；代价是切到 Transcript 时终端隐藏，切回需要重新 attach 和快照重放（tmux 会话不中断，尺寸以最新 Attach PTY 为准）。
- 索引搭现有 reader 扫描的便车、用增量协议和不透明 forward 游标：增加协议与 reader 复杂度，换取无额外全量扫描、悬停零请求和旧锚点范围读；罕见文件形态回退全量扫描。
- 注入块清理放在各 CLI 的归一化层，而不是 UI 模式匹配：CLI 差异各自维护，UI 与索引保持 CLI 无关。

## 后果

- `CONTEXT.md` 增加 **Turn navigator**；`docs/architecture/sessions.md` 与 `protocol.md` 更新。
- 新消息 `tui.transcriptPrompts`；`tui.transcript` 增加 `anchor`/`after` 与回复 `newer`；`user_text` 增加可选 `command`。
- Session header 改为 `终端 | Transcript` 分段切换；Transcript 顶部图片条移除；Turn navigator 含悬停气泡/卡片动画、roving tabindex 与键盘操作，手机端为底部抽屉列表。
- 测试覆盖索引构建/增量、锚点范围读、Transcript 模式切换与 Turn navigator 交互。
