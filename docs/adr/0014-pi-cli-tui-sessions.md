# ADR-0014：接入 Pi CLI 作为第三种 TUI CLI

- 状态：accepted（2026-12-22 盘问确认）
- 日期：2026-12-22
- 关联：修订 [ADR-0012](0012-multi-cli-tui-sessions.md) 中「CLI 只有 Claude Code CLI / Codex CLI 两种」的表述（术语、字段、适配器边界仍沿用 ADR-0012，不恢复 ADR-0011 删除的 SDK/OpenCode Engine）；C1、C5、C6、C9、C11、C13；事实见 pi-cli-spike（历史记录，已从文档树删除）；[CONTEXT.md](../../CONTEXT.md)、[GLOSSARY.md](../../CONTEXT.md)
- 修订：[ADR-0049](0049-provider-apply.md) 为 C5 增加 **Provider apply** 例外：用户显式触发时，agent-deck 可写 `<agentDir>/models.json` 的 `providers` 与 `<agentDir>/settings.json` 的 `defaultProvider`/`defaultModel`/`enabledModels`；其它情况 Pi 文件仍按 C5 严格只读。

## 背景

agent-deck 的 TUI Session 已支持两种交互式 CLI（Claude Code CLI、Codex CLI，ADR-0012）。现在要把 **Pi CLI**（`pi`，本机验证 `1.11.0`）作为第三种 TUI CLI 接入，延续 TUI-only 架构与窄 `CliAdapter` 接缝。Pi 与 Claude/Codex 的差异（spike 实测）：

- 会话是 v3 树的 JSONL（`~/.pi/agent/sessions/.../<ts>_<id>.jsonl`），不是线性记录；
- 没有原生 hooks 配置或 HTTP hook transport；扩展（TypeScript/JS 模块）可通过 `-e <file>` 按调用加载，订阅生命周期事件；
- 原生没有逐工具审批弹窗；
- `--session-id <id>` 可在启动时指定会话 ID，`--session <id>` 按 ID 恢复（找不到会报错）；
- 没有会话锁/活跃持有者信号；进程标题隐藏了命令行参数；
- 终端输入本地图片路径不会被当作图片附件；从系统剪贴板粘贴才会产生图片内容块；
- 有 `pi mcp`、Pi packages（`pi install/remove/list`）、skills 与 prompt templates、`pi --print` 一次性模式。

## 决策

### 1. 形态与命名

- Pi CLI 走**交互式 TUI**：`pi` 在 tmux 里跑，浏览器 xterm 查看/操作，与 Claude Code CLI、Codex CLI 并列；**不走** `--mode rpc`/`--mode json`/SDK 嵌入（那会恢复 ADR-0011 删除的 Engine 形态）。
- 术语用 **Pi CLI**；协议与记录 `cli: "claude" | "codex" | "pi"`；Session、TUI Session、CLI Session ID、Default CLI、Transcript、Hook Event 等定义扩展为包含 Pi。
- `sessions.defaultCli` 与 Project `cli` 覆盖接受 `pi`；新会话启动块与 CLI 标识显示 Pi。
- 二进制：`pi` 从 `PATH` 解析，`PI_UI_PI_BIN` 可覆盖；找不到报 `pi_missing`；基线 `pi >= 1.11.0`，版本不符报 `pi_version_unsupported`（只阻止 Pi 会话创建）。

### 2. 首版范围与能力表

除下表的 gap 外，Pi 支持应用里所有能力（「能做尽做」）；不做账号接入（Pi 没有订阅账号切换）。

| 能力 | 判定 | 说明 |
|---|---|---|
| `create` / `resume` / `hooks` / `transcript` / `titles` / `externalConversations` / `interactiveCommands` / `configDialogs` | supported | 见下文各节 |
| `commitMessage` | supported，`commitMessageModelAliases: false` | 一次性 `pi --print --no-session`；忽略 Claude model alias |
| `contextMeter` | supported，`contextMeterQuery: true` | 扩展在 settled 边界上报 `ctx.getContextUsage()`，daemon 自有 sidecar 持久化；适配器提供 `transcript.context(ref)` |
| `accountSwitch` | gap | Pi 凭证由 Pi 自己的 `/login` / `auth.json` 管理；agent-deck 不做 Pi 账号表单与切换 |
| `permissionCard` | gap | Pi 没有内置逐工具审批弹窗；不安装会改变 Pi 行为的审批扩展 |
| `continueInTui` | supported（Linux `/proc`）；其他平台 gap | 只读扫描 live `pi` 进程，无法证明会话空闲时 fail closed；见第 5 节与 spike |
| `subagents` | gap | Pi 核心没有子代理；第三方扩展的子会话不在范围 |
| `imagePaste` | supported，`daemonImageAttach: true` | 上传到该 Session 自己 uploads 文件夹的图片路径由每会话扩展的 `input` 事件转成 Pi 图片内容块并移除路径词；Daemon 把扩展声明支持 `[Image #N]` 的 CLI Session ID 持久化到 `pi-image-markers.json`，重启后仍用标记输入而不是长路径；普通输入路径仍是文本；不读写系统剪贴板；Pi 自己粘贴产生的图片仍在 Transcript 中只读回放（GH-87） |

### 3. 旁路事件：每会话 `-e` 扩展

- `hooks.install` 为每个 TUI Session 生成 `<hooksDir>/pi-<sessionId>.ts`（0600），嵌入该会话的 loopback 端点 URL（`/api/hooks/<sessionId>/<token>`）；启动命令加 `--extension <file>`。
- 扩展基本上是只读观察者：订阅生命周期事件，把精简后的 JSON POST 到现有 loopback 端点；不修改用户配置、不写 `~/.pi/agent`、不注册命令/工具。唯一例外是 GH-87 的 `input` 图片转换：仅当 `source === "interactive"` 的输入中出现绝对路径词，且该路径严格位于本 Session 自己的 uploads 文件夹（`uploadDir`）内、是受支持图片（PNG/JPEG/GIF/WebP，扩展名、文件头、大小、普通文件、realpath 包含关系都通过）时才移除该路径词并返回 `{action:"transform", text, images}`（保留已有 `event.images`）；其他文本与路径原样 `continue`。校验失败时 `notify` 错误、恢复编辑器文本并返回 `handled`，绝不把路径当文本提交；daemon 侧 `tui.imagePaste` 也先按同一规则校验，失败不写终端。用户自己的扩展与内置扩展照常加载（不传 `--no-extensions`）。
- 事件映射（复用归一化 hook 模型，新增 `UiPromptStart`、`UiPromptEnd`、`ContextUsage`、`TitleChanged` 四种 kind）：
  - `session_start` → `SessionStart`：`reason`（`startup`/`resume`/`new`/`fork`）映射 source；`ctx.sessionManager.getSessionId()` 与 `getSessionFile()` 作为权威会话 ID / transcript 路径；`/new`、`/fork`、`/clone`、`/resume` 时 adopt 新 `cliSessionId`；
  - `session_shutdown`：仅 `reason === "quit"` → `SessionEnd`（退出）；`reload`/`new`/`resume`/`fork` 不退出，后跟 `session_start`；
  - `before_agent_start`（`messageType: "user"`）→ `UserPromptSubmit`；
  - `tool_call` → `PreToolUse`（工具名、输入、摘要）；`tool_execution_end` → `PostToolUse` / `PostToolUseFailure`（`isError`）；
  - `agent_settled`：`aborted: true` → `Interrupt`，否则 → `Stop`；`agent_end` 不作最终 idle；
  - `ui_prompt_start` / `ui_prompt_end` → `UiPromptStart` / `UiPromptEnd`：驱动 `needs_input` 与恢复，不生成 Permission Card；`project_trust` 事件也映射 `UiPromptStart`（activity 标出待信任），不代答，`session_start` 清除；
  - `session_before_compact` / `session_compact` → `PreCompact` / `PostCompact`；
  - `session_info_changed` → `TitleChanged`（触发标题刷新）；`session_tree` → `SessionTree`（携带 `newLeafId`/`oldLeafId`；只触发 transcript 刷新并更新适配器的 stamped leaf hint，不改状态/卡片）；`session_start`/`agent_settled`/`session_compact`/`session_shutdown` 在 settled 边界附带 `contextUsage`（扩展 `ctx.getContextUsage()` + 最近 assistant usage 的 breakdown）。assistant `message_end` 的中间估计不再上报（旧 `context_usage` payload 仍可解析为 `ContextUsage`，但不会覆盖 settled 缓存）。
- 扩展只忽略所有错误（POST 超时/失败不影响 Pi）；`session_shutdown` 的 POST 允许短超时等待，进程被杀时由 daemon 的进程对账兜底 `exited`。

### 4. 会话身份、启动与恢复

- `cliSessionId` 用 UUID。新建：daemon 生成 UUID，`cliSessionId` 立即可知，启动命令 `pi --extension <file> --session-id <uuid>` 在会话 cwd 运行。
- 恢复/重启：`pi --extension <file> --session <uuid>`（在记录的 cwd 运行，按 Pi 自己的会话目录查找；找不到会明确失败，不会静默新建）。
- TUI 模式用 Pi 默认 `fullscreen`（不加 `--tui-mode`）；spike 验证 tmux+xterm 下正常。
- 项目信任：不传 `--approve`/`--no-approve`，扩展不处理 `project_trust`；信任弹窗留给用户在浏览器 TUI 中作答（用户自己的扩展/保存的 `trust.json` 优先级照旧）。

### 5. Transcript 读取与标题

- 只读读取 Pi v3 JSONL（C5：不写、不改名、不迁移、不删除）：解析首行 `session` 元数据。默认按文件**最后一条 entry** 作为 leaf 沿 `parentId` 回溯到根得到 active branch；Pi `/tree` 导航由 `session_tree` 上报 `newLeafId`/`oldLeafId`，适配器在内存 LRU（最多 64 条，按 CLI Session ID）缓存带文件 stamp（ino:size:mtime）的 leaf hint，并在文件 stamp 仍一致时按 hint 的 leaf 取 active branch（`null` 表示根 → 空分支；未知 id 回退文件末条；`SessionStart`/`SessionEnd` 清空 hint）。任何新追加 entry 改变 stamp，hint 立即失效、文件末条重新权威；daemon 重启后无内存 hint，回退文件末条；**不写任何 leaf sidecar 或 Pi 文件**。非线形分支在 `TuiTranscriptResult.branchKey` 标出（`root` 或 `leaf:<id>`，无有效 hint 时缺省），UI 在 branchKey 变化时替换而非合并旧分支 parts。外部 Pi 会话没有每会话扩展，仍按文件末条显示 `/tree` 移动直到追加新 entry 或 Continue in TUI 接管（残余限制）。
- 映射到现有 `Part` 模型（不新造 Part 类型）：
  - user `message` → `user_text`（`ImageContent` 内联 base64 走 data URL / omitted 标记，经 `media` 回放）；
  - assistant `content`：`text` → `assistant_text`，`thinking` → `thinking`，`toolCall` → `tool_call`（内置工具名映射为 Bash/Read/Edit/Write/Grep/Glob/LS，未知扩展工具保留原名；输入保留对象并规范化 `command`/`file_path` 等摘要字段）；
  - `toolResult` → `tool_result`（按 `toolCallId` 合并，`isError`；内容含图片时为协议 image blocks；`details.exit_code` 记入 `tool_call.exitCode`）；
  - `compaction` entry → `compaction` part；assistant `stopReason: "error"` → `notice`，`"aborted"` → `turn_interrupted`；
  - 忽略 `system` 消息、`model_change`、`thinking_level_change`、`usage`、`custom`、`custom_message`、`context_edit`、`branch_summary` 等非对话条目；`session_info` 只作标题来源。
- 标题优先级：`session_info.name`（用户显式 `/name` 或 `--name` → `customTitle`）> 首条人类 prompt（首行截断 80，跳过 `/` 命令等非 prompt）> 目录名；无 AI title。
- 外部 Pi 会话：扫描 Pi 会话目录（默认 `<agentDir>/sessions`，遵守 `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR` / settings `sessionDir`）列出只读外部行。
- 活跃持有者探测（GH-88，`cli/pi-holders.ts`）：Pi 1.11.0 无会话锁、运行期间不持 session 文件 fd，进程标题/argv 被覆盖为 `pi`；实测 `--session`/`--resume` 不改变进程 cwd（仍是启动目录）。Linux 上以只读方式扫描 `/proc`（`comm`/`cmdline`、`cwd`、初始 `environ`），不创建、锁定、修改或删除任何 Pi 文件或 trust 状态。agent-deck 启动的 Pi 进程在 launch 命令中导出 `PI_UI_CLI_SESSION_ID` 标记其 CLI 会话 ID，可精确报告该会话为 held；未标记的用户终端 `pi` 进程（参数不可见，且可能通过 `--session <path>` 从任意目录打开任意会话）或任一无法检查的 Pi 进程存在时，探针不确定：所有外部 Pi 行保持 live/只读，Continue in TUI 以 `session_running` 拒绝（fail closed）。没有 Pi 进程（或只有 agent-deck 管理的其他会话）时，空闲外部会话可通过现有 manager 接管路径 Continue in TUI。没有可读 `/proc` 的平台，适配器把 `continueInTui` 标为 gap 并给出平台原因，UI 隐藏 Continue 动作。进程内 `/new`/`/fork`/`/clone`/`/resume` 切换时（Pi 没有 `/clear`；Claude Code / Codex 的 `/clear` 同样换 CLI 会话 id，由 manager 通用 previous 机制处理），记录把旧 CLI 会话 id 记入 `previousCliSessionIds`（随 registry 持久化）：旧 transcript 仍在磁盘，但不作为 External 行列出，也不允许其他 TUI Session 接管，drift 不会回拉；launch 命令同时导出稳定的 `PI_UI_TUI_SESSION_ID`，holder 探测按该 TUI 记录当前的 `cliSessionId` 解析（旧进程没有稳定的 TUI Session 标记时按 pane pid 关联，reconcile 把启动会话 id 归入 `previousCliSessionIds`），避免 `/new` 后旧标记把旧会话多标为 held 或让 drift 切回旧会话。限制见 spike。
- Context：适配器把 settled 的 `ContextUsage`（按 CLI Session ID）持久化到 daemon 自有 sidecar（`<configDir>/pi-context.json`，原子写、保留最近条目、容忍损坏/缺失），启动时加载；`transcript.context(ref)` 优先返回它。无 settled 值时回退为最近 assistant `usage` + 模型 `contextWindow`：先查 `models.json`/`models-store.json` 的精确配置，再经 `pi --offline --list-models` 解析内置模型目录（在一次性隔离 agentDir 中运行，避免写用户 Pi 状态，C5；结果缓存）。无法解析窗口则不产 meter（绝不伪造 0）；中间 turn 估计不覆盖 settled 值；显示在 TUI Session header 与 Transcript 面板（同一 `tui.context` 结果）。

### 6. 配置对话框、提交信息、登录与 C5 例外

- 按 Project 生效 CLI 分派配置对话框后端（Claude 控制通道 / Codex CLI / Pi CLI）。Pi 的映射：
  - **MCP**：`pi mcp list --json` 读状态/工具，读写 `<agentDir>/mcp.json` 与 `<project>/.pi/mcp.json`；对话框只提供 Pi 的 user/project 作用域（无 local；后端对 local/未知 scope 返回 `bad_request`，不做隐式映射），并在项目作用域显示信任说明（Pi 在项目被信任前忽略 `.pi/mcp.json`，agent-deck 不代批信任）。新增/移除走 `pi mcp add/remove`（含 `--env`/`--header`/`--url` 与 `-l`），启停按请求 scope 改写对应定义文件中条目的 `enabled`，logout 走 `pi mcp logout`（项目作用域加 `-l`）；OAuth 登录走 `pi mcp login <server> [-l]` 的托管 PTY 流程（`pi-login.ts`：扫描 `Sign in to MCP server "<name>" in your browser:` 后的授权 URL，把粘贴的重定向 URL 写入等待中的登录进程，成功后广播 `config.changed`/刷新列表）。取消、超时和对话框关闭通过新增的加法消息 `mcp.cancelAuth` 结束等待进程并清空 flow；凭据只由 Pi 写入自己的 `mcp-auth.json`，agent-deck 不记录或存储回调 URL、token 或原始 CLI 输出，错误行会脱敏。reconnect 重新执行 `pi mcp list --json`。Pi 自己的 `openBrowser`（daemon 主机上 `xdg-open` 等）保持尽力而为；远程使用可粘贴重定向 URL。
  - **Plugins → Pi packages**：列表读用户/项目 `settings.json` 的 `packages`/`extensions`（`pi list` 的语义），安装 `pi install <source> [-l]`，移除 `pi remove`，更新 `pi update --extension <id>`；不造 marketplace/available 目录；`plugins.list` 返回 `marketplacesSupported: false`，对话框据此隐藏 Marketplaces tab 与 marketplace 专属控件（Claude/Codex 字段缺省仍显示）；marketplace 消息仍返回 `not_supported`。列表从 Pi 托管布局解析 local/npm/git package 目录并读 `package.json` 的 `name`/`description`/`version`（缺省/损坏时降级为 source），不提供启停开关（存在即启用，`toggleable: false`）。`plugins.list` 也返回 Pi 的 user/project scopes 与项目信任说明（项目包/settings 在 Pi 信任项目前被忽略，agent-deck 不代批信任）；`plugins.install`/`uninstall` 拒绝 local/未知 scope（`bad_request`）。Pi 只在项目被信任后加载 `.pi/settings.json` 里的 project packages。
  - **Skills / 自定义 prompts**：只读列出 `<agentDir>/skills`、`~/.agents/skills`、`<project>/.pi/skills`、`.agents/skills`（向祖先到 repo root）、settings 的 `skills` 数组与 packages 的资源，以及 `<agentDir>/prompts`、`<project>/.pi/prompts` 的直接 `.md` 文件；installed packages（local/npm/git，复用 `pi-packages.ts` 的只读布局解析）按 `package.json` 的 `pi.skills`/`pi.prompts`（含 glob 与 `!`/`+`/`-` 过滤）以及没有对应 manifest 字段时的常规 `skills/`/`prompts/` 文件夹扫描，settings 的 object-form package 过滤（`skills`/`prompts`、`[]` 禁用、`autoload: false`）收窄结果；畸形/不可读资源跳过。行带 `kind: "skill" | "prompt"`、描述与来源，`lockedBy: "cli"`；`skills.setState` 返回 `not_supported`。
- **Commit message**：Project 生效 CLI 为 Pi 时一次性运行 `pi --print --no-session --no-tools --no-extensions --no-skills --no-prompt-templates --no-context-files --no-mcp --system-prompt <COMMIT_SYSTEM>`（prompt 走 stdin，忽略 Claude model alias）；取消/超时/错误映射沿用现有 `cancelled`/`timeout`/`generate_auth`/`generate_failed`。
- **登录终端**：`CliAdapter.login = { args: ["--no-session"], title: "Pi login" }`；因为 `accountSwitch` 是 gap，Settings 仍显示 gap 原因，不新增账号表单；登录终端打开不落会话文件的交互式 Pi，用户在里面执行 `/login` 选择 provider。
- **C5 例外边界**：仅当用户在 agent-deck 的配置对话框里主动新增/移除 Pi MCP server 或 Pi package（以及启停 MCP server 的 `enabled`）时，适配器可改写 Pi 的 `mcp.json` 与 `settings.json`（保留无关内容与 JSON 结构）；用户通过 [ADR-0049](0049-provider-apply.md) 的 **Provider apply** 显式触发时，可写 `<agentDir>/models.json` 的 `providers` 与 `<agentDir>/settings.json` 的 `defaultProvider`/`defaultModel`/`enabledModels`（保留无关内容）；除此之外，Pi 的 session JSONL、`auth.json`、`models.json`、`trust.json`、`mcp-auth.json`、`mcp.log`、cache 全部严格只读，Transcript 永不写。Context sidecar 是 daemon 自有文件（daemon config/state dir），不属于 Pi 状态；`pi --list-models` 也在隔离的临时 agentDir 中运行并清理。

### 7. 实施顺序与测试

1. Spike（完成，见 pi-cli-spike（历史记录，已从文档树删除））。
2. 文档：本 ADR、GLOSSARY、CONTEXT、DESIGN、REQUIREMENTS、CONSTRAINTS。
3. 核心适配器：协议 `CLI_NAMES` 加 `pi`；`pi-bin.ts`（PATH/`PI_UI_PI_BIN`/版本）；`cli/pi.ts`（二进制/预检/启动与恢复/会话 ID/能力表/transcript 适配/登录）；`cli/pi-hooks.ts`（扩展生成、payload 解析与状态机）；`pi-transcript.ts`（会话扫描、只读读取、标题、media、context）；server 注册适配器与 Pi 配置后端。
4. 其余能力：`pi-config.ts`（MCP/Pi packages/只读 skills+prompts，GH-89/90/91/92）、commit message、context meter（GH-94 sidecar + 内置模型目录）、外部会话列表与活跃持有者探测（GH-88：Linux `/proc` 上启用 Continue in TUI，其他平台保持 gap）、图片附件（GH-87 作用域扩展 `input` 转换）、`/tree` leaf hint（GH-93）。
5. 测试与验证：CI 不依赖真实 `pi`；用录制的 Pi v3 session JSONL fixtures、`CliAdapter` 契约测试（三个适配器同一组不变量；无 Permission Card 的适配器走 `needs-input` 语义）、扩展生成/解析/reducer 单测、`pi-config` 单测；真实 Pi 只在本地验证；测试文件按 `docs/testing.md` 打标签。

## 为什么

- 用户需要真实交互式 Pi TUI（与它自己的扩展、命令、模型配置、项目信任行为一致）；非 TUI 驱动会重蹈 ADR-0011 删除 SDK 引擎的覆辙。
- 每会话 `-e` 扩展是 Pi 上唯一的零侵入旁路方式：不改用户 `settings.json`、不污染 `~/.pi/agent`、不影响用户自己终端的 `pi`；也避免了 Codex hooks 信任弹窗那类问题。
- `--session-id` 预先生成 UUID 让新会话 ID 立即可知，不需要 Codex 式的发现延迟；`--session` 恢复会明确失败，避免 `--session-id` 在文件缺失时悄悄新建空会话。
- 没有锁/持有者信号时开放 Continue in TUI 会让两个进程同时写一个会话文件；因此只有在只读 `/proc` 探测可用且能证明会话空闲时才开放，无法证明时 fail closed 保持只读；没有 `/proc` 的平台保留 `continueInTui` gap。
- 原生没有审批弹窗，伪造 Permission Card 或注入会改变行为的审批扩展都不诚实；把 `permissionCard` 标为 gap、`Needs input` 走扩展 UI/信任提示是真实的 Pi 语义。
- 图片路径在 Pi 中只是文本，上游没有文件路径/粘贴桥（Pi 只从系统剪贴板读图）；全局改写用户输入或覆盖系统剪贴板都不可接受。因此只为本 Session 上传的图片启用受限的每会话扩展 `input` 转换（严守 uploadDir、类型/大小/magic 校验、普通路径和文本原样），daemon 先校验、失败不写终端，Pi 自己粘贴的图片仍只读回放。

## 后果

- 协议 `CLI_NAMES` 增加 `pi`；UI 的 CLI 选择、标识、默认 CLI、Project 覆盖与能力 gap 提示自动覆盖 Pi（i18n 增加 `tui.cli.pi` 与新增 gap 的文案）。
- daemon 新增 `pi-bin.ts`、`cli/pi.ts`、`cli/pi-hooks.ts`、`cli/pi-holders.ts`（GH-88 只读持有者探测）、`pi-transcript.ts`、`pi-config.ts`、`pi-login.ts`（GH-90 托管 PTY 登录）；`server.ts`、`area-config.ts`、`area-git.ts`、`commit-message.ts`、`tui-session/manager.ts`（continueInTui / mayHoldAny 门控）与新适配器接通；管理器与 UI 仍按 adapters/capabilities 分派，不按 CLI 名写分支。
- 能力表对 Pi 保留固定 gap（accountSwitch、permissionCard、subagents，见上表）；`imagePaste` 在 Pi >= 1.11.0 基线上 supported（`daemonImageAttach: true`）；`continueInTui` 由持有者探针可用性决定（Linux `/proc` supported，其他平台 gap 带原因）；`commitMessageModelAliases: false`、`contextMeterQuery: true`。
- 配置对话框对 Pi 支持 MCP（含 user/project scope、项目信任说明与托管 PTY OAuth 登录流）、Pi packages（隐藏 marketplace、显示 package 元数据）、只读 skills/prompts（含 npm/git/local package 资源）；marketplace 消息仍返回 `not_supported`。
- 已知限制记录在 spike 的「风险与未知」与 GH-95 验证结果：`/tree` leaf hint 只在进程内存、外部 Pi 会话无扩展回退文件末条；`session_shutdown` 的 POST 可能丢失；Pi 持有者探测只在 Linux `/proc` 可用，任何未标记的用户终端 `pi` 进程或不可读进程都会让外部 Pi 会话保持只读（fail closed）；context sidecar 是 daemon 自有状态，内置模型目录探测在一次性隔离 agentDir 中运行，无法解析窗口或第三方扩展自定义模型时隐藏 meter；MCP OAuth 在 daemon 主机上尝试打开浏览器（失败不影响流程），远程使用时可粘贴重定向 URL，当前没有单独的 Cancel 按钮（Back/关闭/移除/超时清理）。

## 备选

- **用 `pi --mode rpc`/`--mode json`/SDK 驱动**：非 TUI，违反 ADR-0011 与 C1/C13。
- **修改用户 `settings.json` 或装全局扩展做旁路**：影响用户自己终端的 Pi，无法按会话清理，且引入信任/污染问题。
- **用 `PI_CODING_AGENT_DIR` 隔离受管 home**：`-e` 已零侵入；隔离 home 会丢失用户 auth/models/extensions/skills，且 Pi 会重新下载辅助二进制。
- **用全局扩展或宽泛 `input` 规则把任意本地图片路径转成图片附件**：会改写用户普通输入、越出 Session 上传范围且容易误附件；GH-87 选择**只限于该 Session uploadDir 的每会话扩展转换**，daemon 先校验，其他路径保持文本，并且不碰系统剪贴板。
- **在没有持有者探测时开放 Pi 外部会话的 Continue in TUI**：会与用户终端的 Pi 并发写同一 JSONL，有数据损坏风险；GH-88 用只读 `/proc` 探测 + fail-closed 规则解决，无 `/proc` 平台仍保持 gap。
- **预置 `--approve` 或让扩展代答 `project_trust`**：越过项目信任决定，不可接受。

## 证据

- 2026-12-22 盘问多轮确认：形态/术语、首版全量能力（除不做账号）、先 spike、二进制与版本基线、`-e` 扩展注入、Permission Card gap + Needs input 来源、项目信任留给人、`--session-id`/`--session` 命令、会话内切换 adopt、fullscreen 模式、外部会话只读与 Continue gap、其余能力判定、配置对话框映射、C5 例外、Hook 事件映射、新能力标记、实施顺序与测试基线（首版 gap 已按 GH-87..95 与上表更新）。
- 本机探测（Pi 1.11.0，隔离 `PI_CODING_AGENT_DIR`/`PI_CODING_AGENT_SESSION_DIR` + tmux + 本地 mock OpenAI-completions）：详见 pi-cli-spike（历史记录，已从文档树删除）。
- 2026-12-22 后续验证（GH-95）：真实 `pi 1.11.0` 上验证 `/fork`、`/clone`、`/resume`、`/tree`（leaf hint、新 entry 失效、重启回退）、图片 input 转换、包资源扫描、MCP OAuth 登录/登出/取消/超时、Linux `/proc` 持有者探测与 Continue in TUI、context sidecar 重启与真实 `pi --offline --list-models` 内置模型目录；矩阵、方法与残余限制见 spike 的「GH-95 后续验证结果」。