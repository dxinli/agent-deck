# 术语（GLOSSARY）

> 状态：draft · 2026-12-16（SDK 会话已删除；TUI 是本 fork 唯一的 Session 形态）· 2026-12-18（新增多 CLI TUI Session，ADR-0012）· 2026-12-22（新增 Pi CLI，ADR-0014；GH-87..95 后续能力同步） · 2026-12-23（新增 Spec / Tickets / Artifacts，ADR-0016）
> 上游通用术语见 `CONTEXT.md`；与 fork 不一致的以本文件为准。

| 术语 | 定义 | 关联 |
|---|---|---|
| **CLI** | 一条 Session 运行在其上的交互式命令行 agent：Claude Code CLI、Codex CLI 或 Pi CLI；一条 Session 固定一个 CLI，不切换。不是已删除的 Engine 接口。 | C13、ADR-0012、ADR-0014 |
| **Session** | 一条由某个 CLI（`claude`、`codex` 或 `pi`）承载的对话。在 claude-ui 中表现为 TUI Session（有 TUI 记录，`cli` 创建时固定）或外部终端对话（无记录、只读）。不再有 Session kind 或 Engine 之分。 | C13、R15 |
| **TUI Session** | 本 fork 唯一由 claude-ui 管理的 Session：由 tmux + PTY 承载、在会话区渲染真实 CLI TUI。拥有 Session ID、CLI Session ID、Working Directory、Attach PTY、Live Output、Replay。 | C1、R1 |
| **外部终端对话** | 没有 claude-ui TUI 记录、只有 Transcript 的 Session（含旧 SDK 时代产生的 transcript，或用户自己终端跑的 `claude`/`codex`/`pi`）：列表中的只读行；Claude/Codex 在未被持有时可 Continue in TUI 接管；Pi 在 Linux 上经只读 `/proc` 持有者探测（无法证明空闲时 fail closed）可接管，无 `/proc` 平台只读列出。 | C5、R15、ADR-0014 |
| **Claude Code CLI** | 由 `PATH` 或 `CLAUDE_UI_CLAUDE_BIN` 解析的真实 `claude` 可执行文件，TUI Session 的一种 CLI。 | R10、R17 |
| **Codex CLI** | 由 `PATH` 或 `CODEX_UI_CODEX_BIN` 解析的真实 `codex` 可执行文件，TUI Session 的第二种 CLI；走交互式 TUI，不走非 TUI 驱动。基线 `codex-cli >= 0.179.0` 且 `hooks stable true`。交互式 TUI 由 `codex` 启动，resume 用 `codex resume -C <cwd> <id>`。 | R10、ADR-0012 |
| **Pi CLI** | 由 `PATH` 或 `PI_UI_PI_BIN` 解析的真实 `pi` 可执行文件，TUI Session 的第三种 CLI；走交互式 TUI（默认 fullscreen），不走 `--mode rpc`/`--mode json`/SDK。基线 `pi >= 1.11.0`。新建用 `pi --extension <file> --session-id <uuid>`，resume 用 `pi --extension <file> --session <uuid>`；旁路由每会话 `-e` 扩展上报事件。 | R10、ADR-0014 |
| **CLI adapter** | `CliAdapter` 接口的实现（claude/codex/pi），向管理器与协议提供二进制/版本预检、启动命令、hooks、transcript、live holders、图片附件与能力表；管理器与 UI 按 adapter id 数据分派，不按 CLI 名写分支。Pi 的 `permissionCard`、`subagents`、`accountSwitch` 为固定 gap；`imagePaste` 在 Pi >= 1.11.0 由每会话扩展的受限 `input` 转换支持（只限该 Session uploads、不碰剪贴板）；`continueInTui` 由只读持有者探针可用性决定（Linux `/proc` supported，其他平台 gap）。 | R10、R11、ADR-0012、ADR-0014 |
| **Attach PTY** | 每个 TUI Session 唯一的外层 PTY，用于把键盘输入送给 tmux，并让窗口尺寸跟随浏览器。 | C3、C4 |
| **Live Output** | 从 `pipe-pane` FIFO 读到的 pane 原始字节流；追加到 RingBuffer 并广播给订阅者。 | C7、R2 |
| **Replay** | 新 Attach 或重连时先发送的最近 Live Output / 屏幕快照；客户端清屏后写入。 | R2 |
| **Terminal Size** | 终端列数/行数。只有一个来源：Attach PTY 的 size；多客户端时最新一次 Resize 生效。 | C4 |
| **Transcript** | CLI 写的持久对话记录（Claude：`~/.claude/projects/<encoded-cwd>/<cliSessionId>.jsonl`；Codex：`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`；Pi：`<agent-dir>/sessions/--<encoded-cwd>--/<ts>_<id>.jsonl`，或自定义 `sessionDir` 下的平铺文件，v3 `id`/`parentId` 树）；只读，是消息/工具调用/图片的语义来源（由本 fork 的自写读取层解析；Claude 标题优先级：`custom-title` > `ai-title` > 旧 `summary` > 首条人类 prompt（首行、截断）> 目录名，`last-prompt` 不作标题；Codex rollout 由只读读取层解析，标题先取 `$CODEX_HOME/session_index.jsonl` 的 `thread_name`，再回退首条人类 prompt（首行、截断）> 目录名，child rollout 不入顶层列表，权限请求不在 rollout 中；Pi 默认按文件最后一条 entry 沿 `parentId` 取 active branch，进程内可用带文件 stamp 的 `session_tree` leaf hint 立即跟随 `/tree`（新 entry 失效、重启回退文件末条、非线形分支带 `branchKey`），标题先取 `session_info.name`，再回退首条人类 prompt（首行、截断）> 目录名，内联 base64 图片经 `media` 回放；浏览器上传的图片经每会话扩展 `input` 转换进入 transcript）。 | C5、R5、ADR-0014 |
| **Hook Event** | CLI 在生命周期中回调的事件（由 CLI 适配器按会话注入）：SessionStart、PreToolUse、PermissionRequest、UserPromptSubmit、PostToolUse、Stop、SubagentStop、SessionEnd 等各 CLI 支持的事件（Claude 另有 PostToolUseFailure；Codex 有 PreCompact/PostCompact/SubagentStart/Interrupt，无 PostToolUseFailure；Pi 通过每会话 `--extension` 上报 session_start、session_shutdown、before_agent_start、tool_call、tool_execution_end、agent_settled、ui_prompt_start/end、session_info_changed、session_tree、compaction 与 project_trust 事件，并把本 Session uploads 内的图片路径经受限 `input` 事件转成 image content block，无原生 PermissionRequest）。 | C6、R5、ADR-0014 |
| **Activity** | 由 Hook Event 推导的会话活动状态：running、needs_input、idle、error；驱动 sidebar/标签状态。 | R13 |
| **Semantic Side Channel** | 用 Transcript + Hooks 提供结构化语义的旁路；不是终端屏幕解析。 | C2、R5 |
| **Permission Card** | 由 `PermissionRequest` hook 生成的网页审批卡；只读展示，不抢答，TUI 自己弹窗。Pi 没有内置审批弹窗（`permissionCard` 为 gap）；Pi 的 `Needs input` 来自扩展 UI 提示与项目信任弹窗。 | R5、ADR-0014 |
| **Interactive Command** | 只在真实 Claude Code TUI 中提供的斜杠命令，例如 `/ship`、`/steward`；claude-ui 的 TUI Session 可以使用。 | C1、R3 |
| **Shell Terminal** | 上游的纯 shell 终端实体，不是 Session；有自己的 PTY/Replay/输入，不与 TUI Session 混淆。 | R7 |
| **Spec** | 一份功能需求的文档，由 Matt Pocock skills 的 `grill-with-docs` → `to-spec` 写成 `.scratch/<feature-slug>/spec.md`。与 CLI 私有的 plan mode 无关；UI 的 Spec pane 内部 id 仍为 `plan`。按 Project cwd 作用域，不按 Session 过滤，不跨 worktree 合并。 | ADR-0016 |
| **Ticket** | `to-tickets` 产物中的一个垂直工作单元。存储遵循 `docs/agents/issue-tracker.md`：GitHub issue（`gh`，仓库由 `origin` 运行时解析）或 `.scratch/<feature-slug>/issues/<NN>-<slug>.md`；frontier 为未完成、无未完成 blocker 且未 claim。 | ADR-0016 |
| **Artifact** | HTML 发布物。Claude Artifact 与本地 `.scratch/**/*.html` 在 Artifacts pane 共存并标明来源；本地页只用现有 `fs.htmlPreview` 沙箱预览，不做云端存储。 | ADR-0016 |
| **RingBuffer** | 有界的 Live Output 环形缓冲；按换行/ESC 边界裁剪，供 Replay。 | C7、DESIGN §8 |
| **Backpressure** | 慢客户端/慢 PTY 时的丢弃与重试策略；不得阻塞会话。 | C7、DESIGN §8 |
| **Session State** | 基态 `running` / `needs_input` / `idle` / `exited`；由进程与 hooks 推导。`running` 表示一个回合正在跑；CLI 停在 prompt（含刚启动、`/clear` 后）是 `idle`。`attached`（有订阅者）是叠加的徽标，不参与状态机。 | R1、R13 |
| **Working Directory** | Session 启动时的工作目录；必须在 allowlist roots 内。 | C9、R1 |
| **CLI Session ID** | CLI 的会话 ID（记录与协议中的 `cliSessionId`）：用于 resume（Claude 的 `--session-id`/`--resume`，Codex 的 `codex resume -C <cwd> <id>`，Pi 的 `--session-id`/`--session`）与定位 Transcript；含义随 CLI 变化。 | R1、R6、ADR-0012、ADR-0014 |
| **Default CLI** | 新 TUI Session 未显式指定 CLI 时解析出的 CLI：Project `cli` 覆盖 → 全局 `sessions.defaultCli`（默认 `claude`）→ `claude`；可选值 `claude`/`codex`/`pi`。 | R1、R10、ADR-0012、ADR-0014 |
| **Session ID** | 本服务的稳定 Session 标识；用于 tmux 名 `ccui_<id>`、metadata、API。 | R1 |
| **P0 / P1 / P2 Parity** | P0=布局/视觉一致；P1=交互一致；P2=会话区终端例外；已删除的 SDK UI 不参与对比。 | R8、A4 |