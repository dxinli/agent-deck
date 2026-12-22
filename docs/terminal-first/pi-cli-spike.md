# Pi CLI 接入事实调查（Spike）

> 状态：完成 · 2026-12-22 · 真实 `pi 1.11.0`（Linux/WSL，受管安装在 `~/.pi/agent`，`~/.local/bin/pi` 指向启动器）· 无生产代码改动
> 方法：每次探测都使用隔离的 `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR` 与独立 tmux session；用本地 mock OpenAI-completions 服务驱动真实 `pi` TUI 的回合、工具调用、中断、树导航与会话切换；用 `-e` 加载一个只观察事件的扩展并把事件写到临时 JSONL。用户 `~/.pi` 只读，未改动。
> 术语按 ADR-0014：Pi CLI / CLI Session ID / Hook Event / Session State / Needs input / Continue in TUI。

## 结论速览

| 主题 | 结论 | 对实现的影响 |
|---|---|---|
| 二进制与版本 | `pi --version` 输出 `1.11.0`；启动器在 `~/.local/bin/pi`，受管安装实际运行系统/受管 Node。基线 `pi >= 1.11.0`。 | `resolveBinary` 从 `PATH` 解析，`PI_UI_PI_BIN` 覆盖；版本不满足报 `pi_version_unsupported`。 |
| 会话文件 | JSONL v3：首行 `{"type":"session","version":3,"id","timestamp","cwd"}`；其后是 `id`/`parentId` 树（`model_change`、`thinking_level_change`、`message`、`compaction`、`session_info` 等）。默认路径 `<agentDir>/sessions/--<encoded-cwd>--/<ISO时间戳>_<id>.jsonl`；设置 `PI_CODING_AGENT_SESSION_DIR`/`--session-dir` 后文件直接放在该目录（不分目录）。首条 prompt 前不落文件。 | 读取层按最后一条 entry 沿 `parentId` 回溯得到 active branch；扫描会话目录时递归读首行取 `id`/`cwd`；文件按 `<时间戳>_<id>.jsonl` 命名。 |
| 新会话与恢复 | `--session-id <id>` 在当前目录打开已有或创建新会话（ID 可用 UUID；不存在时终端打印一条 "No project session found…; creating a new session" 提示）；`--session <id>` 按 Pi 自己的会话目录与记录 cwd 打开已有会话，找不到时打印 `No session found matching '<id>'` 并 exit 1。恢复已有会话时 `session_start.reason` 仍是 `startup`。 | 新建预生成 UUID 并以 `--session-id` 启动；恢复/重启用 `--session <uuid>`，不静默新建空会话。 |
| 每会话旁路注入 | `pi -e <file.ts>`（或 `--extension`）按调用加载扩展文件；TypeScript 由 jiti 直接加载，不需要打包；扩展在 Pi 进程内运行，Node 版本支持全局 `fetch` 与 `AbortSignal.timeout`。用户自己的扩展与内置扩展同时照常加载（不传 `--no-extensions`）。普通 `.js` 文件含 TS 语法会加载失败（用 `.ts` 或纯 JS）。 | 适配器为每个 TUI Session 生成 `<hooksDir>/pi-<sessionId>.ts`（0600），启动命令加 `--extension <file>`；扩展把事件 HTTP POST 到现有 loopback `/api/hooks/<sessionId>/<token>`；不改 `~/.pi/agent`。 |
| 扩展事件 | 已实测事件：`project_trust`、`session_start`（`reason: startup|new|resume|fork`，`previousSessionFile`）、`session_info_changed`、`session_before_switch`、`session_before_fork`、`session_before_tree`、`session_tree`、`session_shutdown`（`reason: quit|new|fork|resume|reload`，换会话带 `targetSessionFile`）、`input`、`before_agent_start`（`messageType`/`prompt`/`images`）、`agent_start`、`agent_end`、`agent_before_settle`、`agent_settled`（`aborted`）、`turn_start`/`turn_end`、`message_start`/`message_end`、`tool_call`（`toolName`/`toolCallId`/`input`）、`tool_result`、`tool_execution_end`（`isError`/`durationMs`/`result`）、`ui_prompt_start`/`ui_prompt_end`（`reason:"ui_prompt"`, `kind`, `title`）。`ctx.sessionManager` 提供 `getSessionId()`/`getSessionFile()`/`getCwd()`/`getSessionName()`；`ctx.getContextUsage()` 返回 `{tokens, contextWindow, percent}`。 | 事件映射见 ADR-0014；退出只认 `session_shutdown.reason === "quit"`；`/new`、`/fork`/`/clone`、`/resume` 走 `session_start` adopt 新会话 ID/文件；`/tree` 不换文件。 |
| 原生审批 | Pi 原生**没有逐工具审批弹窗**（安全文档："does not ask for approval before every tool call"）；`ui_prompt_start/end` 只在扩展的 `ctx.ui.select/confirm/input/editor/custom` 时触发。项目信任弹窗只发 `project_trust` 事件，不触发 `ui_prompt_start`。 | `permissionCard` 标 gap；`Needs input` 由 `ui_prompt_start/end` 与 `project_trust`（观察，不代答）驱动；不安装会改变 Pi 行为的审批扩展。 |
| 项目信任 | 项目含 `.pi/settings.json` 等受保护资源时，启动先弹 “Trust project folder?”；接受后写 `<agentDir>/trust.json`（`{"/path": true}`）并继续，随后才发 `session_start`。`-e` 扩展在信任弹窗之前已加载并收到 `project_trust`。 | 适配器不传 `--approve`/`--no-approve`、扩展不处理 `project_trust`，把决定留给用户；`project_trust` 事件只上报 needs_input/activity，`session_start` 清除。 |
| 会话内切换 | `/new` 生成新 UUID 与新文件，`session_shutdown {reason:"new", targetSessionFile}` 后 `session_start {reason:"new", previousSessionFile}`；`/clone` 为 `reason:"fork"`（先写新文件）；`/name` 追加一条 `session_info` entry 并发 `session_info_changed`；`/tree` 只移动内存中的 leaf（`session_tree {newLeafId, oldLeafId}`），不追加文件内容——退出后文件末条仍是旧 leaf，重开按文件末条恢复。 | 新 `session_start` 的 `sessionId`/`sessionFile` 接管为新 `cliSessionId`/transcript；Transcript 读取以文件最后一条 entry 为 leaf；`/tree` 移动但无新 entry 时文件呈现旧分支（已知限制，新消息追加后即反映新分支）。 |
| TUI 模式 | 默认 `fullscreen` 使用 alternate screen（tmux `#{alternate_on}` = 1）；`--tui-mode regular` 使用普通 scrollback（= 0），两者在 tmux 中均正常运行。 | 用默认 fullscreen；不加 `--tui-mode`；spike 中未发现 Replay/快照障碍。 |
| 中断/错误 | Esc 中断运行中的工具：`tool_result`/`tool_execution_end` `isError:true`，随后 assistant `message_end` `stopReason:"aborted"`，`agent_end` 后 `agent_settled {aborted:true}`；`agent_end` 在自动重试/压缩/排队继续前就会发，不能当最终 idle。 | `agent_settled` 映射为 Stop/Interrupt；`agent_end` 忽略；错误/中断在 Transcript 中映射为 `notice`/`turn_interrupted`。 |
| 图片粘贴 | Pi 的 `Ctrl+V` 从系统剪贴板读图（`wl-paste`/`xclip`/PowerShell）；在 TUI 里输入本地图片路径（无论手打还是 `@` 选择后插入）只是普通文本，`before_agent_start.images` 为空，user message 仍是 `[{type:"text",...}]`。 | `imagePaste` 标 gap（浏览器上传的本地路径不能经 PTY 变成 Pi 的图片附件）；Pi 自己在终端粘贴的图片存在 session JSONL 的 `ImageContent`（base64）里，Transcript 读取层仍可按 `media` 回放。 |
| 活跃持有者 | `pi` 进程把进程标题/argv 覆盖成 `pi`（`/proc/<pid>/cmdline` 不含 session id）；运行期间不持有 session 文件 fd，也无锁文件；实测 `--session <id>`/`--resume` 从其他目录打开会话时进程 cwd 仍是启动目录（Pi 不 chdir），初始 `/proc/<pid>/environ` 可见 `PI_CODING_AGENT_DIR`/`PI_CODING_AGENT_SESSION_DIR`；`--agent-dir`/`--session-dir` 等 CLI 参数不可见。 | Linux 上用只读 `/proc` 探测（`cli/pi-holders.ts`）：claude-ui 启动的进程带 `PI_UI_CLI_SESSION_ID` 标记精确归属；未标记的用户终端 `pi`（参数不可见、可 `--session <path>` 从任意目录打开任意会话）或无法检查的 Pi 进程存在时 fail closed：所有外部 Pi 行 live/只读、Continue in TUI 拒绝 `session_running`；无 `/proc` 平台 `continueInTui` 为 gap。探针不创建/锁定/修改/删除任何 Pi 文件。 |
| 标题 | `session_info` entry 的 `name`（来自 `/name` 或 `--name`）是用户显式标题；无 `name` 时回退首条人类 prompt（首行截断）再回退目录名。Pi 没有 AI title。 | 映射为 `customTitle`（session_info）与 `promptTitle`（首条人类 prompt），`summary = customTitle ?? promptTitle ?? 目录名`。 |
| Context usage | 扩展 `ctx.getContextUsage()` 在 `session_start`（含恢复已有会话）返回 `{tokens,contextWindow,percent}`；`message_end` 的 assistant `usage` 含 `input/output/cacheRead/cacheWrite/reasoning/totalTokens`；`pi --offline --list-models` 打印 `provider model context max-out thinking images`（context 为 1000 进制 `200K`/`1M`/`1.0M`）。 | 扩展只在 settled 边界 `session_start`、`agent_settled`、`session_compact`、`session_shutdown` 上报 `contextUsage`（不报 assistant `message_end` 的中间估计）；适配器把 settled 值写入 daemon 自有 sidecar（按 CLI Session ID，重启后加载）并支持 `transcript.context(ref)`（`contextMeterQuery: true`）；无 settled 值时回退 transcript 最近 assistant usage + `models.json`/`models-store.json` 精确窗口，再用隔离 agentDir 的 `pi --offline --list-models` 目录解析内置模型窗口；无法解析则隐藏 meter。 |
| 配置命令 | `pi mcp list --json` 输出 `{servers:[{name,scope,source,enabled,exposure,transport,state,tools,error}], errors}`；`pi mcp add <name> [--env K=V] [--header K=V] [--url ...] -- <cmd> ...`、`pi mcp add -l` 写 `<project>/.pi/mcp.json`（项目未信任时会提示被忽略）；`pi mcp remove`、`login`/`logout`；`pi list` 列已装 packages；`pi install <source> [-l]`/`pi remove` 改 `settings.json` 的 `packages`（本地路径存为相对 agentDir 的路径）；`pi update --extensions`/`--extension <source>`。 | `pi-config.ts` 按上述命令与 JSON 文件实现 MCP / Pi packages / 只读 skills+prompts；不支持的单项动作返回 `not_supported` 并说明。 |
| Commit message | `pi --print --no-session --no-tools --no-extensions --no-skills --no-prompt-templates --no-context-files --no-mcp --system-prompt "..." --model <m>` 可用，prompt 走 stdin，stdout 为最终 assistant 文本，不写会话文件；模型不存在时 stderr 报错、exit 1。 | 一次性生成用上述参数；忽略 Claude model alias（`commitMessageModelAliases: false`），取消时 kill 子进程。 |
| 登录 | `pi auth login <provider>` 必须带 provider，不带参数只打印 usage；TUI 内 `/login` 可选择 provider 并保存到 `auth.json`。 | `accountSwitch` 标 gap（不接入账号切换）；必填的 `login` 终端用 `pi --no-session`（不落会话文件的交互 TUI，用户在里面执行 `/login`），标题 "Pi login"。 |
| 技能/提示模板 | skills 来自 `<agentDir>/skills`、`~/.agents/skills`、项目 `.pi/skills`、`.agents/skills`（向祖先找到 repo root）及 packages；prompt templates 来自 `<agentDir>/prompts` 与 `.pi/prompts` 的直接 `.md` 子文件。 | Skills/Slash commands 对话框对 Pi 只读列出 `kind: "skill" | "prompt"`，`lockedBy: "cli"`；`skills.setState` 返回 `not_supported`。 |

## 活跃持有者探测（GH-88）

2026-12-22 在隔离 `PI_CODING_AGENT_DIR`/`PI_CODING_AGENT_SESSION_DIR` + 独立 tmux 下用真实 `pi 1.11.0` 复查：

- `process.title = "pi"` 同时覆盖 `/proc/<pid>/comm` 与 `cmdline`（原始 argv 区被清零为 `pi\0...`）；session id、cwd 参数（`--session`/`--session-id`/`--resume`）、`--agent-dir`/`--session-dir` 都不可见。
- 恢复会话时 **Pi 不 `chdir`**：从 `/tmp/.../other` 启动 `pi --session <id>` 打开 header `cwd=/tmp/.../proj` 的会话，进程 `/proc/<pid>/cwd` 仍是 `/tmp/.../other`。因此仅按 cwd 匹配会漏掉跨目录 `--session <path>` 的持有者。
- 运行期间 `/proc/<pid>/fd` 没有 session JSONL 或目录 fd，也没有锁文件；初始 `environ` 只有启动时的环境（含 `PI_CODING_AGENT_DIR`/`PI_CODING_AGENT_SESSION_DIR` 若用户设置），没有 session id；`process.env.PI_CODING_AGENT` 是运行后设置的，不在初始 environ 中。
- 结论：无法从进程信息得到具体会话 ID。claude-ui 只为自己的 TUI 启动命令导出 `PI_UI_CLI_SESSION_ID=<CLI Session ID>` 标记，探针读到标记时精确归属该会话；用户自己终端启动的 `pi` 没有标记，视为可能持有任意会话。

探测规则（`packages/daemon/src/cli/pi-holders.ts`，只读 `procRoot`，默认 `/proc`，可注入测试 proc root）：

- 枚举数字 pid，跳过自身；`comm === "pi"`（或启动窗口内 cmdline 含 `pi`/`pi-coding-agent`）识别 Pi 进程；读取 `cwd` 链接与初始 `environ` 中的标记。
- 任一 Pi 进程的 `comm`/`cmdline`/`cwd`/`environ` 非“进程已退出”错误（如权限不足）→ `uncertain`，fail closed。
- `mayHoldAny`（Continue in TUI 接管门控）：有 `uncertain`、任一未标记 Pi 进程，或标记进程就是该会话 → 拒绝 `session_running`；只有无 Pi 进程或只有 claude-ui 管理的其他会话进程时放行。`heldBy`/`heldByAny`（生命周期/drift）只按标记 ID 或同 cwd 的未标记进程近似，避免无关终端 `pi` 误删退出记录；外部行 `liveHolders()` 在存在未标记进程或 `uncertain` 时把所有 Pi 外部行标为 live/只读。
- 平台限制：没有可读 `/proc` 的平台（macOS、Windows 等）`continueInTui` 保持能力 gap，reason 说明需要 Linux `/proc`，UI 隐藏 Continue。容器/hidepid 看不到其他用户进程时只覆盖同一用户（同用户 Pi 仍可见）；不同用户 Pi 通常也无权写本用户会话文件。探针只读：只 `stat`/`readdir`/`readlink`/读文件，不写、不锁、不创建、不删除任何文件，也不发信号。
- 残余限制：Pi 进程内 `/new`/`/fork`/`/resume` 切换会话后标记仍是启动时的 ID；旧会话会被保守地标为 held，新会话由 TUI 记录的 `cliSessionId` 所有权阻止重复接管；若 hook 丢失可能跟不上新 ID（极窄窗口）。用户终端 Pi 无法精确匹配时一律 fail closed。

## 风险与未知

- 活跃持有者探测依赖 Linux `/proc`；没有 `/proc` 的平台继续把 `continueInTui` 作为 gap。只要有未标记的用户终端 `pi` 进程（任意目录）或不可检查的 Pi 进程，所有外部 Pi 会话都保持只读，直到这些进程退出；这是 Pi 隐藏命令行参数且 `--session` 不 `chdir` 下的保守代价。

- `pi mcp login` 的 OAuth 流程是交互式终端（打开浏览器并等待回调/粘贴重定向 URL）；非 TTY 下无法像 Codex 那样把 authUrl 与回调交给浏览器对话框。GH-90 由 `pi-login.ts` 在托管 PTY 中运行 `pi mcp login <server> [-l]`，读取授权 URL 并把粘贴的回调 URL 写入登录进程；取消/超时/对话框关闭用加法消息 `mcp.cancelAuth` 结束等待进程并清空 flow，凭据只由 Pi 写入 `mcp-auth.json`，`mcp.logout` 走 `pi mcp logout`。
- `/tree` 仅移动 leaf 且尚未追加新 entry 时，磁盘上的文件仍以旧 leaf 为末条；Transcript 面板按文件读取，需等下一条 entry 才反映新分支。
- 扩展在 `session_shutdown` 的 POST 可能来不及完成（进程退出）；Session State 的 `exited` 由 daemon 的进程/轮询对账兜底。
- 真实 Pi 版本更新快；基线按本机验证的 `1.11.0`，升级时需关注扩展事件与 CLI 选项变化。