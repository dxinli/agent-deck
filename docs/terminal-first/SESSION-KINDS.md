# 单一 Session 形态与迁移（TUI-only sessions and migration）

> 状态：draft · 2026-12-16
> 决策记录：[ADR-0011](adr/0011-tui-only-remove-sdk.md)（取代原两 kind/handoff 计划与上游 ADR 0018/0017）

本文是删除 SDK 会话后的单一会话模型与迁移施工清单：TUI Session 是唯一由 agent-deck 管理的 Session 形态；**SDK 就是不存在**——没有 Session kind、handoff、composer 或 SDK 兼容模式。

## 1. 目标与非目标

目标：

- 一条 Engine 历史任一时刻只属于一种形态：TUI Session（有记录）或外部终端对话（无记录、只读）。同一时刻至多一个驱动进程。
- 唯一会话列表同时显示 TUI Session 行与外部终端对话行，布局与现有 UI 基本一致（只少掉 SDK 入口）。
- 删除全部 SDK 会话、OpenCode Engine 及其依赖功能；旧数据与旧浏览器状态平滑迁移。

非目标：

- 不恢复 SDK 会话、composer、时间线、OpenCode 或任何 handoff。
- 不删除、不改写 transcript（C5）；不移除用户历史对话。
- 不改终端渲染、Attach PTY、RingBuffer、Hooks 语义旁路。

## 2. 不变量

| 编号 | 不变量 |
|---|---|
| I1 | 一条 Claude Session ID 只作为一行出现：有 TUI 记录时归 TUI 行；否则为外部终端对话行。 |
| I2 | 同一时刻至多一个驱动进程（tmux 里的 CLI 或用户终端里的 CLI）；外部行被活跃 CLI 持有时不可接管。 |
| I3 | Transcript 只读：任何路径都不 rename/delete/fork/tag/archive 写 transcript（C5）。 |
| I4 | 没有 SDK 会话形态：不存在 kind、mode、Engine、handoff 或 composer。 |
| I5 | 退出且没有任何 transcript 的 TUI 记录不是 Session，直接清理。 |
| I6 | 命令面板、搜索、通知保持全局；单一列表是唯一的会话列表。 |
| I7 | 标题是当前对话的派生投影（Claude custom-title > ai-title > 首条 prompt > 目录名；Codex thread_name > 首条 prompt > 目录名）；只有显式 Rename 设置 `userTitle`，AI/首条 prompt 标题不冻结跨越 `/clear`。 |
| I8 | 已退出的 TUI 记录不再认领已被另一个存活 CLI 持有的对话（记录移除，对话作为外部行显示）。 |

## 3. 数据模型

- **TUI 记录**：`tui-sessions.json`，带 Session ID、CLI（`cli: "claude" | "codex"`）、CLI Session ID（`cliSessionId`，旧记录的 `claudeSessionId` 加载时迁移）、cwd、state、`userTitle`（只由显式 Rename 设置）、hook token、退出码/退出时间。未设 `userTitle` 的标题是当前对话 transcript 的派生标题，随对话变化更新；`/clear` 或对话切换时回到目录名再重新派生。
- **外部终端对话**：没有 TUI 记录的 transcript（含终端直接运行的 `claude`、终端直接运行的 `codex` 留下的 rollout 与旧 SDK 时代产生的 transcript）；只读行。Codex rollout 的外部行带 `cli: "codex"` 与 Codex capability 标记，排除子代理 child rollout；活跃持有者由非阻塞 `flock` 探测（`thread-writer-locks/<id>.lock`），空闲时 Continue in TUI 以 `codex resume -C <recorded-cwd> <id>` 接管，被持有时拒绝 `session_running`。
- **空会话**：exited 且探测不到 transcript，删除记录（沿用 `transcript-probe.ts` 的 `resumeTarget` 语义）。
- **废弃文件**：`transcript-kinds.json` 与 `sessions.json` 删除（启动时清理）；旧 `settings.json` 中被删字段读取忽略、保存丢弃。
- **Claude CLI**：从 `PATH` 解析 `claude`（`AGENT_DECK_CLAUDE_BIN` 覆盖）；不再通过 SDK 平台包内置。
- **Codex CLI**：从 `PATH` 解析 `codex`（`CODEX_UI_CODEX_BIN` 覆盖）；启动交互式 TUI，resume 用 `codex resume -C <recorded-cwd> <id>`；版本基线 `codex-cli >= 0.179.0` 且 `hooks stable true`；缺失/不满足分别报 `codex_missing` / `codex_version_unsupported` / `codex_hooks_unsupported`，且不影响 Claude。Codex 新会话 ID 由锁文件与 rollout `session_meta` 后台发现（排除子代理 child rollout，`/clear` 后跟随新 ID），不阻塞创建。Codex 的 Transcript 由只读读取层解析 rollout（消息、工具调用/结果、错误、压缩、子代理），标题先取 `$CODEX_HOME/session_index.jsonl` 的 `thread_name` 再回退首条人类 prompt；不写、不改名、不删除 rollout。Codex hooks（GH-52）采用 ADR-0012 兜底：在 `$CODEX_HOME/hooks.json` 合并环境变量守卫的静态 command（12 个 Codex 事件；`SessionEnd` 同步，其余 async），共享 `codex-hook.mjs` 桥转发到同一 loopback 端点；每次启动导出 `CODEX_UI_HOOK_SESSION=<sessionId>` 并写 0600 标记，普通终端 `codex` 跳过；删除/清理移除标记与仅属于本适配器的条目。首次需在 Codex “Hooks need review” 信任一次，未信任只降级侧栏。
- **CLI 选择**：`tui.create` 可带 `cli?: "claude" | "codex"`；解析顺序 Project `cli` 覆盖 → 全局 `sessions.defaultCli`（默认 `claude`）→ `claude`。创建时写入记录的 `cli` 永不改变；旧记录与旧项目默认 `claude`。Continue in TUI 发送外部行的 `cli`。
- **TUI 协议行**（字段按 TUI-only 清理）：
  - `SessionInfo`：`id`、`cwd`、`state: "running" | "needs_input" | "idle" | "exited"`、`cli: "claude" | "codex"`、`capabilities`（通用 CLI 能力标记，来自 adapter 支持表）、`terminalId?`、`external?: true`、`cliSessionId?`；
  - `SessionListItem`：另含 `title`、`lastActivity`、`transcript`；
  - `session.list` 结果另含 `cliCapabilities`（按 CLI id 的支持表；GH-54）：新会话启动块、Settings、Project settings 在 Session 创建前按所选/默认 CLI 门控 Claude 专属控件。UI 只读能力标记，不按 CLI 名分支；不在界面列出不支持的能力清单。
  - 删除：`mode`、`engine`、`model`、`permissionMode`、`effort`、`permissionModes`、`agent`、旧 Engine 的 `capabilities`、`linkedSessionId`、`coordinator*`、`archived`、`tuiState`（并入 `state`）；`externalTui` → `external`。

## 4. 状态与操作

| 形态 | 进程 / 记录 | 操作 |
|---|---|---|
| TUI Session | running 记录 | Attach、输入/Resize、Rename、Close（杀 tmux 保留 exited 记录）、Delete（清记录） |
| TUI Session | exited 记录 + transcript | 看只读 transcript/图片、Restart（`--resume`）、Rename、Delete |
| TUI Session | exited 记录 + 无 transcript | 不出现（启动 reconcile / 退出时清理） |
| 外部终端对话 | 无记录 + transcript，被终端 CLI 持有 | 只读查看 transcript/图片；不可 Attach/Restart/Close/Rename/Delete，不可接管 |
| 外部终端对话 | 无记录 + transcript，无活跃持有者 | 只读；点击行或 Continue in TUI 可接管为 TUI Session |

`Continue in TUI`：`tui.create { resumeSessionId, cli }` 恢复已有 transcript 为新 TUI Session；成功后生成 TUI 记录，标题从目标 transcript 派生（与外部行相同优先级），**不**冻结为 `userTitle`；只有显式 `tui.rename` 才设 `userTitle`。没有 Continue in SDK，也没有 handoff。

## 5. 删除面清单

- **引擎**：`claude-engine.ts`、SDK 会话模型/路由、OpenCode 1/2 引擎（`opencode-*`）、`session-settings.ts`（`sessions.json`）、`session-scan` 的 SDK worker。
- **能力**：composer、SDK timeline、prompt queue、auto-continue、quick compact/cold cache、orchestration/worker、inline task、aside、discussion、back marks、fork 子代理、终端访问 MCP、daemon MCP server、handoff、归档/标签、模型/命令/config 查询、plan usage/usage ring。
- **协议**：`session.create/prompt/bash/subscribe/unsubscribe/page/edits/artifacts/media/setModel/setPermissionMode/setEffort/setAgent/interrupt/cancelContinue/enqueue/dequeue/sendQueued/stopSubagent/backgroundShell/allowDenied/localSettingsFile/alwaysAllowDenied/shellOutput/stopShell/quickCompact/rewindPreview/rewind/rename/delete/archive`、`permission.respond`、`question.respond`、`discussion.*`、`aside.*`、`back.*`、`worker.*`、`artifact.preview`、`models.list`、`claude.account.*`、`opencode.*`、`tui.handoff`、`plan_usage`/`account_usage` 事件。
- **设置（全局与项目覆盖）**：已删除 `sessions.defaultMode`、`sessions.coldCacheCompact`、`sessions.engine`、`chat.visualize`、`focus.nextForYou`、`fork.enabled`、`terminalAccess.enabled`、`inlineTask.*`、`usageLimit.autoContinue`、`orchestration.*`、`chrome.enabled`、`opencode.path`、`git.commitMessageEngine`、`git.commitMessageOpenCodeModel`、`git.commitMessageWarm`；项目覆盖删除 `engine`/`model`/`effort`/`mode`、`inlineTask`、`commitMessage.engine/openCodeModel`。保留/新增：全局 `sessions.defaultCli`（默认 `claude`）与项目覆盖 `cli`。
- **UI**：SDK 会话/时间线/composer/权限回答/question、orchestration、inline task、aside、discussion、back、fork、quick compact、usage ring、OpenCode/Engines 设置页（Claude 账号保留）、归档、kind 徽标、EngineTag、handoff 菜单、SDK 专属 palette 命令。Sending 设置删除；Signal-only 若仍作用于 TUI 只读 Transcript 则保留。

## 6. 迁移

- **旧 transcript**：不删除、不改写；所有没有 TUI 记录的 transcript（含旧 SDK transcript）成为外部终端对话行，只读、可 Continue in TUI 接管。
- **旧浏览器状态**：旧 SDK tab/hash/通知引用 Claude Session ID → 若找到 transcript 则重映射到对应外部行，否则移除；旧侧栏 kind 存储忽略；IndexedDB 中 SDK 会话 view cache 条目丢弃。
- **旧设置**：`settings.json` 中被删字段读取忽略、保存丢弃；`transcript-kinds.json`、`sessions.json` 启动时删除。
- **旧 TUI 记录**：不合法/空记录按 `resumeTarget` 语义清理（沿用现有 reconcile）。

## 7. 自写 transcript 读取层

新增只读本地模块替代 SDK `History`/`listSessions`：

- **列表**：扫描 `~/.claude/projects/<encoded-cwd>/<id>.jsonl`，从 head/tail 取标题、cwd、时间、文件大小与增量 patch；
- **信息**：`getSessionInfo` 等价（custom title、AI title、首条 prompt、summary、lastActivity 等；`customTitle` 只来自 `custom-title`，`aiTitle` 单独保存）；
- **消息**：`getSessionMessages` 等价——按 `parentUuid` 拼主链、锚点分页、子代理 `subagents/agent-*.jsonl` 合并（复用 `interleaveRuns`）；
- **图片引用**与 `resumeTarget`/外部行探测；
- **不做** rename/delete/fork/tag/archive 写操作；
- 复用 `transcript.ts` 的 `JsonlTail`、`parseJsonl`；不再通过 SDK 读取或启动 `session-scan` SDK worker；
- 测试使用 fixture JSONL，与旧 SDK 行为做对照用例（列表、chain、subagent、锚点分页、`/clear` 后 resume 目标）。

## 8. 外围功能

- **Commit message**：`git.commitMessage` 保留，改一次性 `claude -p` 调用；保留 `commitMessageInstruction`（全局+项目）与 `commitMessageModel`（默认 haiku）；删除 engine/OpenCode model/warm 设置与 warm 进程；取消 abort 子进程。
- **Claude 账号**：全局与项目账号设置保留；TUI 启动时向 tmux 注入对应凭据环境变量。
- **配置对话框**：MCP / plugins / skills / marketplace 保留；用自写最小 CLI control 通道（`claude --input-format stream-json --output-format stream-json` 收发 control_request/response）或 CLI 子命令替代 SDK `openQuery`。
- **Usage/plan**：plan usage / usage ring 删除。

## 9. UI 规则

- 侧栏：单一列表；去掉 `TUI | SDK` 分段控件、按浏览器记住的 kind、归档视图/操作、EngineTag、kind 徽标、handoff 入口。
- 新建会话：永远是 TUI 启动块（一个启动按钮），无 composer/模型/权限模式/effort 选择器。
- 外部行：显示外部/只读标识；只读操作；可点击接管（ exited 时）。
- 项目设置：删除 Engine/Model/Effort/Mode、inline task、commit engine/model/OpenCode model（保留 commit instruction、Claude 账号、history、Jira、Label）。
- 兼容：旧 SDK tab 原位置重映射；旧 view cache 丢弃；其余 shell 布局不变。

## 10. 实施阶段与测试

| 阶段 | 内容 |
|---|---|
| P0 | 自写 transcript 读取层 + fixture 测试；删除 SDK `History` 调用与 `session-scan` worker |
| P1 | 删除 SDK 引擎/OpenCode/相关模块与协议消息；依赖移除；设置校验清理；`transcript-kinds.json`/`sessions.json` 启动清理 |
| P2 | UI 单一列表、删除 SDK 组件/设置/入口；新会话 TUI 启动块；旧 tab/hash 迁移 |
| P3 | 外围功能：CLI PATH 来源、commit message 一次性调用、账号 env 注入、配置 control 通道、删除 usage ring |
| P4 | 文档与验收：A8、ADR-0011；真实浏览器/手机验收 |

| 层 | 覆盖 | 标签 |
|---|---|---|
| daemon | transcript 读取（list/info/messages/subagents/分页/探测）、外部行只读、接管、设置清理、迁移 | `contract` / `regression` |
| web | 单一列表、无 SDK 入口、旧 tab 重映射、外部行只读 UI、新建 TUI 块 | `user-visible` |
| 集成 | 旧数据升级：旧 SDK transcript 出现为外部行；旧 SDK tab 映射；无 SDK 依赖 | `contract` / `smoke` |
| 失效测试 | 删除 SDK 会话/OpenCode/orchestration 等测试与 fixture；保留共享功能测试 | — |

## 11. 待实现时确认的事实

- 自写 transcript 读取层与 SDK `listSessions`/`getSessionMessages` 的边界行为差异（head/tail 字段、continued-in、同名文件夹、read error）。
- `config.ts` 的 MCP/plugins/skills/marketplace 控制请求在 CLI 2.x 的 stream-json control 协议细节（最小客户端需要的 request subtype 集合）。
- Claude 账号 env 注入的确切位置（tmux 启动命令 vs per-session settings）与 token 脱敏检查。
- 旧 view cache 清理范围与版本迁移键。
- 删除后 daemon RSS 与全量测试用时的新基线。