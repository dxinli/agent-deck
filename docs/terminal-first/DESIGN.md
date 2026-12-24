# 设计（DESIGN）

> 状态：draft · 2026-12-16（TUI-only；SDK 会话已删除，ADR-0011）
> 基线：`main`（硬分叉，已放弃 upstream）
> 关联：[CONSTRAINTS.md](CONSTRAINTS.md)、[REQUIREMENTS.md](REQUIREMENTS.md)、[adr/](adr/)

## 1. 上下文

上游 `agent-deck` 的会话区由 Claude Agent SDK 驱动：`claude-engine.ts` 把 SDK 消息转成 Part/Event，`web-svelte/src/transcript/*` 渲染时间线；OpenCode 1/2 是另外两个 Engine。它们看不到 TUI 内置的 `/ship`、`/steward`，也没有 TUI 的补全和权限弹窗。

本 fork 已删除全部 SDK 会话与 OpenCode Engine（ADR-0011），**TUI Session 是唯一的 Session 形态**：

- daemon 用 **tmux + PTY** 运行真实 `claude`；
- Web 端用 **xterm** 渲染会话区；
- 语义走 **Transcript（只读，自写本地读取层）+ Hooks（尽力而为）** 旁路；
- 上游 Svelte 壳、files/git/worktree、settings（删减后）、addons、通知等保留；
- 不再有 Session kind、handoff、composer、SDK timeline、orchestration 等。

## 2. 架构

```text
Browser
  ├── UI shell（上游 Svelte：sidebar / tabs / panels / settings）
  ├── TUI pane（xterm 6；会话区）
  └── semantic panels（Transcript 时间线/图片；Hooks Activity/Permission）
        │ WS：terminal bytes；TUI 请求/事件（session.list / tui.* / …）
        ▼
Daemon（Node/TS；TUI-only）
  ├── TuiSessionManager ── CliAdapter registry（claude | codex | pi）── tmux (<stateDir>/tmux.sock) ── CLI TUI
  │     （Claude：PATH 或 AGENT_DECK_CLAUDE_BIN；Codex：PATH 或 CODEX_UI_CODEX_BIN；Pi：PATH 或 PI_UI_PI_BIN）
  │     ├── Attach PTY（每 Session 一个）
  │     ├── pipe-pane → FIFO → RingBuffer → WS
  │     └── capture-pane → reconcile / replay
  ├── TuiHooks（per-session settings 注入 + loopback 接收 + 状态机）
  ├── Transcript reader（自写只读：~/.claude/projects JSONL）
  ├── Config client（MCP/plugins/skills/marketplace 的最小 CLI control 通道）
  └── Event stream（WS；仅 TUI/共享事件）
```

## 3. 组件与职责

| 组件 | 位置 | 职责 | 新增/复用 |
|---|---|---|---|
| TuiSessionManager | `packages/daemon/src/tui-session/manager.ts` | 创建/列出/重命名/重启/关闭/对账 | 新增 |
| TmuxAdapter | `packages/daemon/src/tui-session/tmux.ts` | tmux 命令封装、配置、错误映射 | 新增（参考归档 Go 项目） |
| TuiRuntime | `packages/daemon/src/tui-session/runtime.ts` | PTY、FIFO、RingBuffer、订阅者、输入/Resize | 新增，复用 `terminals.ts` 的缓冲/背压思路 |
| TuiHooks | `packages/daemon/src/tui-hooks/` | settings 生成、token、事件解析、权限/活动 | 新增（参考归档 `internal/hooks`） |
| Transcript reader | 新模块（替代 SDK `History`/`session-scan`）；复用 `transcript.ts` 的 JsonlTail/parseJsonl/interleaveRuns；Codex rollout 读取层 `packages/daemon/src/codex-transcript.ts` | 列表、信息、消息分页、子代理、图片、resumeTarget/外部行探测 | 新增只读 |
| Config client | `packages/daemon/src/config.ts` 改造 | MCP/plugins/skills/marketplace 配置对话框（自写 CLI control 通道或 CLI 子命令） | 替换 SDK `openQuery` |
| Protocol | `packages/protocol/src/wire.ts` | TUI-only 会话模型 + `tui.*` 消息 + 共享消息 | 删 SDK 消息/字段 |
| TUI pane | `packages/web-svelte/src/tui-session/` | xterm、header、status、mobile keys、只读 Transcript | 新增 |
| Terminal view | `packages/web-svelte/src/files/terminal-panel-terminal-view.svelte` | xterm 初始化/输入/选择/IME | 抽取复用 |
| Session pane | `packages/web-svelte/src/transcript/session-pane.svelte` | 删除 SDK 分支/组件；TUI 始终走 `tui-session` | 删除 |
| UI shell | `packages/web-svelte/src/chrome/*` | sidebar / tabs / panels / settings | 删 SDK 入口 |
| Server routes | `packages/daemon/src/server.ts`、`dispatch.ts`、`areas.ts` | 请求分发、hook 端点、静态/媒体 | 删除 SDK area/消息 |

## 4. 会话模型与协议（TUI-only）

### 4.1 数据模型

`SessionInfo` / `SessionListItem` 只描述 TUI Session 或外部终端对话；字段按 TUI-only 清理：

```ts
type SessionInfo = {
  id: string;              // TUI Session ID（外部行用 CLI Session ID 作 id）
  cwd: string;
  state: "running" | "needs_input" | "idle" | "exited";
  cli: "claude" | "codex" | "pi"; // 该 Session 的 CLI，创建时固定（GH-50、ADR-0014）
  capabilities: Record<CliCapabilityKey, { supported: boolean; reason?: string }>; // 由 adapter 支持表派生
  terminalId?: string;     // 可 Attach 的终端 id（tui:<sessionId>）
  external?: true;         // 外部终端对话：无 agent-deck 记录，只读
  cliSessionId?: string;   // 拥有的 transcript（/clear 后可变；旧记录的 claudeSessionId 加载时迁移）
};
// SessionListItem 另含 title、lastActivity、transcript 等
```

- 删除字段：`mode`、`engine`、`model`、`permissionMode`、`effort`、`permissionModes`、`agent`、旧 Engine 的 `capabilities`、`linkedSessionId`、`coordinator`/`coordinatorId`/`workerName`、`archived`；`tuiState` 并入 `state`（保留 `exited`）；`externalTui` 更名为 `external`。不再有 `kind` 字段或 `transcript-kinds.json`。GH-50 新增通用 `cli` 与 CLI 能力标记 `capabilities`（键只来自 adapter 支持表）。
- 只读 Transcript 渲染继续使用 `Part` 模型与 `tui.transcript`（`parts: Part[]`、`older`、`title`、`transcriptId`）；`tui.context` 单独返回某个 Session 对话的最新 `ContextUsage`（无 `parts`，从 adapter reader 缓存读取），供 TUI Session header 与 Transcript 面板共用。实时 SDK 的 `Event`/`snapshot`/`session.subscribe` 模型删除。

### 4.2 消息

保留 TUI 与共享消息；删除全部 SDK 专属消息/事件：

```ts
// client → daemon（TUI）
{ type: "tui.create"; name, cwd, cli?: "claude" | "codex" | "pi", resume?: "new" | "last", resumeSessionId? }
{ type: "tui.attach"; sessionId }
{ type: "tui.detach"; sessionId }
{ type: "tui.restart" | "tui.close" | "tui.rename" | "tui.delete"; ... }
{ type: "tui.transcript"; sessionId; cwd?; before?; limit? }
{ type: "tui.context"; sessionId; cwd? }
{ type: "tui.image"; sessionId; n }
{ type: "tui.imagePaste"; sessionId; path } // 先校验该 Session uploads；Claude/Codex adapter 校验/转义后写入 Attach PTY，Pi 写入 [Image #N] 占位符（由每会话扩展 input 转换）；失败不写（prompt 不变）
{ type: "session.list" } // 唯一列表：TUI 记录 + 外部终端对话
// 复用 terminal.input / terminal.resize / terminal.close

// daemon → client
{ type: "tui.attach.result"; sessionId, terminalId, scrollback: string, cols, rows }
{ type: "terminal.geometry"; terminalId, cols, rows }           // 任一视图 resize 后广播给所有订阅者
{ type: "tui.state"; sessionId, state, attached?, activity?, hooks?, hookTrust? }
{ type: "permission"; sessionId, card: PermissionCard }        // 只读
{ type: "permission.resolved"; sessionId, cardId, decision }
{ type: "transcript.changed"; sessionId }
{ type: "sessions.changed"; ... }
```

规则：

- `tui.attach` 先注册 listener（期间输出暂存），再取屏幕快照；先发 `tui.attach.result`（含快照的 `cols`/`rows`），再释放并流式发送 `terminal.output` / `terminal.geometry`，不丢帧也不乱序。
- 输出用 base64；单帧 ≤ 256 KiB；输入帧 ≤ 64 KiB；每 30s ping。
- 错误码：`tmux_missing`、`claude_missing`、`codex_missing`、`codex_version_unsupported`、`codex_hooks_unsupported`、`pi_missing`、`pi_version_unsupported`、`not_supported`、`port_in_use`、`cwd_not_allowed`、`session_not_found`、`resize_invalid`、`pty_write_failed`、`input_backlog`。
  `already_attached` 保留但**不再发送**：R2 允许多个 Attach，同一连接再次 Attach 只替换它自己的 listener（不制造重连失败）。
- 删除的 SDK 消息：`session.create/prompt/bash/subscribe/unsubscribe/page/edits/artifacts/media/setModel/setPermissionMode/setEffort/setAgent/interrupt/cancelContinue/enqueue/dequeue/sendQueued/stopSubagent/backgroundShell/allowDenied/localSettingsFile/alwaysAllowDenied/shellOutput/stopShell/quickCompact/rewindPreview/rewind/rename/delete/archive`、`permission.respond`、`question.respond`、`discussion.*`、`aside.*`、`back.*`、`worker.*`、`artifact.preview`、`models.list`、`claude.account.*`、`opencode.*`、`tui.handoff`、`plan_usage`/`account_usage` 事件。`git.commitMessage`/`git.commitMessageCancel` 保留（改走一次性 CLI）。
- 协议细节随实现更新；本文件是契约的索引。

## 5. 生命周期

```text
create → running ⇄ needs_input → idle
              │                        │
              │（attached 徽标：有订阅者时不改变基态）
              └─ claude 退出 → exited → restart/resume → running
```

- **状态推导**：基态由 hooks + 进程推导——`UserPromptSubmit`/`PreToolUse` → `running`（一个回合在跑）；`SessionStart`（含 `/clear`）→ `idle`（CLI 停在 prompt，不是回合）；`PermissionRequest` → `needs_input`；`Stop`/`Notification idle_prompt` → `idle`；进程死 → `exited`。`SessionStart` 是异步 hook，晚到时不得把正在跑的回合改回 idle（用回合标记区分）。**Esc 打断不发 `Stop`**（CLI 2.1.285 实测：打断不产生任何 hook；新版本 CLI 的 `Interrupt` hook 不注册，因为 2.1.285 对未知事件弹设置警告并跳过），所以回合是否结束另以 **CLI 自己的 holder 状态**为准：`~/.claude/sessions/<pid>.json` 的 `status`（`busy`/`waiting`/`idle`），优先按 pane 的 `pane_pid` 读（唯一对应这个 pane 的 CLI；会话 ID 可能因 resume 与记录不一致），拿不到 pid 时再按会话 ID 找 holder。与 transcript 轮询同频（1 s）读它，`running` 且 `turn` 的会话读到 `idle` 即结束回合（同 `Stop` 的处理：清 activity、记 `stoppedPromptId` 防迟到 `PreToolUse`）；回合开始后 2 s 内不采信，避开 CLI 写 `busy` 前的空窗。`attached`（订阅者 > 0）只叠加徽标，不改变基态。`exited` 以 `SessionEnd` hook 为主信号（立即置位并记退出码），500ms 轮询为无 hook 数据时的安全网；状态机幂等。
- **`/clear` 漂移**：TUI 内执行 `/clear` 后 Claude Session ID 变更，metadata 过期。M1 用 30 s 轮询（仅在有 `running` 会话时）：只有当**本会话自己的 Claude Session ID 已不被存活 CLI 持有**（`/clear` 确已发生）才漂移，且不接管其他记录已拥有的对话（否则两行会显示同一份历史）。对账时以 pane 自己的 CLI holder（`~/.claude/sessions/<pane_pid>.json`）为准修正记录；重启时强制以 transcript 现状为准选 `--resume` 目标。旧对话的 transcript 保留（C5），成为一条带自己标题的外部终端对话行，不继承正在运行的 TUI 行的标题。
- **标题来源与归属**：一条对话的显示标题由只读 transcript 统一派生，所有读者（外部行、TUI 行、Transcript 面板）使用同一优先级——Claude：`custom-title`（用户显式）> `ai-title`（CLI 生成）> 旧 `summary` 行 > 首条人类 prompt（首行、80 字符）> 目录名；`last-prompt` 是用户输入，**不**作标题。Codex：`$CODEX_HOME/session_index.jsonl` 的 `thread_name` > 首条人类 prompt（首行、80 字符）> 目录名。`userTitle` 只由显式 `tui.rename`（M3）设置并冻结；Continue in TUI 从目标 transcript 派生标题，**不把 AI 标题或首条 prompt 冻结为用户标题**，`/clear` 时未设用户标题的行回到目录名并按新对话重新派生。`ai-title` 与 `custom-title` 必须保持来源区分（`customTitle` 只取 `custom-title`）。启动时修正历史上被误冻结为 `userTitle` 的 AI 标题记录（标题等于同目录某 transcript 的 `ai-title` 且不是 `custom-title`），真正的用户改名保留。
- **退出记录与外部持有者**：已退出的 TUI 记录若其 `cliSessionId` 正被另一个存活 CLI 持有（`heldByAny`），不能再认领该对话（否则外部终端里正在跑的对话会被 TUI 行遮蔽，I1/I2）：启动对账和漂移轮询都会移除该记录（释放其 settings/FIFO，不触碰 transcript，I5），该对话以外部终端对话行显示。
- **退出**：`pane_dead` → `capture-pane -p -e` 回填 RingBuffer（若缓冲区不足）→ 记录退出码 → 保留元数据。
- **主动关闭**（`tui.close`，A1）：只对 `running` 生效；杀 tmux、停 runtime，记录/行保留为 `exited`（已知时记退出码），可 Restart，Transcript 不动（C5）。`not_running` 表示已经退出；删除（`tui.delete`）才移除记录。
- **重启**：仅 `exited` 可重启；默认恢复该 Session 的 CLI 对话（Claude：`--resume <Claude Session ID>`；Codex：`codex resume -C <cwd> <id>`），以对账后的实况为准；“新对话”换新 CLI Session ID；重启前杀掉残留 tmux。服务重启不自动 resume 最后对话：对账完成即列在列表，用户手动 Attach。
- **每会话 CLI**：管理器和 UI 不按 CLI 名分支；按记录里的 `cli` 选 adapter。`tui.create` 的 `cli` 可省略，此时按解析出的默认 CLI（Project `cli` 覆盖 → 全局 `sessions.defaultCli` → `claude`）；创建时解析的 CLI 写入记录并保持不变。旧记录/项目默认 `claude`。
- **Codex ID 发现**：新交互式 Codex Session 没有 `--session-id`。启动时只创建 `$CODEX_HOME/thread-writer-locks/<uuid>.lock`；首次 prompt 后写 rollout `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`（首行 `session_meta`）。适配器在后台轮询锁/rollout（快照排除启动前已有文件）并采纳 ID 与 transcriptPath，`/clear` 产生的新 ID 也跟随；排除子代理 child rollout。create/restart 不等待发现；尚无 ID/rollout 时重启按 adapter 的 resume 目标规则处理。
- **对账**（启动时）：
  - tmux 存活 → 以 pane pid 的 CLI holder 修正该记录拥有的 Claude Session ID，再重连 + `capture-pane` 回填（重接一次 pipe-pane，旧 daemon 的 `cat` 先移除）；
  - tmux 已死 → `exited`；死 pane 墓碑 → 记退出码后清理；
  - 无元数据的 `adeck_*` → 收养（读 `pane_current_path`，生成名称；id 取 `adeck_<uuid>` 的 UUID）；
  - 超过 7 天的 `exited` → 清理；
  - 对账**不 attach、不 resume**：会话列在列表里，由操作者手动 Attach。
- **元数据**：`<stateDir>/tui-sessions.json`（0600），只存 Session ID、CLI（`cli`）、名称、cwd、创建时间、状态、CLI Session ID（`cliSessionId`），以及 `exited` 行的退出码/退出时间；tmux 名由 Session ID 派生（`adeck_<id>`），不重复存储。Message 仍是 transcript 的唯一 store。
- **列表（一段对话一行）**：唯一列表由 `session.list` 提供，来自自写 transcript 读取层。TUI 记录行优先（按其 `cliSessionId` 认领 transcript）；没有 TUI 记录的 transcript 作为**外部终端对话**行（`external: true`）出现。不再有 SDK catalogue 重复行、`linkedSessionId` 或 `transcript-kinds.json`。
- **外部终端对话行**：没有 agent-deck TUI 记录的 transcript（包括以前 SDK 产生的、终端 `claude` 直接运行的对话，以及终端直接运行的 `codex` 留下的 rollout）：网页只读 transcript/图片，不能 attach（PTY 不在 daemon 手里）、不能 Restart/Close/Rename/Delete；被活跃终端 CLI 持有时不可接管（Claude 取 holder 的 `busy`/`waiting`/`idle`，Codex 用 `thread-writer-locks/<id>.lock` 的非阻塞 `flock` 探测，不看文件存在），终端退出后点击该行或 Continue in TUI 可直接接管为 agent-deck TUI（`external` + `state: "exited"` 的只读行）。Codex 外部行由多适配器扫描产生（`cli: "codex"` + Codex capability 标记），过滤子代理 child rollout，cwd 必须位于 allowlist roots 内。Pi 外部行同样由多适配器扫描产生（`cli: "pi"`）；Linux 上用只读 `/proc` 持有者探测（`cli/pi-holders.ts`，GH-88）：agent-deck 启动的进程以 `PI_UI_CLI_SESSION_ID` 精确归属，任何未标记终端 `pi`、不可检查 Pi 进程或不确定快照都 fail closed（所有外部 Pi 行 live/只读，Continue in TUI 拒绝 `session_running`）；无可读 `/proc` 的平台 `continueInTui` 为 capability gap，UI 隐藏 Continue，行保持只读。探针不创建/锁定/修改任何 Pi 文件。
- **Continue in TUI**：仅外部终端对话行（未被 live CLI 持有）可用，用 `tui.create { resumeSessionId, cli }` 把已有 transcript 恢复成一个新的 TUI Session；`cli` 取外部行的 CLI，不能被全局默认改写（Codex 走 `codex resume -C <recorded-cwd> <id>`）。另一个活 CLI 持有时拒绝（`session_running`），需先退出它。没有 Continue in SDK，也没有 handoff。

## 6. 数据流

### 6.1 创建

1. 分配 Session ID、Claude Session ID。
2. 写 metadata（0600）。
3. 写 per-session settings（hooks）。
4. `tmux -S <stateDir>/tmux.sock -f <conf> new-session -d -s adeck_<id> -c <cwd> -x 120 -y 36 '<cmd>'`。
5. 建 FIFO（0600），`pipe-pane -o 'exec cat > <fifo>'`。
6. 启动 Attach PTY（最后一次 size），`attach-session`。
7. 订阅者从 PTY/FIFO 读取；Web 端 `tui.attach` 拿 `terminalId`。

### 6.2 Attach

1. 客户端发 `tui.attach`。
2. daemon 先注册 listener（期间输出暂存），再在 tmux 上取当前可见屏幕（`capture-pane -p -e` + 光标 + 应用已启用的 DEC 私有模式）与 pane 尺寸，渲染成一份自包含的 xterm 写入作为 `scrollback`（取不到时回退到 RingBuffer 快照），并在 `tui.attach.result` 里带上快照的 `cols`/`rows`。全屏 TUI 用绝对光标定位增量重绘且快照写入时关闭自动换行，只有与快照同尺寸的 xterm 网格才不会截断内容。
3. 客户端先把 xterm 网格调整到 `cols` x `rows`，再 `reset()` 写入快照；随后才 fit 到自己的容器（尺寸不同则发 `terminal.resize` 让 TUI 重绘，相同则快照已完整）。未激活/隐藏的标签页同样拥有与当前 pane 同尺寸的网格，不需要依赖重新获得焦点时补画。
4. 后续 `terminal.output` 流式发送；客户端发 `terminal.input` / `terminal.resize`，daemon 串行写 Attach PTY / `Setsize`，并把新尺寸作为 `terminal.geometry` 广播给所有已订阅视图，使隐藏标签页与其它窗口的 xterm 网格始终与实时帧一致。
5. `tui.detach` 或 WS 关闭 → 注销 listener；Session 保持运行。

### 6.3 退出与重连

1. 轮询 `pane_dead` / `has-session`（500ms）。
2. 退出 → `capture-pane` 回填 → `tui.state=exited`。
3. FIFO 丢失或 Attach 进程死亡 → 重连一次；连续失败 → `exited`。
4. 客户端断线 → 退避重连（≤30s），先清屏再 Replay。

## 7. tmux 契约

Socket：`<stateDir>/tmux.sock`（私有；惰性启动；daemon 退出不杀 tmux；对账只认注册表内的会话名）。配置文件：`<configDir>/tmux.conf`。

Server options：

```tmux
set -s terminal-overrides ",xterm-256color:smcup@:rmcup@"
set -g history-limit 10000
set -g default-terminal "xterm-256color"
set -g focus-events on
```

Session options（`new-session` 后立即设置；启动对账重连 live 会话时也重设一次，旧 daemon 留下的 `mouse off` 才能被改回。`mouse on` 让探测 tmux `#{mouse}` 的 CLI（Codex）保持鼠标捕获：`mouse off` 时它只发 alternate-scroll 1007，xterm.js 把滚轮转成上下方向键，输入框把它们当作历史记录翻页而不是滚动 transcript）：

```tmux
set -g status off
set -g mouse on
set -g remain-on-exit on
set -g focus-events on
set -g window-size latest
```

命令表：

| 用途 | 命令 |
|---|---|
| 创建 | `tmux -S <stateDir>/tmux.sock -f <conf> new-session -d -s adeck_<id> -c <cwd> -x 120 -y 36 <cmd>` |
| 存在 | `tmux -S <stateDir>/tmux.sock has-session -t adeck_<id>` |
| 附着 | `tmux -S <stateDir>/tmux.sock attach-session -t adeck_<id>`（在 PTY 下） |
| 管道 | `tmux -S <stateDir>/tmux.sock pipe-pane -t adeck_<id> -o 'exec cat > <fifo>'` |
| 取消管道 | `tmux -S <stateDir>/tmux.sock pipe-pane -t adeck_<id>` |
| 是否死亡 | `tmux -S <stateDir>/tmux.sock display-message -t adeck_<id> -p '#{window_width} #{window_height} #{pane_dead} #{pane_dead_status} #{pane_current_path}'` |
| 列表 | `tmux -S <stateDir>/tmux.sock list-sessions -F '#{session_name}'` |
| 截图 | `tmux -S <stateDir>/tmux.sock capture-pane -t adeck_<id> -p -e` |
| 杀死 | `tmux -S <stateDir>/tmux.sock kill-session -t adeck_<id>` |

启动命令（参数必须正确引用；由 adapter 的 `launchCommand` 生成，不按 CLI 名分支）：

```text
Claude 新建: unset PATH; exec "$SHELL" -lic 'cd <cwd> && exec <claude> --session-id <ClaudeSessionID>'
Codex  新建: unset PATH; exec "$SHELL" -lic 'cd <cwd> && exec <codex>'
```

重启时 Claude 用 `--resume <ClaudeSessionID>` 或新的 `--session-id`；Codex 用 `codex resume -C <recorded-cwd> <cliSessionId>`。Codex 只启动交互式 TUI，不使用 `codex exec --json`、app-server 或 ACP。所有参数经统一的 shell quote 函数；禁止字符串拼接。

## 8. PTY、RingBuffer 与背压

- **一个 Session 一个 Attach PTY**；输入串行化；Resize 只改该 PTY（`window-size latest`）。
- `pipe-pane` 把 pane 原始字节写入 FIFO；daemon 读 FIFO，追加到 RingBuffer（并跟踪 DEC 私有模式供 Attach 快照），广播给订阅者。
- **RingBuffer 上限 1 MiB**（可配置）；按换行/ESC 边界裁剪，避免截断转义序列或代理对。
- **输出帧**合并到 ≤ 256 KiB 再 base64；慢客户端的有界队列满时丢弃分块；下次 Replay 恢复。
- **输入队列**上限 1 MiB；超过返回 `input_backlog`，客户端稍后重试。
- **订阅者**：多个 Attach 共享同一 PTY 输出；不复制 PTY。
- **Shell Terminal** 继续用上游 `terminals.ts`，不改它的 owner/limit 语义；它由 `node-pty` 直接持有在 Daemon 内存中，不是 tmux Session，Daemon 重启即结束。HOME Terminal 不复用“所有同 cwd 终端”的列示语义，而是只列示从 HOME Terminal 入口创建、带 `home` 归属的一组 Shell Terminal（同一 Side 的多浏览器共享）；Session 终端面板保持按 cwd 列示但排除 `home` 组。关闭页面只 detach，显式关闭 shell 才结束。首版不引入 tmux 持久化。

## 9. Transcript 旁路

- 路径：Claude `~/.claude/projects/<encoded-cwd>/<cliSessionId>.jsonl`；Codex `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`（首行 `session_meta`）；只读（C5）。
- 自写只读读取层（替代 SDK `History`/`listSessions`/`session-scan`）：列表扫描（head/tail 元数据、增量 patch）、主链拼接、锚点分页、子代理 `subagents/agent-*.jsonl`、图片引用、`resumeTarget`/外部行探测；不做 rename/delete/fork/tag/archive 写操作。
- 复用 `transcript.ts` 的 `JsonlTail`/`parseJsonl`/`interleaveRuns` 与 `claude-catalogue.ts` 的路径/摘要工具；不再通过 SDK 读取。
- 提取：人类 prompt、assistant text、tool call/result、图片块。
- 分页/缓存；文件 mtime 变化 → `transcript.changed`；前端按需刷新。
- 标题：Claude：`custom-title`（用户显式）> `ai-title`（CLI 生成）> 旧 `summary` 行 > 首条人类 prompt（首行、截断 80）；找不到 → 目录名。Codex：`$CODEX_HOME/session_index.jsonl` 的 `thread_name` > 首条人类 prompt（首行、截断 80）> 目录名。`last-prompt` 不作标题；来源字段分开保存（`customTitle` vs `aiTitle`），派生标题可随当前对话更新。
- 不写、不迁移、不删除。
- **Codex rollout 映射**（GH-53，`codex-transcript.ts`）：`session_meta` 提供 `session_id`/`id`；`response_item` 的 `message`（user/assistant）与 `event_msg` 的 `task_started`/`task_complete`/`turn_aborted`/`item_completed`/`token_count` 等映射到共享 `Part` 模型。用户消息按 `item_completed`/`response_item` 去重，过滤 `<environment_context>`、`<skills_instructions>`、`<turn_aborted>`、`<subagent_notification>` 等 harness/内部文本；assistant `AgentMessage` 与 `response_item.message` 按 item id 去重。工具调用优先取 `item_completed` 的 `CommandExecution` 结构化字段（command、aggregated_output、exit_code、status、duration），回退 `function_call`/`function_call_output`。错误与中断映射为 `notice`/`turn_interrupted`，压缩映射为 `compaction`。子代理由父 rollout 的 `CollabAgentToolCall`（`spawn_agent`）加 child rollout（`thread_source:"subagent"`、`parent_thread_id`）构成 `subagent` Part，child parts 带 `parentId`；child rollout 不进入顶层列表或外部行。权限请求**不**落在 rollout 中（只有实时 `PermissionRequest` hook，见 §10），不伪造 Part；用户消息的 `local_image`/`input_image` 映射为 prompt 图片，`view_image`/`ImageView` 映射为 Read 工具卡与图片块，经现有 `media` 通道只读回放（路径仅接受 Codex 自己的剪贴板临时图片，非法或越界路径忽略）。增量读取按 offset + fingerprint 追加，文件重写或形状变化回退整读；截断的最后一行、空文件、缺失目录/文件均按已有完整行优雅降级，不使 daemon 或 Session 失败。

## 10. Hooks 旁路

### 10.1 注入

每个 TUI Session 生成 `<stateDir>/settings/<id>.json`，通过 `claude --settings <path>` 合并：

- `SessionStart`、`PreToolUse`：**异步 command hook**（HTTP hook 不支持 SessionStart；且不能阻塞 TUI）。
- `PermissionRequest`：HTTP hook，`timeout: 5`，卡片纯展示；让 claude 尽快自己弹窗（交互保真是核心价值）。网页审批留作开放问题 10/11。
- `UserPromptSubmit`、`PostToolUse`、`PostToolUseFailure`、`Stop`、`SubagentStop`：HTTP hook，`timeout: 5`。
- `SessionEnd`：HTTP hook，`timeout: 1`。
- 端点：`POST /api/hooks/<sessionId>/<token>`，仅 loopback；token 权限 0600。

### 10.2 事件映射

| Hook Event | 用途 |
|---|---|
| `SessionStart` | Session 进入 running；记录 cwd/模型 |
| `PreToolUse` | Activity=running；工具名/输入摘要 |
| `PermissionRequest` | 生成 Permission Card；等待网页或 TUI |
| `UserPromptSubmit` | 记录 prompt；触发 `transcript.changed` |
| `PostToolUse` / `PostToolUseFailure` | Activity；工具结果摘要；失败标记 |
| `Stop` / `SubagentStop` | Activity=idle；turn 结束 |
| （无 hook：读 CLI holder） | Esc 打断不发 `Stop`；`~/.claude/sessions/<pid>.json` 的 `status=idle` 结束回合（见 §5 状态推导）。`Interrupt` hook 不注册：2.1.285 不认识它，会弹设置警告 |
| `SessionEnd` | Session 退出；清理状态 |
| `Notification` | `notification_type=idle_prompt` → `idle`（CLI 停在提示符）；其它类型不改状态 |
| `SessionEnd` reason `clear`/`resume` | **不退出**：更新 Claude Session ID，等待随后的 `SessionStart`（source `clear`/`resume`） |

一个从未跑过回合的 TUI 会话，只有 `Notification(idle_prompt)` 能说明它在等输入——`Stop` 只在一轮结束后出现，所以缺了它，新建的会话会在侧栏一直显示 running。老版本 CLI 不发这个 hook 时，manager 用 10 s 兜底（`idleAfterMs`）。

M2 的补充（实现事实，不改变上述契约）：

- `SubagentStop` 映射为 `idle`（DESIGN §5）：子代理常在主 turn 继续时停止，侧栏可能短暂显示 `idle`，下一个主线程事件立即回到 `running`。
- Permission Card 的 TTL 为 5 s（与 `PermissionRequest` HTTP hook 的 `timeout` 一致）：到期以 `timeout` 关闭卡片，但 `needs_input` 保留（TUI 的对话框可能仍开着）。网页从不抢答。
- CLI 的 `PermissionDenied` hook（CLI 的 hook 事件列表已包含）在 TUI 拒绝后把打开的卡片以 `deny` 关闭并回到 `running`；`PostToolUseFailure` 是“工具运行失败”，**不**映射为 deny（它按 allow/运行结果处理）。若旧版 CLI 不发送 `PermissionDenied`，卡片只能等 5 s TTL 以 `timeout` 关闭——这是文档化的降级路径。
- `/clear` 的 `SessionEnd reason=clear` 是 Claude Session ID 切换信号，不是 pane 退出；`SessionStart source=clear` 立即接管新 id/transcript，未设用户标题的行标题先回到目录名，新对话的 transcript 标题（自定义/AI/首条 prompt）再覆盖。

### 10.2b Codex hooks（GH-52）

Codex 没有 HTTP hook transport，也没有 `Notification`/`PostToolUseFailure`；按 ADR-0012 兜底方案，在 `$CODEX_HOME/hooks.json` 合并一条**环境变量守卫**的静态 command（12 个 Codex 事件；`SessionEnd` 同步，其余 async，`SessionEnd`/`Interrupt` timeout 3 s，见 `codex-cli-spike.md`），由共享 `codex-hook.mjs` 桥 POST 到同一个 `POST /api/hooks/<sessionId>/<token>`（相同 loopback/token 规则）。每次启动导出 `CODEX_UI_HOOK_SESSION=<sessionId>`，标记文件 `<hooksDir>/codex-<sessionId>.json`（0600）保存 URL/token；普通终端 `codex` 没有该环境变量，桥直接 exit 0。首次需用户在 Codex 的 “Hooks need review” 里信任一次；未信任只降级侧栏，不阻塞 TUI。适配器只读 `$CODEX_HOME/config.toml` 的 `hooks.state` 信任条目来区分“等待信任”与一般降级（`tui.state` 的可选 `hookTrust: "pending"`）：降级时 TUI 头部显示非阻塞信任提示，hook 到达后自动清除；不写入、不预置也不绕过信任。删除/清理会移除标记与仅属于本适配器的 hooks.json 条目。

Codex 事件映射（`codex-hooks.ts`）：`SessionStart`（含 `/clear` 新 id）→ `idle`（晚到不覆盖进行中的回合；`/clear` 采纳新 id 并重置标题/transcript）；`UserPromptSubmit`/`PreToolUse`/`PostToolUse`/`SubagentStart`/`PreCompact`/`PostCompact` → `running` + Activity；`PermissionRequest` → `needs_input` + 只读 Permission Card（无 `tool_use_id`，按工具+输入摘要匹配）；`PostToolUse` 同工具/输入以 `allow` 清卡；`Stop`/`Interrupt`（Esc）→ `idle` 并记 `stoppedPromptId` 防迟到 `PreToolUse`；`SubagentStop` → `idle` + `subagent done`；`SessionEnd reason=other` → `exited`。没有 `PermissionDenied`：拒绝/超时由 `PostToolUse`/`Stop`/`Interrupt`/新 prompt 或卡片 TTL 以 `timeout` 关闭。Codex 失败信号（`PostToolUse` 失败、`PostModelRequest.status=failed`）不新增协议状态：协议自 GH-42 起 `SessionState` 只有 `running`/`needs_input`/`idle`/`exited`，失败仍归 `running`/`idle` 的 Activity。

### 10.3 降级

- Hook 超时/失败/未授权：只更新侧栏为“未知/降级”，不阻塞 TUI。
- 权限由 TUI 自己弹窗；网页 Permission Card **只读**，不抢答。
- 没有 hooks 时：Activity 由 PTY 输出/Transcript mtime 粗粒度推导；不显示 Permission Card。

## 11. UI

- **会话区**：xterm 6 + `@xterm/addon-fit`；WebGL addon 可选；字体/主题沿用上游 terminal 设置。
- **Header**：名称、cwd、连接状态、restart/close；不再有 mode 徽标。
- **Mobile**：Esc/Tab/方向键/Ctrl/键盘屏幕按键栏（键盘键开合 IME；触摸终端本身不聚焦隐藏 textarea，不弹软键盘；按键栏点击不抢焦点）；IME；触摸滚动（单指竖直拖动从第一像素起取消浏览器原生平移/下拉刷新，转成 xterm wheel：全屏 TUI 每行一个 line-mode wheel，滚动条模式用像素；拖动尾随的兼容鼠标事件在捕获阶段吞掉，不聚焦、不向 TUI 发送点击）；粘贴。
- **Sidebar/tabs**：单一会话列表（TUI Session + 外部终端对话）；无 `TUI | SDK` 切换、无归档视图、无 EngineTag/kind 徽标；状态来自 hooks/transcript；多 Session 独立。
- **新建会话**：始终 TUI 启动块（一个启动按钮），无 composer/模型/模式/effort 选择器。
- **已删除 UI**：SDK 会话/时间线/composer/permission 回答/question、orchestration、inline task、aside、discussion、back marks、fork 子代理、quick compact、usage ring、归档、OpenCode/旧 Engine 设置页。Claude 账号设置保留；commit message 保留（走 CLI）；MCP/plugins/skills/marketplace 配置对话框保留（自写 control 通道）；Sending 设置删除，Signal-only 若仍作用于 TUI 只读 Transcript 则保留。
- **图片条**：Transcript 只读。
- **Parity**：P0/P1/P2 见 REQUIREMENTS R8（删掉的 SDK UI 不在对比范围）。
- 复用 `terminal-panel-terminal-view.svelte` 的 xterm 初始化、选择、复制/粘贴、`ResizeObserver` 逻辑；抽成共享 `terminal-view`，避免复制两份。
- **Filesystem tab / HOME Terminal**：标题栏按 Filesystem、Terminal 顺序放两个无文字图标入口，tooltip 分别为 `Filesystem` 与 `Terminal (HOME)`；窄屏沿用 `max-sm:hidden`，由命令面板提供 “Open filesystem / Open terminal at HOME”，不新增全局快捷键。Filesystem 为每台 Side 一个 standalone main-area tab，首次打开在 Side 的 HOME，树内使用从 `/` 开始的绝对路径面包屑、HOME 快捷按钮和“上一级”，首版不提供自由输入路径框，也不加浏览器式后退/前进历史；目录与最近位置按浏览器、按 Side 记忆。目录按需展开、刷新按钮重读根与展开目录，不做后台监听；读失败的目录只在对应节点显示错误行并可重试。Remote browser 的 Filesystem 只看到 allowlist roots：多个 roots 顶层是合成的 Roots 列表，单个 root 直接进入；面包屑从顶层 root 起算且 root 以上不可点击，Up 停在顶层 root；HOME 快捷按钮仅当 HOME 位于某个 root 内可用，否则禁用并说明；指向 roots 外的符号链接只显示条目和越界标记，不跟随、不显示目标路径。find-in-files 与批量 Replace 只作用于显式选中的非 `/` 目录，不进入嵌套挂载点，Replace 保留预览和确认；`/` 时禁用。HOME Terminal 为每台 Side 一个 main-area 页面，复用完整 `TerminalPanel`，页面内可开多个 Shell Terminal；只有 active open 后才启动第一个 shell。页面只列示从 HOME Terminal 入口创建、带 `home` 归属的一组 Shell Terminal，同一 Side 的浏览器共享；关闭页面只 detach，显式关闭 shell 才结束，最后一个 shell 退出后保留空态与 `New terminal`。两者激活时隐藏 dock、禁用 panel toggle；标签和活动 tab hash 存入 `agent-deck.tabs`，不跨浏览器、不存 daemon、不生成可分享 URL。主区 standalone 标签始终带 Side（`Filesystem · <side>`、`Terminal · <side>`）；编辑器标签平时只显示文件名，不同 Side 出现同名/同显示路径冲突时加 Side 后缀。standalone 页面可以作为普通主标签打开或与一个 Session 组成 split，但不能由两个 standalone 单独组成 split。编辑器状态以 `Side + 规范化路径` 标识，同一 Side 的同一文件在所有 Files 入口共享标签/草稿/冲突，不同 Side 的同绝对路径隔离；Filesystem 的编辑器标签条显示该 Side 的全部打开标签，不随浏览目录过滤，Session Files tab 保持现有目录过滤。标签列表与草稿沿用 `editor-persist`（`localStorage` / `sessionStorage`，后者仅当前浏览器标签页），整机路径同样按 `Side + 路径` 保存在浏览器本地，不存 Daemon、不写 Local history。标题栏入口按“当前 session 的 Side → 活动 standalone 的 Side → New session 已选项目的 Side → Hub”解析；页面标题中的 Side 下拉菜单列出所有已配置 Side，暂不可用的项显示状态并禁用且不隐式启动。选择另一 Side 只打开或聚焦目标 Side 已有标签，保留当前 Side 标签与 shell，不原地改身份；已打开的 standalone 页面在 Side 暂不可用时保留并显示状态/重试，恢复后回原目录，只有配置移除 Side 才清理其标签。浏览器失去整机信任或 Side 的 roots 缩小后，停在越界路径的标签保留路径并显示无权访问/重试，已有草稿保持只读，不自动改写回 roots 顶层。

## 12. 失败模式与恢复

| 失败 | 行为 |
|---|---|
| tmux 未安装 | 启动/创建返回 `tmux_missing`，页面给出安装提示；不降级到无保活 |
| FIFO 丢失 | 重连一次；失败则 `exited`；保留元数据 |
| Attach 进程死亡 | 重新 attach；连续失败 → `exited` |
| 服务重启 | 对账；存活 tmux 重连；死 pane 标 exited；孤儿收养 |
| Transcript 缺失 | 标题用目录名；语义面板降级；不影响 TUI |
| Codex rollout 截断/空/只写了一半 | 只解析完整行；缺 `session_meta` 时不产生 transcriptId；不写文件、不影响 Session |
| Hook 未授权/超时 | 侧栏降级；TUI 不受影响 |
| 端口占用 | fail-fast，打印平台检查命令与 WSL 镜像网络提示 |
| 死 pane 残留 | `remain-on-exit` 留下墓碑；对账时记录退出码并 kill |
| Worktree 被删除 | 拒绝创建/Attach，返回 `cwd_not_allowed` |
| PTY 写入 EAGAIN | 输入队列重试；超过上限返回 `input_backlog` |
| 慢客户端 | 丢弃分块；下次 Replay 恢复 |
| Resize 风暴 | 合并/节流（例如 50ms）；只保留最后一个 size |
| 双 tab 同 Session 输入 | 后端照收（tmux 语义）；前端只从 focused tab 发送 |
| 手机 tab 抢桌面尺寸 | Resize 只从 focused tab 发送；last-writer-wins + 50ms 节流 |
| `/clear` 后 metadata 漂移 | 以 Transcript 实况重对账；重启以 transcript 为准选 resume 目标 |

## 13. 性能

- 会话区只有一个字符网格，DOM/事件量远低于旧的 SDK 时间线（已删除）。
- 渲染器：**xterm 6 + WebGL** 首选；`ghostty-web` 做 1 天 A/B；`restty`/`@wterm/core` 观察，不用于 MVP。
- 合成基准（headless Chromium，软件 GL，方向性）：xterm 解析 p50 约 4.2–4.4 ms/24×80 彩色帧，8 MiB 突发约 8 MB/s；ghostty-web 约 16.7 ms/帧（帧同步），约 2.5 MB/s。两者都远超 TUI 实际输出；真机需复测。
- 预算与测量见 Q1/Q2；回归门禁：会话区 p95 退化 >10% 阻止合并；流式期间无 >50ms long task。

## 14. 安全

- **认证**：token → HttpOnly cookie；Origin 必须等于请求主机；WS 同样校验。
- **Hooks**：仅 loopback；per-session token 0600；拒绝非 loopback/错误 token；请求体大小限制。
- **路径**：cwd 必须在 allowlist roots 内；realpath 校验；拒绝符号链接逃逸。
- **Filesystem / HOME Terminal**：只有 Hub 根据真实浏览器连接判定的 Host-local browser 能取得整机访问，并在已认证的 Hub→Side 链路上转授；Remote browser 对每台 Side 仍限 allowlist roots，roots 外不返回任何存在性信息（越界符号链接只显示越界标记，不显示目标）。Filesystem 操作显式携带 `side`，按 daemon 进程的 OS 权限执行；`/`、挂载点及包含挂载点的祖先目录受保护，`/proc`、`/sys`、`/dev` 只读并排除搜索，特殊文件永不打开，find-in-files 与批量 Replace 在 `/` 禁用且不跨嵌套挂载点；跨挂载点移动（EXDEV）明确拒绝并提示先复制再删除。重命名、删除和移动继续遵守 `in_use` 保护：目标为或包含有记录的 TUI Session cwd、正在移除的 worktree 或打开 Shell Terminal 的起始 cwd 时拒绝，不提供强制绕过。Local history 只覆盖 allowlist roots 内的文件，roots 外的整机编辑不写隐藏历史副本；删除、覆盖、拖拽/粘贴覆盖和跨目录复制/移动仍保留确认。Shell Terminal 仅存在于 Side Daemon 内存，Daemon 重启结束，首版不做 tmux 持久化；HOME Terminal 只列示 `home` 归属组，Session 终端面板排除该组。Shell Terminal 是 daemon 用户权限下的 PTY，不受 roots 沙箱限制（与现有 Session 终端一致），Remote browser 的 HOME Terminal 可用性仍按已定的 HOME-in-roots 规则判定。原生 Windows Side 首版禁用入口。
- **命令**：`claude` 路径来自配置/解析；所有 tmux/shell 参数统一 quote；禁止拼接用户输入。
- **前端**：Transcript/Markdown 走上游 sanitize；ANSI 由 xterm 处理；不把终端文本插入 DOM。
- **日志**：token/密钥/用户输入脱敏；不记录完整命令。
- **CSP**：沿用上游；不新增内联脚本。

## 15. 测试

- **Unit**：TmuxAdapter（fake runner）、RingBuffer 裁剪/边界、hooks parser/settings、状态机、quote。
- **Integration**：fake PTY/tmux + 协议帧；Attach 原子性；Replay；慢客户端。
- **E2E**：不启动真实 `claude`；TUI 路径用 fake TUI 输出；`/shi` 只做手工。
- **Perf**：合成输出 + 真机手工；记录硬件/网络。
- **Filesystem / HOME Terminal**：覆盖 Host-local 信任转授与 Remote 降级（多 root 列表、面包屑/Up 边界、HOME 按钮、越界符号链接）、不同 Side 同路径编辑器隔离与标签区分、Filesystem 显示该 Side 全部打开标签、整机草稿只存浏览器本地、权限降级时保留路径/草稿只读、standalone split 必须搭配 Session、`in_use` 与挂载点祖先保护、跨文件系统移动拒绝、搜索不跨嵌套挂载点、树懒加载/刷新/节点级错误、Local history 边界、HOME Shell Terminal 归属隔离与共享生命周期、Side 不可用/切换/移除，以及 `/` 禁用搜索和 Replace。
- **上游回归**：`npm test` 全绿；新测试带 `docs/testing.md` 的 tag；自写 transcript 读取层用 fixture JSONL 测试。

## 16. 硬分叉与上游参考

- 正式硬分叉，放弃 upstream（ADR-0011）：移除 `upstream` remote，以 `main` 为唯一基准；不再同步、rebase 或 cherry-pick 上游改动。
- 上游 docs（`docs/spec.md`、`docs/site/`、`docs/adr/`）保留为上游参考；与 fork 不一致处以下 `docs/terminal-first/` 与根 `CONTEXT.md` 为准。
- SDK 会话引擎、OpenCode、composer/timeline 等已删除；上游 ADR 0018/0017 不再适用。
- 本地文档放 `docs/terminal-first/`。
- TUI Session 的 cwd allowlist 限 Hub 本机；Side 上的目录在 UI 中禁用并说明（MVP Hub-only；Side 场景留 M5 后评估）。

## 17. 里程碑

| 里程碑 | 出口 |
|---|---|
| M0 | 单 Session、xterm、输入/Resize、Replay、`/shi` |
| M1 | tmux 持久化、重连、服务重启对账 |
| M2 | Transcript 时间线/图片、Hooks 权限/活动 |
| M3 | 多 Session/tabs、手机按键栏、Shell Terminal 回归 |
| M4 | 上游壳对齐（P0/P1） |
| M5 | 性能/安全/运维硬化 |
| M6 | 删除 SDK 会话/OpenCode、自写 transcript 读取层、单一列表、旧数据迁移 | ADR-0011、A8 |

## 18. 开放问题

见 [REQUIREMENTS.md §9](REQUIREMENTS.md#9-开放问题)。

## 19. SDK 删除与迁移（ADR-0011）

- **删除**：Claude Agent SDK 会话引擎、OpenCode 1/2 引擎、composer、SDK timeline、prompt queue、auto-continue、quick compact/cold cache、orchestration/worker、inline task、aside、discussion、back marks、fork 子代理、终端访问 MCP、daemon MCP server、handoff、归档/标签、SDK 模型/命令查询、plan usage/usage ring；对应协议消息/设置/前端组件/测试。
- **数据**：启动时删除 `transcript-kinds.json`、`sessions.json`；旧 `settings.json` 中已删字段读取忽略、保存丢弃；不写/不删任何 transcript（C5）。
- **旧 transcript**：没有 TUI 记录的 transcript（含旧 SDK transcript）都作为外部终端对话行出现在唯一列表（只读、可 Continue in TUI 接管）；不可 rename/delete/restart/close。
- **旧浏览器状态**：旧 SDK tab/hash 按 Claude Session ID 找到 transcript → 重映射到外部行；找不到则移除；旧侧栏 kind 存储忽略，SDK view cache 丢弃。
- **Claude CLI**：从 `PATH` 解析 `claude`（`AGENT_DECK_CLAUDE_BIN` 可覆盖）；版本显示/更新使用该二进制；找不到报 `claude_missing`。
- **Codex CLI**：从 `PATH` 解析 `codex`（`CODEX_UI_CODEX_BIN` 可覆盖）；找不到报 `codex_missing` 并给出安装提示，不影响 Claude。启动前校验 `codex-cli >= 0.179.0` 且 `codex features list` 的 `hooks` 为 stable/enabled（`codex_version_unsupported` / `codex_hooks_unsupported`）。
- **Capability 表**：`session.list` 另带 `cliCapabilities`（每个 CLI 的能力表），使 UI 在任何 Session 创建前就能按 CLI 门控控件；能力缺失时 UI 显示原因。Codex 只读 transcript 读取与标题（GH-53）、Codex hook 注入/payload（GH-52）、外部 Codex 行/Continue in TUI（GH-55，持有者探测经非阻塞 `flock` 验证可靠）均已实现。六个原 Claude 专属能力（GH-58..GH-63 / GH-68）已补齐，两个 CLI 的能力表现在都全部 supported：
  - **accountSwitch**：全局 `codex.account` + Project `account` 覆盖，保存的 Codex API key 在启动 Codex Session 时作为 `CODEX_API_KEY` 注入（Settings › Accounts 与 Project settings 可切换）；Default 用 Codex 自己的登录/环境，Settings 提供 `codex login` 入口。每个保存的 Codex API key 账号行有 Test：在一次性隔离 `CODEX_HOME` 中运行最小 ephemeral 只读 `codex exec`（该 key 作 `CODEX_API_KEY`，无 rollout/session），不改活动账号或项目覆盖，结果只留在对话框内、不保存不广播；成功/拒绝/缺 key/未安装 Codex 均给出明确反馈（与 Claude token 账号 Test 同模式）。
  - **configDialogs**：Codex 项目的 MCP 走 `codex mcp list/add/remove --json`（toggle 通过改写 `config.toml` 中 `[mcp_servers.<name>]` 的 `enabled`），plugins/marketplace 走 `codex plugin … --json`（插件启停通过改写 `config.toml` 中 `[plugins."<id>"]` 的 `enabled`，已安装但缺表时插入该表并保留注释/其它表；列表标记 `toggleable: true`；Update 升级插件所属的 Git marketplace 后刷新列表与版本；列表带 `fixedScope: "user"`，安装对话框隐藏 scope 选择并说明设置为用户级）。这些用户主动的 `enabled` 写入是 C5 对 `$CODEX_HOME/config.toml` 的唯一例外（见 ADR-0012 修订）；transcript、rollout、锁文件与 `hooks.state` 仍严格只读。skills 只读列出自 `$CODEX_HOME/skills`、`<project>/.codex/skills`、插件缓存 `$CODEX_HOME/plugins/cache/*/*/*/skills` 以及自定义 prompt 目录 `$CODEX_HOME/prompts` 与 `<project>/.codex/prompts`（名称取自文件名/SKILL.md，描述取自 frontmatter，`SkillRow.kind` 使行内显示描述与来源；状态由 Codex 管理，UI 标为 CLI 锁定；不可读或畸形的 prompt 跳过，不伪造内置命令）；Codex 不支持的单项动作（MCP reconnect/auth 等）返回 `not_supported`，没有启停能力的插件（`toggleable: false`）隐藏开关并说明原因。
  - **commitMessage**：Project 生效 CLI 为 Codex 时一次性 `codex exec --ephemeral --sandbox read-only`（prompt 走 stdin，最后消息写临时 `--output-last-message` 文件）；Claude alias（默认 `haiku`）不传给 `--model`，让 Codex 用自己的默认模型。
  - **interactiveCommands**：由 Codex 自己的 TUI slash 命令提供（与 Claude 的 TUI 命令同层），TUI-only 前端无额外控件。
  - **imagePaste**：TUI pane 的粘贴/拖放先 `fs.upload` 上传；Claude 走原有路径输入（能力表无 `daemonImageAttach`），Codex 能力表标 `daemonImageAttach: true`，pane 发 `tui.imagePaste`：adapter 校验上传文件是 PNG/JPEG/GIF/WebP（扩展名与文件头一致、普通文件、无控制字符），将路径按 shell 单引号转义后经 Attach PTY 写入终端（C3），校验或写入失败时不写任何输入，prompt 文本保持不变并在 header 显示错误。真实 Codex 0.179.0 验证会识别该路径 token 并立即替换为 `[Image #N]`（并把图片复制到 `codex-clipboard-*` 临时文件），因此不需要剪贴板桥。`[Image #N]` 悬停预览经 `tui.image`：Claude 取自身图片目录；Codex 从 rollout 的 `<image name=[Image #N] path=...>` / `local_image` 取 Codex 临时目录内通过共享校验的 `codex-clipboard-*` 文件，`occurrence`（可选，0-based）按对话回合顺序消歧复用的 `[Image #N]` 编号；rollout 尚未写入时（未提交的输入行 marker），adapter 用本次 prompt 暂存的已上传上传图（`attachImage` 按 marker 顺序记录，提交 hook 或 rollout stamp 变化时清空）在 Session uploads 范围内校验后提供预览；越界/非法路径或无法解析的 marker 不显示预览（不报错）。`tui.imagePaste` 只接受该 Session 自己 `fs.upload` 目录内的文件（C9）。Pi 同样标 `daemonImageAttach: true`：adapter 校验上传文件后在该 Session uploads 的 `.pi-images.json` 记录 `N -> 文件`，并向 Attach PTY 写入 `[Image #N]`（与 Claude/Codex 相同的终端占位符）；实际附件由该 Session 的 Pi 扩展 `input` 事件把 map 中的 `[Image #N]`（仍兼容严格位于本 Session `uploadDir` 内、通过校验的引号路径词）转成 `{type:"image",data,mimeType}` 内容块并移除占位符/路径词，普通文本/路径原样，失败时 notify + 恢复编辑器文本并 `handled`，不提交路径文本；不读写系统剪贴板。终端 `[Image #N]` 的悬停/点击预览经 `tui.image` 从 map 解析该 Session 的上传图片（manager 传入 `uploadDir`）；Pi 扩展在 hook payload 里自报 `imageMarkers` 握手，早期运行中的旧扩展进程未握手时 daemon 回退写 shell 单引号路径（旧扩展仍能转换；重启 Pi 会话后使用占位符预览）。（GH-87）
  - **contextMeter**：Codex rollout 的 `token_count` / `token_usage_record`（含 `model_context_window` 与可选 `cached_input_tokens`/`reasoning_output_tokens`）解析为 `contextUsage`（可选 `breakdown` 分列 input/output/cached input/reasoning；后两者是子集，不改变总数），由 Session 级轻量查询 `tui.context` 从 adapter reader 缓存提供给 TUI Session header 与 Transcript 面板共用（面板仍是旧 daemon 的唯一来源）；能力表以 `contextMeterQuery: true` 标记支持该查询的 CLI（Codex），Claude 与旧 daemon 不发送 `tui.context`，仅在 pane 可见/连接且能力允许时按 Session 查询，随 `transcript.changed`（新回合、压缩、`/clear`）刷新；无可用用量时仪表隐藏，悬停/aria-label 列出已用与窗口 token 数及 breakdown。
- **Pi CLI（ADR-0014，`cli/pi.ts`）**：从 `PATH` 解析 `pi`（`PI_UI_PI_BIN` 覆盖），基线 `pi >= 1.11.0`（`pi_missing` / `pi_version_unsupported`）；只启动交互式 TUI（默认 fullscreen）。新建 `pi --extension <hooksDir>/pi-<sessionId>.ts --session-id <uuid>`，resume `pi --extension <file> --session <uuid>`；每会话扩展把事件 POST 到现有 loopback 端点（不改 `~/.pi/agent`），另有一个受限 `input` 图片转换（见 imagePaste）。Session State：`session_start`→idle/adopt、`before_agent_start`→running、`tool_call`/`tool_execution_end`→running activity、`agent_settled`→Stop/Interrupt、`ui_prompt_start/end`（及 `project_trust`）→needs_input/idle、`session_shutdown reason=quit`→exited。只读 v3 树 JSONL 读取层默认按最后一条 entry 的 `parentId` 链取 active branch，`session_tree` 上报的 leaf 在进程内以带文件 stamp 的 hint 缓存（新 entry 失效、重启回退文件末条、非线形分支带 `branchKey`；GH-93）；标题 `session_info.name` > 首条 prompt > 目录名。`contextMeter` 在 settled 边界由扩展 `ctx.getContextUsage()` 上报（`contextMeterQuery: true`），daemon 自有 sidecar `<configDir>/pi-context.json` 持久化（重启后保留、中间估计忽略），内置模型窗口经隔离 agentDir 的真实 `pi --offline --list-models` 解析（GH-94）；commit message 走 `pi --print --no-session`（忽略 Claude alias）。配置对话框（GH-89..92）：MCP 仅 user/project scope + 项目信任说明 + 托管 PTY OAuth 登录/登出/取消；Pi packages 隐藏 marketplace（`marketplacesSupported: false`）、显示 package 元数据、无启停开关、仅 user/project scope + 项目信任说明；只读 skills+prompts 含 local/npm/git package 资源。外部会话 Continue in TUI 在 Linux `/proc` 上启用（fail closed），其他平台 gap；`imagePaste` supported（`daemonImageAttach: true`）；固定 gap 只剩 `accountSwitch`、`permissionCard`、`subagents`（以及无 `/proc` 平台的 `continueInTui`）。
- **Capability-gated controls（GH-54）**：UI 只读能力标记（`session.capabilities` 与 `session.list.cliCapabilities`），不按 CLI 名分支；任何 CLI 适配器将来若把某能力标为 unsupported，控件仍按能力隐藏或禁用并显示原因（账号切换按项目生效 CLI 判定、配置对话框禁用相应 palette 行、Generate 禁用并显示原因、TUI pane 不接受粘贴/拖放）。不在 Session header、新会话启动块或 Settings 中列出 “Not available with <CLI>” 能力清单。
- **默认 CLI 设置**：全局 `sessions.defaultCli`（默认 `claude`）；Project 覆盖 `cli`。新会话启动块提供 CLI 选择并发送解析后的默认值；Settings 与 Project settings 提供对应行。
- **外围功能**：commit message 改一次性 `claude -p`（保留 instruction 全局+项目、model 默认 haiku；删 engine/OpenCode model/warm）；Claude 账号通过 TUI 启动环境注入；MCP/plugins/skills/marketplace 对话框保留，改用自写最小 CLI control 通道或 CLI 子命令；删除 usage ring/plan usage。
- **协议清理**：见 §4；`mode`/`engine`/model/permission/effort/capabilities 等字段删除，`externalTui`→`external`，`tuiState` 并入 `state`；`tui.handoff`、`session.rename/delete/archive` 删除。

## 20. Skills 产物：Spec / Tickets / Artifacts（ADR-0016）

流程唯一来源是 Matt Pocock skills：`grill-with-docs` → `to-spec` → `to-tickets` → `implement-spec`。Daemon 不解析 CLI 私有的 plan、transcript 或云端 Artifact，只读写通用产物。

- **Spec**：`.scratch/<feature-slug>/spec.md`。UI 的 `plan` pane 可见文案改为 **Spec**，内部 id 与已保存布局不变；CLI 的 `plan mode` / `ExitPlanMode` 名称不变。协议：`spec.list { cwd }`、`spec.read { cwd, path }`。
- **Tickets**：`.scratch/<feature-slug>/issues/<NN>-<slug>.md`，或按 `docs/agents/issue-tracker.md` 使用 GitHub issue。`docs/agents/triage-labels.md` 映射五类 triage 角色；GitHub 仓库从 `origin` 运行时解析，绝不硬编码。frontier = 未完成、无未完成 blocker、未 claim。协议：`tickets.list`、`tickets.read`、`tickets.update`（claim / close / status / 仅 `.scratch` 的验收勾选）。GitHub 写操作只允许 assign @me、close 与 triage 标签增删。tracker 不可用时返回 `available:false` + 原因并回退 `.scratch`（`source:"scratch"`、`fallback:true`）。
- **Artifacts**：Claude Artifact 与本地 `.scratch/**/*.html` 在 Artifacts pane 共存并标明来源；本地页复用现有 `fs.htmlPreview`（allowlist / realpath / symlink 校验、16 MiB 上限、CSP、sandbox iframe），不新增 `artifact.preview`，不做云端存储。协议：`artifact.list { cwd }`。
- **作用域**：三者均按 Project cwd，不按 Session 过滤，不跨 worktree 合并；新协议消息走 `PATH` 路由到拥有该 cwd 的 Side。`.scratch` 目录与文件拒绝符号链接，文本上限 1 MiB、Ticket 上限 1000。
