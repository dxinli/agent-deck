# 会话

> 相关 ADR：[ADR-0050](../adr/0050-runtime-performance-budgets.md)（accepted，运行时性能优化）。

一个 **Session** 是一个 CLI 在一个工作目录里的一次对话。只有两种：
- **TUI Session**：由拥有它的 Daemon（**Hub** 或 **Side**）在 tmux 里运行、浏览器能驱动；有记录（`tui-sessions.json`）。
- **External terminal conversation**：没有 TUI 记录、只有 Transcript 的只读条目（用户自己在终端里跑的 CLI 也算）；Delete 隐藏会话直到 CLI 自己清理 transcript（ADR-0034）。

TUI Session 是唯一的会话形态（ADR-0011）；没有 Session kind、没有 SDK 会话、没有 handoff。

## 数据模型

会话记录（`packages/daemon/src/tui-session/registry.ts`，存 `tui-sessions.json`）大致有：

- `id`（Session ID）、`cli`（`claude` | `codex` | `pi`，创建时固定）、`cliSessionId`（CLI 自己的会话 id，`/clear`、`/new`、`/fork`、`/resume` 可能改变它）、`previousCliSessionIds`（同一 TUI Session 在进程内切换前用过的 CLI 会话 id，随记录持久化；旧 transcript 保留在磁盘，但不作为 External 行列出）、`cwd`
- `state`：`running` | `needs_input` | `idle` | `exited`；`attached` 是单独的徽标（有浏览器连着）
- `userTitle`（用户改的标题）、`hookToken`、`exit` 信息
- `workflow`（ADR-0046）：可选 **Workflow run** 元数据（动作与阶段、目标 Spec/Ticket 键、预期产物、启动基线、关联 Spec）；旧记录无此字段照常加载，版本仍为 1，Session 删除时一起消失，Daemon 重启据此重建监控（不新增持久化 store）

另有 Delete 的 dismissed conversation id 集合（`<stateDir>/dismissed-conversations.json`，ADR-0034）：它只记录被隐藏的 CLI conversation id 及对应 CLI/cwd，用于从 `session.list` 过滤并拒绝 Resume；不是 Session 状态字段。

**tmux 名是推导出来的**：`adeck_<sessionId>`，不在记录里存第二遍。terminal-id 的命名空间见 `packages/protocol/src/tui.ts`。会话的真实身份是 `(side, sessionId)`（Hub 本机为 `local`），用户可见的 Session ID 不变（ADR-0048）。

**按 Side 拉取（ADR-0048）**：`session.list { side? }` 是 `named` 路由——缺省或 `"local"` 只返回本机列表（结构、排序、version / delta 与原来一致）；`side: <id>` 经 Hub 路由转发给该 Side（`since` 一并转发），只返回该 Side 的会话、项目、worktree、recent、origins。不再 fanOut 合并所有 Side 列表，也不再使用 `side-lists.json` 缓存其他 Side 的会话；Side 离线时正常界面不展示缓存会话，已打开的 Session tab 在浏览器 `agent-deck.tab-meta` 保存 `side` 与标题快照并显示离线 / 重试遮罩（`agent-deck.tabs` 仍是 `string[]`）。Hub 收到某 Side 的列表回复后把其 Session ID 登记到 `sessionSide`（本地优先；多 Side 声称同一未认领 ID 记为 contested，过滤掉不属于该 Side 的行），并学习该 Side 的 cwd 供旧请求兜底。未知 side 返回 `unknown_side`，离线的 Configured Side 返回 `side_not_ready`。

## tmux 契约

- tmux server 的 socket 固定为 `<configDir>/tmux.sock`，配置 `<configDir>/tmux.conf`（`tmux -S <sock> -f <conf>`）。
- 一个 TUI Session = 一个 tmux 会话（一个窗口），里面是真实的 CLI 进程（`claude` / `codex` / `pi`）。tmux socket / 配置属于拥有该会话的 Daemon 的 config 目录；Side 上的 TUI Session 使用 Side 自己的 tmux 与 CLI，要求 Side 装有 tmux 与至少一个受支持的 CLI（`side.check` 检查 `facts.tmux` / `facts.clis`，缺 tmux 或没有受支持 CLI 时该机器 blocked；只缺某个 CLI 只影响该 CLI 的会话）。
- 输入/尺寸：Daemon 持有一个 **Attach PTY**（`tmux attach` 客户端）。键盘输入只经这个 PTY 写入；**只有 Attach PTY 的尺寸生效**，多客户端时以最新一次 Resize 为准；Daemon 不直接 `resize-window`。
- 输出：`pipe-pane` 把 pane 输出写进 `<configDir>/tui/<id>.fifo`；Daemon 读 FIFO，填有界 **RingBuffer**，推给浏览器（xterm.js）。
- 重连/回放：新浏览器连接时先发 `capture-pane` 快照（tmux 的 scrollback），再按 RingBuffer 补 Replay。回放是历史输出：xterm 不回应其中旧的终端查询、不应用旧的 OSC 52 剪贴板内容；TUI pane 的输出只是 tmux 的镜像，浏览器 xterm 的自动回复与焦点报告不写回 Attach PTY（tmux 已经回应 pane 的查询），否则会变成 pane 输入里的乱码。
- 有界：RingBuffer、输出帧、输入队列都有上限；慢客户端丢分块，靠 Replay 恢复；裁剪不切断转义序列/代理对。
- 退出：Daemon 退出时关闭自己的 Attach PTY，**tmux 会话全部保留**（C3）。tmux 惰性启动。
- 图片粘贴/拖放：浏览器上传到该 Session 自己的 `uploads/` 后走 `tui.imagePaste`，由 CLI 适配器校验并写入 Attach PTY：Claude 以 bracketed paste（`CSI 200~`…`CSI 201~`）发送路径，Claude Code 的粘贴处理读入图片并替换为 `[Image #N]`、复制到自己的 `images/`（`tui.image` 从那里取预览）；Codex 发送 shell-quoted 路径，由 Codex 替换为 `[Image #N]`；Pi 直接写入由 `.pi-images.json` 映射的 `[Image #N]`。终端对 `[Image #N]` 提供悬停缩略图与点击灯箱。

## 状态与对账（reconcile）

- Daemon 启动时做一轮对账：读 `tui-sessions.json`，列 tmux 里所有 `adeck_*` 会话，按 Session ID 对上；记录丢了但 tmux 还在的会话（名是 `adeck_<uuid>`）可以认回来；tmux 里没有了的记录标为 exited（transcript 还在，可以 Resume）。
- reconcile 只认 `adeck_*` 前缀；别的 tmux 会话不碰。
- 状态来源：hook 事件 + transcript 读取 + tmux pane 是否活着；外部 CLI 做的回合靠 transcript 同步。

## Side 会话（ADR-0048）

- **能力对等**：Side daemon 上同样有完整的 TUI Session（创建、attach、restart、close、rename、delete、Transcript / TranscriptPrompts / Context、图片粘贴 / 预览、transcript 媒体、外部会话 Resume / Continue、Missing-cwd 换目录 Resume、worktree、hooks / push / 状态、Shell Terminal 与各工作台 pane）。Hub 按路由把 `tui.*` 转发给拥有它的 Side：`tui.create` 走 `path`，按 sessionId 的操作（`attach` / `detach` / `restart` / `close` / `rename` / `delete` / `imagePaste`）走 `session`，可按 cwd 寻址的 `transcript` / `transcriptPrompts` / `context` 走 `sessionOrPath`；归属真实身份是 `(side, sessionId)`。浏览器新建 Side 会话时 `tui.create` 带显式 `side`，Hub 本机请求不带。
- **TUI 终端路由**：浏览器仍用 `tui:<sessionId>` 作为 terminal id；Hub 按会话归属解析 `terminal.input` / `terminal.resize` 并转发给 Side，不依赖全局 `terminalSide` 预先登记。`tui.attach.result` 视为已转发 `tui.attach` 的特殊回复：校验 reqId / type / sessionId / `terminalId === tui:<sessionId>` / scrollback / cols / rows，清理 pending 并 claim 归属，再带来源 Side 发给浏览器。`terminal.output` / `terminal.geometry` / `terminal.exit`、`tui.state`、`permission`、`transcript.changed` 等流式事件带来源 Side 透传；属于其他 Side 或 contested 的会话事件被丢弃。`TerminalInfo.side` 标识 Side 上的 Shell Terminal。
- **媒体代理**：`tui.image` / `tui.transcriptMedia` 在 Side 上生成的媒体 URL 由 Hub 重新签发为 Hub 的 `/media/<nonce>/...`，每个 GET 通过 Side `media.read { nonce }` 代理字节（`media.read` 的 `nonce` 变体是 Hub 转发专用，浏览器直读被拒绝）；浏览器只访问 Hub 地址。`fs.upload` 走 `sessionOrPath`，Side 会话的图片上传存到该 Side 的 `uploads/`。
- **Side 依赖**：Side 必须安装 tmux 与至少一个受支持的 CLI（`claude` / `codex` / `pi`）才能被添加为 Configured Side；`side.check` 报告 tmux 与各 CLI 的存在 / 版本（`facts.tmux` / `facts.clis`），缺 tmux（`tmux_missing`）或没有受支持 CLI（`cli_missing`）时 blocked，不自动安装系统包；只缺某个 CLI 不阻止添加，该 CLI 的创建 / 恢复返回缺失错误，其它 CLI 可用。
- **凭据与设置**：Side 会话使用 Side 自己的 CLI 登录 / 环境和 Side daemon 的 settings；Hub 的 Claude / Codex 账号不复制到 Side。非秘密段按现有 `SETTINGS_SCOPE` / `sideSettings` 同步（只对被附着启动的 Side）：`notifications`、`power`、`performance`、`history`、`sessions`（含 `defaultCli`）、`jira`、`git`、`projects`、`labels`、`app` 同步，`claude` / `codex` / `launcher` / `editor` 留在 Hub；`projects.overrides` 只发该 Side 自己的条目，作为 `local` 并去掉 `account`。Project 覆盖与默认 CLI 在 Side 项目上按 覆盖 → 默认 → `claude` 解析。
- **Hooks 与推送**：Hook 回调到拥有该会话的 Daemon（Hub 或 Side）的 loopback 端点；Side 会话的 hook 状态、权限请求事件与推送经 Side 管道转发给 Hub 并带来源 Side（跨 Side / contested 过滤）。Side push 的 `PushPayload.side` 随通知传递；Service Worker 点击通知向已打开标签页发 `{ type: "open", sessionId, side }` 或打开 `/?side=<side>#<sessionId>`，应用切到对应 Side 并把 Side selector 切到该 Side。
- **隔离**：侧栏按 Side selector（独立键 `agent-deck.sidebarSide`）只显示所选本机（Hub）或 Side 的会话与项目；Hub 本机会话只在“本机（Hub）”视图出现；本机与多个 Side 的 tab 可共存（`agent-deck.tab-meta` 快照），Side panel / Bottom panel / Pane sheet / Tool view 跟随 active tab 的所属侧；离线 / blocked / removed Side 的 tab 保留离线遮罩与标题快照，恢复后重新拉取并重连；Remove Side 不删该 Side 上的会话数据并清掉该 Side 的 Hub Data endpoint 映射 / relay。

## 两种视图模式（TUI / Transcript，ADR-0033）

一个 **TUI Session** 的 **Main area** 有两种互斥视图模式：

- **TUI mode**：真实 CLI 终端占满 Main area，只做交互；不显示 Turn navigator。
- **Transcript mode**：只读 Transcript 占满 Main area；终端组件卸载并 detach，CLI 在 tmux 中继续运行（不发送输入和尺寸）；切回 TUI mode 时重新 attach 并回放当前屏幕快照。External terminal conversation 只有 Transcript mode。

Session header 的 `终端 | Transcript` 分段切换是唯一的模式入口（不写入 workspace layout，重新打开默认 TUI mode）。

## Transcript（只读）

CLI 自己写的 JSONL，agent-deck **只读**：

| CLI | 位置 |
|---|---|
| Claude Code | `~/.claude/projects/<encoded-cwd>/<cliSessionId>.jsonl`（尊重 `CLAUDE_CONFIG_DIR`） |
| Codex | `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`（或 `.jsonl.zst`，有界解压后读） |
| Pi | `<agent-dir>/sessions/--<encoded-cwd>--/<ts>_<id>.jsonl`（或配置的 `sessionDir`），v3 的 `id`/`parentId` 树 |

- **标题**：Claude 用 `custom-title` > `ai-title` > 旧 `summary` > 第一句用户 prompt > 文件夹名；Codex 用 `$CODEX_HOME/session_index.jsonl` 的 `thread_name`，退回第一句 prompt / 文件夹名；Pi 类似（第一条用户消息）。`last-prompt` 从不作标题。Codex 的索引标题按 `session_index.jsonl` 的 `mtimeMs + size` 指纹缓存（未变不重读全文），管理器标题轮询按 `(transcript stamp, index mtimeMs/size)` 联合指纹变化才重读标题；rollout 位置按 `cliSessionId` 缓存且未命中时最多 5s 负缓存退避（见失败模式与恢复）。
- **规范化为 Part**：`assistant_text`、`tool_call`、`permission_request` 等；`tool_call` 与 `tool_result` 按 `toolUseId` 合成 Tool card；subagent 在同一条 transcript 里渲染成 Subagent run 卡。
- **External terminal conversation**：没有 TUI 记录但有 transcript 的会话，只读列出；已被某个 TUI Session 记录为当前或 `previousCliSessionIds` 的 CLI 会话不算 External（同一对话只出现在所属 TUI Session 行）。被外部 CLI 持有时只读；没有 CLI 占着它时用 **Resume** 收编成 TUI Session（Claude 看 holders 文件；Codex 看 writer lock；Pi 在 Linux 上用 `/proc` 探测，不确定时 fail closed）。Delete 对 TUI 与 exited 外部会话都生效：TUI 先关闭/移除记录，再把 CLI conversation id 写入 dismissed 集合；列表隐藏且 `resumeSessionId` 被拒（`session_deleted`），transcript 保持只读。被外部终端持有期间仍只读（不提供 Resume/Delete）；外部 CLI 自身清理 transcript 后，后台 housekeeping（默认 5 分钟）移除对应 dismissed 记录，exited TUI 记录 transcript 已不存在时也按空行规则移除。已退出 TUI 记录的 claim 释放只在**另一个**存活 CLI 持有其对话时发生：检查 `heldByAny` 时排除该记录自己的 pane pid 与受管 Pi 进程（`PI_UI_TUI_SESSION_ID`），刚 Close 的会话不会因自身进程短暂残留而被删记录、把对话变成 External 行。
- **进程内会话切换**：`/clear`（Claude Code / Codex）、`/new`（Codex / Pi）、`/fork`、`/clone`、`/resume` 改变 `cliSessionId` 时（Pi 没有 `/clear`），旧 id 记入 `previousCliSessionIds`；旧 transcript 仍在磁盘（可在 CLI 内 `/resume`），但不会生成第二个 External 行，`otherOwner` / Resume 与 drift 都把它当作当前 TUI Session 的历史。Pi launch 命令同时导出 `PI_UI_CLI_SESSION_ID`（启动会话）与稳定的 `PI_UI_TUI_SESSION_ID`（TUI Session id）；holder 探测按记录当前的 `cliSessionId` 解析，旧进程没有稳定标记时按 pane pid 关联，reconcile 把启动会话标记归入 `previousCliSessionIds`。reconcile 还会按 transcript 的创建时间（初次对话）与切换边界（旧 transcript 最后写入 ≈ 新对话开始）回填旧记录缺失的 `previousCliSessionIds`，避免历史会话以只读 External 行的形式残留在列表里。
- **Turn navigator**：Transcript mode 右侧的纵向导航条；每个顶层人类 `user_text`（Turn 起点）一个刻度，排除 `parentId` 的 subagent、系统/harness 注入和 slash command（`user_text.command: true`），纯图片提问保留。悬停/聚焦显示提问摘要 + 该 Turn 第一条顶层 `assistant_text` 摘要（≤160/≤240 字符预览）；点击在 Transcript 时间线定位（已加载用 `VirtualTimeline` reveal + 短暂高亮；未加载先加载锚点页）。键盘用 roving tabindex、方向键/Home/End、Enter/Space、Esc。刻度少时在右侧轨道垂直居中，内容超出时仍可滚动；导航条与 Transcript 滚动区都隐藏滚动条（保留滚动）。`md` 以下（手机）不显示右侧刻度条：右下角带数量的浮动按钮打开底部抽屉列表（提问 + 回答摘要，打开时定位到当前 Turn），点按一行跳转并关闭。
- **全量提问索引**：reader 的 `PromptIndex` 与 `PartWindow` 吃同一串 `Part`，在现有扫描/append 中同步构建并随 reader Entry 共用 16 项 LRU；`tui.transcriptPrompts` 用前缀游标返回 `reset` 全量或 `updated`（末条可能变化的回答摘要）+ `added` 增量，`transcriptId`/`branchKey`/`epoch` 变化时重置。
- **锚点分页**：`tui.transcript` 支持 `anchor`（从锚点所在页开始）与 `after`（不透明 `newer` 游标向前翻页），回复带 `newer`；reader 优先用锚点记录的文件字节偏移做范围转换（O(page)），Claude 分支、Pi 非当前分支、Codex 压缩 rollout 等非常规形态回退一次全量扫描。detached 窗口期间 `transcript.changed` 只刷新导航条索引，`Jump to latest` 回到最新页并恢复实时跟随。
- **用户提示词清理**：在 CLI 归一化层剥离系统注入块（Pi 的 `<skill>`，Claude 的 `<system-reminder>`/`<skill>`，Codex 的 harness 消息等）；Transcript 气泡与 Turn navigator 只显示用户正文，无正文且无图片的纯注入消息不产生 `user_text`。Transcript 顶部不再显示聚合图片预览条，图片只在各自消息气泡中显示。
- 外部会话的 transcript 永不写入；Delete（TUI 或外部）只隐藏列表/移除 daemon 记录与 tmux，不动 transcript；Daemon housekeeping 定时检查各 CLI transcript 是否已被 CLI 自己清理，清理 dismissed 条目与空 exited 记录。

## Hooks（尽力而为的旁路）

- Claude：每个会话一份 `--settings <configDir>/settings/<id>.json`，里面是 hook 命令与 token。
- Codex：在 `$CODEX_HOME/hooks.json` 里加带环境变量守卫的条目（只在 agent-deck 启动的进程里生效）。
- Pi：每个会话一个 `--extension <hooksDir>/pi-<id>.ts`。
- Hook 回调到拥有该会话的 Daemon（Hub 或 Side）的 loopback 端点，带 per-session token（0600）；有超时，**永不阻塞 TUI**；失败/超时/未授权只降级侧栏状态（比如 "degraded"）。Side 会话的 hook 状态、权限请求事件与推送经 Side 管道转发给 Hub 并带来源 Side（ADR-0048）。
- 事件映射成 Part/Activity/Permission request：权限请求卡片是只读展示，真正的答案是用户在 TUI 里点。

## CLI adapter 与能力表

- 每个 CLI 一个 `CliAdapter`（`packages/daemon/src/cli/{claude,codex,pi}.ts`）：找二进制、版本预检、启动/恢复命令（只跑交互式 TUI，不用非交互模式）、hooks、transcript 读取、占用检测、图片附件、能力表（`CliCapabilities`，`packages/protocol/src/cli.ts`）。
- 缺某 CLI 的二进制或版本不支持，只影响该 CLI 的会话创建（`claude_missing`、`codex_missing`、`pi_version_unsupported` 等错误码），不影响别的 CLI。Side 上同理：`side.check` 报告 tmux 与各 CLI 的存在 / 版本，缺单个 CLI 不阻止 Side 添加，只让该 CLI 的 Side 会话创建 / 恢复返回对应错误（ADR-0048）。
- **Default CLI**：由拥有该 Session 的 Daemon 解析：`tui.create` 没给 CLI 时 → Project 的 `cli` 覆盖 → 全局 `sessions.defaultCli` → `claude`（Side 项目使用 Hub 同步过去的 `sessions.defaultCli` 与该项目在 Side 上的 `local` 覆盖）。旧记录默认 `claude`。
- **Skill invocation（ADR-0046）**：能力表 `skillInvocation.skillInvocationPrefix` 声明各 CLI 调用 skill 的前缀（Claude `/`、Pi `/skill:`、Codex `$`）；Workflow 提示词由动作目录的提示词模板与该前缀、目标引用拼出，Daemon 与 UI 不按 CLI 名分支。
- **Prompt delivery（`tui.create { prompt }`，ADR-0046）**：Daemon 先创建 Session，等 CLI 适配器判定启动就绪（`SessionStart`，即 Claude/Pi 的启动信号）且 Session 处于 idle 提示符（无权限卡、`needs_input` 等待）后，才把提示词写入 Attach PTY 并回车；启动被信任/登录对话框挡住时提示词暂存、不写入，用户处理后再投递；`input_backlog` 时定时重试。能力表用 `promptDelivery` 标出缺口（Codex 的 `SessionStart` 在首个提示词才触发，因此配置为 Codex 的动作返回 `prompt_delivery_unsupported`）。提示词不作 CLI 启动参数，也不经前端 `terminal.input`。
- **Claude account**：Default / CLI 登录 / `claude setup-token` 的有名 token，在 Settings 或 Project settings 选；Hub 本地存储；启动 Hub 本机的 tmux 会话时注入 CLI 环境。不复制到 Side；Side 会话使用 Side 自己的 CLI 登录 / 环境（ADR-0048），`sideSettings` 同步时会去掉 project overrides 里的 `account`。
- **External provider**（ADR-0043）：Claude 的 `<claudeDir>/settings.json` 有 `env.ANTHROPIC_BASE_URL`、或 Codex 的 `<codexHome>/config.toml` 的 `model_provider` 指向带 `base_url` 的 `[model_providers.<id>]` 时，该 CLI 的账号设置让位：不注入账号 token（Claude 按 Default、Codex 不导出 `CODEX_API_KEY`），Settings / Project settings 的账号选择器禁用并显示原因。只看 user 级文件，每次现读磁盘；Pi 不判定。
- **Provider apply**（ADR-0049）：用户显式触发的窄写入层（Settings › Provider），与上面 External provider 的检测/让位是两件事。Claude 整块替换 Hub `<claudeDir>/settings.json` 的 `env` 并保留其它顶层字段（空 `env` 可清空）；Codex 上传的 `config.toml` 必须可 TOML 解析，只文本级合并 provider 相关顶层键、`model_provider` 指向的 `[model_providers.<id>]` 与 `[agents]`（只改确实变化的键/子表，保留段内注释行与行尾注释），保留其它表与注释；若上传可选 model catalog，则以 `model_catalog_json` 的安全 basename 写到 `<codexHome>/<basename>`（拒绝路径分隔符/绝对路径/`..` 等，且与 config 一同备份、原子写、幂等）。Pi 上传的 `models.json` 必须含 `providers` 对象且 provider/模型条目形状正确，Apply 合并 Hub `<piAgentDir>/models.json` 的 `providers`（同名 key 用上传值覆盖、Hub 独有的 provider 保留）并保留其它顶层字段；可选 `settings.json` 只合并存在的 `defaultProvider`（string）、`defaultModel`（string）、`enabledModels`（string[]）并保留 Hub 的 `packages`、`sessionDir` 等其它字段；未上传 settings 时目标 `settings.json` 不变，类型不符或结构错误拒绝且目标不变。写入前在目标同目录生成时间戳备份（`0600`），用同目录临时文件 + 原子替换写入（目标 `0600`、幂等不写盘不备份）；只写 Hub 主机、不写 Side，不接受客户端路径。凭据不进入 agent-deck settings / DB / 日志或命令行，预览/错误不回显凭据。**不自动重启运行中的 Session**：新开或 Restart 的 Session 才读取新配置；External provider 检测与账号让位行为不变，Pi 仍不参与 External provider 判定。只在 Provider apply 下允许写 Pi 的 `models.json` `providers` 与 `settings.json` 的三字段（ADR-0014 C5 例外）；其它 Pi 文件（`auth.json`、`trust.json`、`mcp-auth.json` 等）仍严格只读。详见 `docs/reference/settings.md`。
- 配置对话框（MCP、skills、plugins）调用 CLI 自己的配置命令或写 CLI 自己的配置文件；作用域是 CLI 的 config scope（local/user/project）。

## 失败模式与恢复

- Daemon 挂/重启：tmux 会话活着；重启后对账认领；浏览器重连后先看快照再补 Replay。Side daemon 同理，Side 重启后其 tmux 会话照常存活，Hub 重新附着并恢复。
- 浏览器断线：会话照跑；重连时重新 attach。
- Side 离线 / blocked / 不可达：Configured Side 从正常 Side 选择器移除，只在 Settings 显示状态、原因与 Retry / Update；已打开的 Side 会话 tab 保留并显示离线 / 重连遮罩（`tab-offline`，含状态与可用 Retry / Update），Side 回来后自动重连并重新拉取 / attach；不显示缓存列表（ADR-0048）。
- 移除 Side：只清除 Hub 的 saved / attached / 配置 / 连接与缓存，并清除该 Side 在 Hub 上的 Data endpoint 映射 / relay（端口退休），不停止、不删除该 Side 上的 daemon、会话或项目；Hub 标签与项目 overrides 保留，重新添加后可恢复看到该 Side 上的数据（ADR-0048）。
- Side 协议不匹配：帧 schema 不重叠（要求 `[2,2]`）时提示更新（`side.updateRemote`），不做旧 Side 兼容降级。
- FIFO 丢失 / Attach PTY 死亡：重建 Attach PTY 或 FIFO，会话不丢。
- transcript 文件读不了/被移走：该会话显示为 gone / 不列出，但不删任何东西。
- Session 的 `cwd` 被删除（比如清理 worktree）：TUI Session 记录与 External transcript 都不删，列表照常返回。路径在已打开 Project 的 `.claude/worktrees/<name>` 下时，挂为该 Project 的 Missing worktree 行（`missing: true`、`main: false`、无 branch），认不出原 Project 的保持独立兜底分组；侧栏默认隐藏；侧栏选项 `Show` → `Show missing sessions` 勾选后与正常会话一起显示，`@status=missing` 过滤器只显示缺失项。Remove 原 Project 时其下 Missing worktree 行一并消失；Daemon 重启对账时按 gone 标为 exited，归属与可见性不变，7 天 prune 规则不变。
- Missing-cwd Session 的 Resume：先弹目录选择器选目标目录 D（候选是已打开的 Project 及其 worktree，默认预填原 Project 根目录；对 `<project>/.claude/worktrees/<name>` 取 `<project>`）。TUI Session 走 `tui.restart { sessionId, cwd: D }`：D 必须存在且在允许的 roots 内，启动时以 D 为工作目录（Codex 用 `resume -C D <cliSessionId>`；Claude Code 在 D 启动 `claude … --resume <cliSessionId>`，由 CLI 自己的提示处理目录变化；Pi 用 `pi … --session <原 transcript 的 jsonl 绝对路径>` 触发 Pi 原生 Continue in D / Fork into D / Cancel 三选一）。Codex 与 Claude Code 启动成功后记录的 `cwd` 改成 D；Pi 等原生选择的结果：Continue 保留同一 `cliSessionId`，记录 `cwd` 改成 D（原 transcript header 保持旧 cwd，仍按 `cliSessionId` 跨目录读取）；Fork 把新 `cliSessionId` 设为当前对话、旧 id 按既有 `/new`、`/fork` 规则进入 `previousCliSessionIds`，记录 `cwd` 改成 D（新 transcript header cwd = D），不新增第二条 TUI Session 行；Cancel/退出则保持 exited，不改 `cliSessionId` 与 `cwd`。搬到 D 后会话归到 D 的分组，之后的重启不再询问目录。目标目录无效返回 `cwd_not_allowed`；对话正被外部 CLI 持有时返回 `session_running`；cwd 正常时 restart 行为不变（Pi 仍只传 `--session <cliSessionId>`）。External terminal conversation 走同一目录选择器（`tui.create { cwd: D, resumeSessionId, cli }`）。
- Codex 的 late discovery 只采纳 cwd 与 Session 一致、且晚于快照出现的新 rollout；writer lock 对应已有 rollout 时也要 cwd 一致（尚无 rollout 的启动期 lock 仍是提示）；`cwd` 不可用时不运行 discovery 和 `/clear` drift，避免把其他目录的会话错配进来。Daemon 重启重连的 live Session 在重连时重新取快照，避免同目录的旧对话被当成新 rollout 采纳。rollout 路径按 `cliSessionId` 缓存（已定位路径只做轻量存在性校验，失效就重扫）；尚未定位到的会话负缓存最多 5s，窗口内不重复扫描 `$CODEX_HOME/sessions` 目录树，因此磁盘新出现的 rollout 最晚 ≤5s 被发现（已定位路径的会话不受影响）。
- hook 不可用：侧栏状态降级，会话照常。
- CLI 进程退出：tmux 会话进入 exited，界面显示 "会话已结束" 并可 Resume。

## 性能与测试

- 性能预算与回归门禁见 ADR-0009；`packages/e2e/perf/` 有测量脚本。
- 测试不启动真实 CLI（C11）：用 fake PTY/tmux 与录制的 transcript fixture。
