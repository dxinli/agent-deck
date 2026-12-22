# 需求（REQUIREMENTS）

> 状态：draft · 2026-12-16 · 基线：`main`（硬分叉，已放弃 upstream，ADR-0011）
> 关联：[CONSTRAINTS.md](CONSTRAINTS.md)、[DESIGN.md](DESIGN.md)、[SESSION-KINDS.md](SESSION-KINDS.md)、[ACCEPTANCE.md](ACCEPTANCE.md)

## 1. 目标

让一名操作者通过 Windows/手机浏览器、经 Tailscale，在 WSL/Linux 主机上使用**真正的 Claude Code TUI**，包括 `/ship`、`/steward` 这类 TUI 内置交互命令；同时保留上游 `claude-code-ui` 的壳（files / git / worktree / settings / addons / 通知等）。

本 fork 只保留 **TUI Session** 一种会话形态：上游 SDK 会话、OpenCode 1/2 引擎及其依赖功能已删除（ADR-0011）。

## 2. 非目标

- 不把终端屏幕解析成聊天消息、工具卡片或权限卡。
- 不恢复 SDK 会话、OpenCode Engine、composer/聊天时间线、orchestration、inline task、aside、discussion、back marks、fork 子代理、usage ring 等已删除能力（ADR-0011）。
- 不做云托管、多用户、多主机、其他 CLI。
- 不新增上游之外的文件编辑、搜索、通知能力。
- MVP 不覆盖 Windows 原生（无 tmux）。

## 3. 用户与环境

- 一名操作者；单机。
- 主机：WSL2/Linux（仅 Hub 本机）；Node 22+；tmux 可用；Claude Code CLI 已安装并登录（从 `PATH` 解析，`CLAUDE_UI_CLAUDE_BIN` 可覆盖）。Codex CLI 可选：从 `PATH` 解析（`CODEX_UI_CODEX_BIN` 可覆盖），基线 `codex-cli >= 0.179.0` 且 `hooks stable true`；缺失或版本不合格只阻止 Codex 会话创建并给出明确错误/安装提示，不影响 Claude。Pi CLI 可选：从 `PATH` 解析（`PI_UI_PI_BIN` 可覆盖），基线 `pi >= 1.11.0`；缺失或版本不合格只阻止 Pi 会话创建并给出明确错误/安装提示，不影响 Claude/Codex。TUI Session 的 cwd 限本机；Side 上的目录不作为 TUI 的 cwd（见 R15）。
- 客户端：Windows 浏览器、手机浏览器；经 Tailscale 访问。
- 服务：本 fork 的 daemon（Node/TS，TUI-only），单进程。

## 4. 术语

见 [GLOSSARY.md](GLOSSARY.md) 与上游 `CONTEXT.md`（fork 口径）。关键术语：
Session、TUI Session、外部终端对话、Claude Code CLI、Attach PTY、Live Output、Replay、Terminal Size、Transcript、Hook Event、Activity、Semantic Side Channel、Permission Card。

## 5. 功能需求

### R1 TUI Session 生命周期

操作者可以创建、列出、重命名、重启、关闭 TUI Session；Session 有稳定的 Session ID、Working Directory、Claude Session ID、名称、状态。
- 验收：A1。
- 约束：C3、C4。

### R2 Attach / Replay / 重连

Attach 后先收到 Replay，再收到实时输出；断线后指数退避重连（上限 30s），清屏后重新 Replay；同一 Session 允许多个 Attach。
- 验收：A1、A6。
- 约束：C7。

### R3 TUI 保真与交互命令

Attach 后看到真实 Claude Code TUI：颜色、Unicode/CJK、光标、滚屏、鼠标、alternate screen 正确。输入 `/shi` 时补全列表出现 `/ship` 与 `/steward`；选择并执行 `/ship` 后 TUI 正常运行。
- 验收：A1。
- 约束：C1、C8。

### R4 输入

键盘、IME、粘贴、鼠标事件到达 TUI；手机提供 Esc/Tab/方向键/Ctrl 的屏幕按键栏；Ctrl+C 有选区时复制、无选区时中断。
- 验收：A1、A3。
- 约束：C8。

### R5 语义旁路与只读 Transcript

- **Transcript**：由自写的只读本地读取层读取消息、工具调用、结果、图片（不依赖 Agent SDK）；提供时间线/图片条 API。Claude 读取 Claude JSONL；Codex 读取 `$CODEX_HOME/sessions/.../rollout-*.jsonl`（只读，不写/改名/删除，容忍截断与空文件；子代理由父 rollout 加 child rollout 组合，child 不入顶层列表；Codex rollout 不含权限请求，权限卡仅由实时 hook 生成；提示图片与 `view_image` 结果经现有 media 通道只读回放）。Pi 读取 v3 树 JSONL（active branch 默认 = 最后一条 entry 的 `parentId` 链，进程内 `session_tree` stamped leaf hint 可立即跟随 `/tree`，新 entry 失效、重启回退文件末条、非线形分支带 `branchKey`；`session_info.name` > 首条 prompt > 目录名；内联 base64 图片与经每会话扩展 `input` 转换的上传图片经 media 只读回放；不写/改名/删除）。
- **Hooks**：接收 `SessionStart`、`PreToolUse`、`PermissionRequest`、`UserPromptSubmit`、`PostToolUse`、`PostToolUseFailure`、`Stop`、`SubagentStop`、`SessionEnd` 等事件；驱动 Activity、Permission Card、Session State。Codex 用同一 loopback 端点/令牌，经 `$CODEX_HOME/hooks.json` 的环境变量守卫 command 桥（`SessionStart`、`SessionEnd`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`PermissionRequest`、`Stop`、`Interrupt`、`SubagentStart`、`SubagentStop`、`PreCompact`、`PostCompact`；无 `Notification`/`PostToolUseFailure`/`PermissionDenied`）；普通终端 `codex` 无该环境变量直接跳过。Pi 通过每会话 `--extension` 扩展上报 `session_start`/`session_shutdown`/`before_agent_start`/`tool_call`/`tool_execution_end`/`agent_settled`/`ui_prompt_start`/`ui_prompt_end`/`session_info_changed`/`session_tree`/`project_trust`/compact 事件，并在 settled 边界（`session_start`/`agent_settled`/`session_compact`/`session_shutdown`）携带 `contextUsage`；同一扩展还把本 Session uploads 内的图片路径经受限 `input` 事件转成 image content block（无原生 PermissionRequest，`permissionCard` 为 gap）。
- **禁止**解析终端屏幕生成上述语义。
- 验收：A2。
- 约束：C2、C5、C6。

### R6 持久化与恢复

Session 由 tmux 保活；服务重启后能重新 Attach。启动时对账：
- tmux 存活 → 重连 + `capture-pane` 回填 Replay；
- tmux 已死 → `exited`；
- 无元数据的 `ccui_*` 会话 → 收养；
- 超过 7 天的 `exited` → 清理。
- 验收：A1、A6。
- 约束：C3。

### R7 Shell Terminal

上游的 Shell Terminal（纯 shell，不是 Session）保持原行为：独立 tmux 会话、Replay、输入/Resize、关闭；不与 TUI Session 混淆。
- 验收：A6（回归）。
- 约束：C3。

### R8 UI 壳一致

除会话区外，沿用上游 `packages/web-svelte` 的壳：sidebar、tabs、panels、settings、palette、context menus、responsive；按 ADR-0011 删除 SDK 相关入口与设置后，其余布局与交互保持一致。
- **P0**：布局/视觉一致（截图 diff，已删除的 SDK UI 不在对比范围）。
- **P1**：交互一致（手工清单）。
- **P2**：会话区为终端，明确例外。
- 验收：A4。
- 约束：C1、C10。

### R9 安全

token/cookie/Origin 校验；hook 端点仅 loopback；per-session token 0600；路径 allowlist；shell 参数正确引用；日志脱敏；CSP。
- 验收：A5。
- 约束：C9。

### R10 运维与 Claude CLI

端口冲突 fail-fast；配置 0600；systemd user unit + linger；结构化日志；升级；`claude` 版本显示/更新。
- `claude` 从 `PATH` 解析（`CLAUDE_UI_CLAUDE_BIN` 覆盖）；找不到时报 `claude_missing`；不再从 SDK 平台包解析 CLI。
- `codex` 从 `PATH` 解析（`CODEX_UI_CODEX_BIN` 覆盖）；找不到时报 `codex_missing`；启动前检查版本与 hooks baseline；适配器只启动交互式 TUI（无 `codex exec --json`/app-server/ACP）。
- `pi` 从 `PATH` 解析（`PI_UI_PI_BIN` 覆盖）；找不到时报 `pi_missing`；启动前检查版本 `>= 1.11.0`（`pi_version_unsupported`）；适配器只启动交互式 TUI（无 `--mode rpc`/`--mode json`/SDK）。
- 验收：A5、A6。
- 约束：C12。

### R11 TUI 唯一会话形态（SDK 已删除）

daemon 只含 TUI 会话路径：删除 Claude Agent SDK 会话引擎、OpenCode 1/2 引擎、composer/timeline、prompt queue、auto-continue、quick compact/cold cache、orchestration/worker、inline task、aside、discussion、back marks、fork 子代理、终端访问 MCP、daemon MCP server、handoff、归档/标签、SDK 模型/命令/config 查询、plan usage/usage ring 及其协议消息/设置/前端组件/测试。
- 协议与数据模型按 TUI-only 清理：删除 `mode`、`engine`、`model`/`permissionMode`/`effort`/`permissionModes`/`agent`/`capabilities`/`linkedSessionId`/`coordinator*`/`archived`；`tuiState` 并入统一状态 `running/needs_input/idle/exited`；`externalTui` 改名为 `external`。
- 验收：A4、A8。
- 约束：C1、C13。

### R12 多 Session / 标签

多个 TUI Session 可同时运行、切换、分屏；各自独立 PTY、独立 Terminal Size；关闭标签不杀进程（可重新 Attach）。
- 验收：A1、A3。
- 约束：C4。

### R13 标题、状态与注意力

Session 标题来自只读 Transcript，并统一用于外部行、TUI 行与 Transcript 面板：Claude `custom-title`（用户显式）> `ai-title`（CLI 生成）> 旧 `summary` 行 > 首条人类 prompt（首行、截断 80）> 目录名，`last-prompt` 不作标题；Codex 先取 `$CODEX_HOME/session_index.jsonl` 的 `thread_name`，回退首条人类 prompt（首行、截断 80），再回退目录名。只有显式 Rename 设置 `userTitle`；Continue in TUI 与 `/clear` 都从当前对话重新派生标题，不冻结 AI/首条 prompt 标题。状态基态为 `running` / `needs_input` / `idle` / `exited`；`attached`（有订阅者）只叠加徽标，不改变基态。`exited` 由 `SessionEnd` hook 优先触发，500ms 轮询为安全网；状态机幂等。`needs_input → exited` 时对应的 Permission Card 一并关闭。
- 验收：A2、A7。
- 约束：C2、C5、C6。

### R14 图片与附件

TUI 支持粘贴/拖拽图片；图片条从 Transcript 读取人类 prompt 中的图片；图片预览/hover 缩略图/点击放大沿用现有实现；上传接口沿用上游。Claude/Codex 由 adapter 校验后把路径写入 Attach PTY；Pi 由每会话扩展的受限 `input` 转换把本 Session uploads 内的上传图片路径转成 Pi 图片内容块（普通输入路径仍是文本，不读写系统剪贴板，失败不写终端并显示错误）。
- 验收：A2。
- 约束：C5、C9。

### R15 唯一会话列表与外部终端对话

侧栏只有一份会话列表：TUI Session 行 + 外部终端对话行。
- 没有 `TUI | SDK` 分段控件、归档视图/归档操作、EngineTag、kind 徽标、handoff 入口；命令面板的 Ask aside / Rewind / 切换列表等 SDK 命令删除。
- TUI 行：rename/close/restart/delete 可用；delete = 杀 tmux + 清 metadata，不动 Transcript（C5）。TUI 的 cwd allowlist 限 Hub 本机；Side 上的目录在 UI 中禁用并说明。
- 外部终端对话行（无 TUI 记录的 transcript，含旧 SDK transcript）：只读——可查看 transcript/图片；未被活跃 CLI 持有时可 Continue in TUI 接管；**不能 rename、delete、restart、close**；被终端 CLI 持有时不可接管。
- 验收：A4、A7、A8。
- 约束：C5、C10、C12。

### R16 旧数据与迁移

- 启动时删除废弃的 `transcript-kinds.json` 与 `sessions.json`；旧 `settings.json` 中已删字段读取忽略、保存丢弃。
- 所有没有 TUI 记录的已有 transcript（含以前 SDK 产生的）作为外部终端对话行出现在唯一列表，不删除任何 transcript（C5）。
- 旧 SDK tab / URL hash / 通知：若按 Claude Session ID 找到对应 transcript → 重映射到外部终端对话行；找不到则静默移除；旧侧栏 kind 存储忽略；IndexedDB 中 SDK 会话 view cache 条目丢弃。
- 验收：A8。
- 约束：C5。

### R17 外围功能

- **Git commit message 生成**：保留按钮与设置；Project 生效 CLI 为 Claude 时一次性 `claude -p` 调用，为 Codex 时一次性 `codex exec --ephemeral --sandbox read-only`（prompt 走 stdin，`--output-last-message` 取结果），为 Pi 时一次性 `pi --print --no-session --no-tools --no-extensions --no-skills --no-prompt-templates --no-context-files --no-mcp`（prompt 走 stdin，忽略 Claude alias）；保留 `commitMessageInstruction`（全局+项目）与 `commitMessageModel`（默认 haiku；Codex/Pi 忽略 Claude alias）；删除 Engine 选择器、OpenCode model、`commitMessageWarm` 开关/warm 进程；取消时 abort 子进程。
- **账号切换**：Claude 保留全局与项目账号设置；Codex 有全局 `codex.account` 与项目 `account` 覆盖，保存的 Codex API key 账号以 `CODEX_API_KEY` 注入 Codex Session 启动环境；TUI 启动时向 tmux 注入对应凭据环境变量。保存的 Codex API key 账号可在 Settings 中 Test：一次性隔离 `CODEX_HOME` 中最小 ephemeral 只读 `codex exec`，不写 rollout/session、不改活动账号、不保存/广播结果；未知账号、缺 key 与未安装 Codex 报明确错误。Pi 不接入账号切换（`accountSwitch` gap）；`pi --no-session` 登录终端中由用户 `/login`。
- **配置对话框**：MCP / plugins / skills / marketplace 保留；Claude 用自写最小 CLI control 通道 / `claude plugin`；Codex 用 `codex mcp` / `codex plugin` 子命令与只读 skills/插件缓存/自定义 prompt 目录扫描（显示名称、描述与来源，CLI 锁定；不支持的单项动作说明原因）；Pi 用 `pi mcp`（仅 user/project scope，项目作用域带信任说明，OAuth 登录/登出来自 Pi 自己的 `pi mcp login`/`logout` 托管 PTY 流程，取消/超时/关闭终止等待进程；不提供 local）与 `pi install|remove|update`（仅 user/project scope，项目作用域带信任说明；列表带 package 元数据、`marketplacesSupported: false` 隐藏 marketplace UI、无启停开关）以及只读 skills + prompts 扫描（含 local/npm/git packages 的 manifest 与常规目录资源，CLI 锁定）；仅不支持的单项动作返回 `not_supported`。
- **删除**：plan usage / usage ring（设置行与标题栏环）、模型列表、slash 命令补全、SDK config 查询。
- 验收：A8。
- 约束：C13。

## 6. 质量属性

### Q1 延迟

局域网/Tailscale 典型 RTT 下：
- 按键到回显 p95 ≤ 50 ms；
- 输出到绘制 p95 ≤ 100 ms；
- 断线重连 ≤ 2 s；
- Replay 首屏 ≤ 500 ms。

### Q2 吞吐与内存

24×80、30 fps 重绘持续 10 分钟：无丢帧、无持续内存增长（>10%）；单 Session RSS 上限待 M0 实测后填入；服务整体上限在 SDK 删除后重新测量基线。

### Q3 保真

`/shi` 补全；颜色、Unicode/CJK、Nerd Font、鼠标、bracketed paste、alternate screen、scrollback 正确；TUI 不因 Web 层 Resize 抖动。

### Q4 手机

390×844 下无横向溢出；按键栏可用；IME 可用；触摸滚动与选择可用。

### Q5 可靠性

服务重启后 tmux 中的 Session 仍可 Attach；慢客户端不阻塞会话；FIFO/Attach 丢失可恢复；端口冲突有明确错误；`claude` 缺失有明确错误。

### Q6 安全

见 C9；无 secrets 进入日志/前端；伪造 hook 请求被拒绝；路径穿越与命令注入被阻止。

### Q7 可维护性

正式硬分叉，放弃 upstream：移除 `upstream` remote，以 `main` 为唯一基准独立演进，不同步或 cherry-pick 上游；上游代码与文档仅作历史参考。TUI 是唯一会话形态；新代码仍尽量隔离在 `tui-session`/`tui-hooks` 与新协议消息，但允许清理上游 SDK 代码。

### Q8 可观测性

结构化日志：session id、state transitions、attach/detach、reconnect、hook 拒绝、PTY 退出码；perf 指标可按 Session 聚合。

## 7. 验收

| ID | 场景 | 证据 |
|---|---|---|
| A1 | 端到端：创建 → Attach → `/shi` → `/ship` → 刷新 → 重启 → 手机 | 录屏/截图 + 手工清单 |
| A2 | 语义旁路：Transcript 时间线/图片、Hooks 权限/活动，无抓屏 | 截图 + 代码评审 |
| A3 | 性能：Q1/Q2 指标 | 测量脚本 + 3 次中位数 |
| A4 | UI 一致与硬分叉：P0/P1（删减后的 UI）+ 上游测试 | 截图 diff + CI |
| A5 | 安全：伪造 Origin/hook、路径穿越、命令注入 | 测试输出 + 评审 |
| A6 | 失败模式与回归：tmux/CLI 缺失、FIFO 丢失、端口冲突、Shell Terminal | 故障注入记录 |
| A7 | 多客户端与状态：双 tab 输入不串、手机不抢尺寸、idle 基态、`/clear` 后重启 resume 目标 | 录屏 + 手工清单 |
| A8 | SDK 删除与迁移：旧 transcript、旧 tab、设置清理、commit message/账号/配置对话框、依赖检查 | 自动化/手工记录 |

详见 [ACCEPTANCE.md](ACCEPTANCE.md)。

## 8. 里程碑

| 里程碑 | 内容 | 出口 |
|---|---|---|
| M0 | 单 Session、xterm、输入/Resize、Replay、`/shi` | A1 的最小路径 |
| M1 | tmux 持久化、重连、服务重启对账 | Q5 |
| M2 | Transcript 时间线/图片、Hooks 权限/活动；TUI 内 `/clear` 后重启的 resume 目标对账 | A2、A7 |
| M3 | 多 Session/tabs、手机按键栏、Shell Terminal 回归 | R12、Q4 |
| M4 | 上游壳对齐（P0/P1，删减后） | A4 |
| M5 | 性能/安全/运维硬化 | Q1/Q2/Q6 |
| M6 | 删除 SDK 会话/OpenCode、自写 transcript 读取层、单一列表、旧数据迁移 | ADR-0011、R11/R15/R16/R17、A8 |

## 9. 开放问题

已结算（2026-12-11 盘问）：1 → 默认 TUI（SDK 显式选择已随 SDK 删除而失效）；2 → focused tab 输入与 Resize，last-writer-wins + 50ms 节流（R15、A7）；4 → 服务重启不自动 resume，对账后列在列表、手动 Attach；5 → Permission Card 只读、超时 5s（DESIGN §10）；8 → Hub-only，Side 与 Windows 原生留 M5 后评估；9 → Replay 定 1 MiB 可配置（ADR-0007）。

已结算（2026-12-16 盘问，ADR-0011）：SDK 会话/OpenCode 等删除范围、硬分叉、旧数据归属、外部行只读、CLI 来源、配置 UI 保留方式、commit message 设置、transcript 读取层、单一列表与旧 tab 迁移。Model/Effort/Mode 芯片随 SDK 删除，TUI 由 CLI 自己管理。

已结算（2026-12-20）：Session 标题来源——Claude custom-title > ai-title > 旧 summary 行 > 首条人类 prompt > 目录名（`last-prompt` 不作标题）；Codex session_index thread_name > 首条 prompt > 目录名；`userTitle` 只由显式 Rename 设置。

仍开放：

10. Permission Card 网页审批的触发条件：TUI 弹窗在手机端难操作时再议。
11. PermissionRequest 网页审批（若启用）时多个浏览器同时审批的生效规则。