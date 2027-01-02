# 协议、存储与设置

> 相关 ADR：[ADR-0050](../adr/0050-runtime-performance-budgets.md)（accepted，运行时性能优化）。

## WebSocket

- 浏览器连 Hub 的 `/`，带 token；子协议 `agent-deck`（`packages/protocol/src/wire.ts`）；token 也可以在 `#token=` 配对链接里带过来（第一次 `GET /auth` 换成会话）。
- 校验：token、Origin、Host（loopback + 配置的 hostname 白名单）。
- 消息是两个判别联合：`ClientMessage`（浏览器 → Daemon）与 `ServerMessage`（Daemon → 浏览器）；类型在 `packages/protocol/src/wire.ts`。
- 多浏览器：多个浏览器可连同一个 Hub；一个 TUI Session 可以有多个 attach；每次 attach 替换该连接自己的 listener。
### Workflow 消息（ADR-0046）

- `tui.handoff` / `tui.handoffs` / `tui.handoffDeliver` / `tui.handoffDismiss`（会话级 **Handoff**，ADR-0055）：按 `session` 路由到源会话所属的那台 Daemon（Hub 或 Side），全程在源会话所在机器本地执行（`.scratch/handoff/` 本地路径与 `*` `.gitignore`）。`tui.handoff` 校验源会话 `idle` 后投递 `handoff` skill 提示词（附钉死的绝对落盘路径与可选用途），跟踪状态只放内存、不做幂等锁；Handoff 文档落盘稳定后，新建接收会话通过 `tui.create` 投递读取提示词（不支持启动投递的 CLI 返回 `manualPrompt`），已有接收会话先 `/compact` 再投递，超时转 `needs_manual` 由用户手动触发 `tui.handoffDeliver`。
- `workflow.action`：`hub` 路由；`{ cwd, action, target?, topic? }`，由 Daemon 校验目标与动作（closed/不适用/不存在等返回明确错误码）、按目标锁（Spec 或 Ticket 键，跨动作互斥）复用活跃 run 或按设置解析动作 CLI（全局 `workflow` 默认 + Project `workflow` 覆盖）创建 TUI Session、按动作目录数据模板与各 CLI 能力表 `skillInvocation` 前缀生成 skill 提示词（`/name args`、`/skill:name args`、`$name args`；引用按 tracker 为 `#<issue>` 或 `.scratch` 相对路径）、更新该 Session 记录的 `workflow` 元数据；回复 `WorkflowActionResult { session, run, reused }`。`target` 是唯一的目标字段；同 Session 后续动作（`publish-notes`、`to-spec`、同链 `to-tickets`）使用 `target: { kind: "grilling", sessionId }`，没有顶层 `sessionId`；`to-tickets` 以 Spec 为目标时，若该 Spec 关联着活跃 Grilling 链且会话 `idle` 尚未发起，则复用链 Session 发送 `/to-tickets <ref>` 并记录 Ticket 基线，忙碌或已发起时只复用/打开不重复发送，否则新起 Session。可用性由 `packages/protocol` 的共享纯函数计算，Daemon 再校验一次；`publish-notes` 只在链开始前提供与接受。`implement-spec` / `implement` 目标分别为 Spec 与 Ticket，`expected: "none"`，只跟随 Session 状态；目标已有 run Session（含已退出）时始终复用并返回该 Session（`reused: true`），不新建也不发提示词。`work.list` 的 `runs` 返回该 Project 的 run 摘要（动作、目标、状态、Session 状态/标题），run 状态变化另广播 `workflow.runs { cwd, runs }`。
- `tui.create` 新增可选 `prompt`（至多 `MAX_TUI_PROMPT_CHARS` 字符），CLI 就绪后投递（Claude `SessionStart`、Pi `session_start`）；不支持启动就绪信号的 CLI（Codex）在创建前返回 `prompt_delivery_unsupported`。

### TUI Transcript 与 Turn navigator 消息

- `tui.transcript`：`before`（向旧翻页）、`anchor`（从锚点 part 所在页开始）、`after`（不透明 `newer` 游标向前翻页）与 `limit`（三者互斥，`limit` 1–300）；回复带 `older` 和 `newer` 游标。路由类 `sessionOrPath`：Hub 本机在 Hub 处理，Side 会话转发给拥有会话的 Side；external 行同样可用 `cwd` 解析（ADR-0048）。
- `tui.transcriptPrompts`：全量提问锚点的前缀增量；`known` 游标匹配时返回 `updated`（末条可能变化的回答摘要）+ `added`，`transcriptId` / `branchKey` / `epoch` 变化或前缀不匹配时返回 `reset: true` 与全量 `prompts`。路由类 `sessionOrPath`；external 行同样用 `cwd` 解析（ADR-0048）。

- Daemon 的 stdout 不是 TTY 时（`agent-deck start` 的 `daemon.log`、systemd journal），不打印带 token 的配对 URL/QR，只打印摘要和 `agent-deck open --print` 提示；交互式 `agent-deck start` / `restart`（TTY 且非 `--json`）在就绪/完成重启后用 `daemon.json` 的 `origins` 加 token，把配对 URL/QR 打印到命令自己的 stdout。token 仍只在 `token` 文件、TTY 配对输出与 `open --print` 里。

## 路由（Routing class）

每种客户端消息恰好属于一类，声明在 `packages/daemon/src/side-routes.ts`：

| class | 去向 |
|---|---|
| `hub` | 只在 Hub 自己处理 |
| `session` | 拥有该 Session 的 daemon |
| `sessionOrPath` | 先按 session 找，否则按 path |
| `path` | 按路径归属的 Side |
| `terminal` | 拥有该 terminal 的 daemon |
| `named` | 按消息的 `side` 字段（可推断） |
| `explicit` | 必须显式给 `side`（Filesystem / HOME Terminal 区域） |
| `request` | 发起请求的那个 Side |
| `fanOut` | 所有 ready 的 Side（`push.focus`、`fs.watch` 分发；`fs.watch` 带显式 `side` 时只发该 Side） |

- **按 Side 拉取（ADR-0048）**：`session.list` 是 `named` 路由——`side` 缺省或 `"local"` 只返回 Hub 本机列表（结构、排序、version / delta 与本机原有行为一致），`side: <id>` 转发给该 Side（`since` 一并转发）并只返回该 Side 的列表；不再通过 `fanOut` 合并所有 Side，也不再在回复里携带全量 `sides` / `docker` / `ssh` 字段。Hub 收到 Side 的列表回复后把其中 Session ID 登记到 `sessionSide`（本地优先、contested 冲突过滤），并学习该 Side 的 cwd 供旧请求兜底。未知 `side` 返回 `unknown_side`，离线的 Configured Side 返回 `side_not_ready`。daemon 不使用 `side-lists.json` 缓存。
- **Provider apply（`hub` 路由）**：`provider.preview` / `provider.apply` 只在 Hub 自己处理，不转发到 Side；已认证 Remote browser 可发送窄动作，但只能提交受支持文件内容，目标路径由 Hub Daemon 解析。详见下方“Provider apply 消息”。
- **Side 管理消息（全部 `hub` 路由）**：
  - `side.list`：回复 `SideListResult { sides: SideInfo[] }`，本机 `local` 行在首并带 `hostname`；`SideInfo` 有 `id`、`label`、`state: off|starting|ready|reconnecting|error`、`machine?`、`hostname?`、`blocked? { reason: SideCheckReason, message }`、`mismatch? { local, remote, localSchema, remoteSchema?, remoteOlder }`、`update?`、`updatePending?`、`autoStart?`、`autoUpdate?: false`、`missing?` 等。只有 Configured Side（加 local）出现在这里。
  - `side.discover`：仅 Settings 触发的只读发现 + 握手；回复 `SideDiscoveryResult { candidates: SideCandidate[] }`，含 `id`、`kind`、`name`、`label`、`aliases[]`、`fingerprint`（不可逆摘要）、`platform`、`hostname`、可选 `agentDeck { version, schema?, compatible }`；失败与 Self 已过滤、同指纹别名已合并。
  - `side.check`：只读检查，回复 `SideCheck { verdict, reason?, message?, key, facts }`；`SideCheckFacts` 含 `tmux?`（版本行）与 `clis?`（各受支持 CLI 的版本行，缺失的 CLI 不出现），另有 Node.js / 构建工具 / installed / target / tools / hub 等事实；`SideCheckReason` 包含 `tmux_missing`、`cli_missing` 等。
  - `side.start { side, setup?: "never"|"needed"|"force" }`：先 `side.check`，`tmux_missing` / `cli_missing` 以 `side_failed` 拒绝；成功回复 `{}`。`side.prefs { side, start?, update? }` 保存 Start with Agent Deck / 自动更新；`side.updateRemote { side }` 让旧 build 的 Side 更新后重附着；`side.remove { side }` 移除 Configured Side 并清 Hub 记录、runtime 与该 Side 的 Data endpoint 映射 / relay（端口退休），回复 `{}` / `unknown_side`；`ssh.add { command, alias? }` 写 ssh config 并回复 `{ side: "ssh:<alias>" }`。
- **TUI 路由（ADR-0048）**：`tui.create` → `path`；按 `sessionId` 的 `tui.attach` / `tui.detach` / `tui.restart` / `tui.close` / `tui.rename` / `tui.delete` / `tui.imagePaste` 等 → `session`；`tui.transcript` / `tui.transcriptPrompts` / `tui.context` → `sessionOrPath`；`tui.image` / `tui.transcriptMedia` → `sessionOrPath` + Hub 媒体代理 hook（Side URL 重新签发为 Hub `/media/<nonce>/...`，每个 GET 经 Side `media.read { nonce }` 读分片；`media.read` 的 `nonce` 变体是 Hub 专用）。`tui.attach.result` 作为已转发请求的特殊回复校验（请求类型 / reqId / sessionId / 形状）、清理 pending 并 claim 归属；`tui:<sessionId>` 的 `terminal.input` / `terminal.resize` 按 `(side, sessionId)` 归属解析。会话 / 工作台请求显式携带 `side`；可转发类优先认显式 `side`，未知显式 `side` 返回 `unknown_side`、已知但离线返回 `side_not_ready`（不回退路径 / Hub），同路径多 Side 且未显式指定返回 `side_conflict`。`terminal.*` 接受显式 `side`，转发的 `terminal.create` / `terminal.list` 回复中每个 `TerminalInfo` 带 `side`（Hub 本机不带）；`fs.upload` 走 `sessionOrPath`（Side 会话上传落到该 Side）；`settings.get` / `fs.copy` 为 `named`；`settings.project { side, cwd, overrides }` 是 Hub 路由并在保存后同步给已附着启动的 Side；`fs.watch` / `push.focus` 为 `fanOut`（`fs.watch` 显式 `side` 只发该 Side，`push.focus` 按 session 归属过滤）。Side 转发的 `reply` / `error` / 流式事件（`fs.changed`、`sessions.changed`、`sessions.search.result`、`project.clone.progress`、`terminal.output/exit/geometry`、`tui.attach.result`、`tui.state`、`permission` / `permission.resolved`、`transcript.changed`、`settings_changed`）带来源 `side`；跨 Side / contested 的会话事件被丢弃，`sessions.changed { deleted }` 只在删除属于该 Side 时保留。`PushPayload.side` 随 Side push 与通知点击传递；Service Worker 点击通知时向打开的标签页发 `{ type: "open", sessionId, side }` 或打开 `/?side=<side>#<sessionId>`。

### Provider apply 消息（ADR-0049）

- 窄消息族：`provider.preview` 与 `provider.apply`，均为 `hub` 路由（不转发到任何 Side，忽略消息里的 `side`）。已认证的 Remote browser 可以发送（与 `settings.set` 同一认证边界），但只能提交受支持文件的内容；不接受客户端目标路径，也不开放通用 home 文件读写。
- 请求体：`{ input }`，按 CLI 判别：Claude `{ cli: "claude", settings: string }`（浏览器选的 `settings.json` 全文）；Codex `{ cli: "codex", config, catalog? }`（`config.toml` 全文与可选 model catalog 内容）；Pi `{ cli: "pi", models, settings? }`（`models.json` 全文与可选 `settings.json` 内容）。上传内容上限：单文件 `MAX_PROVIDER_APPLY_BYTES`（2 MiB，UTF-8 字节）、一次请求总计 `MAX_PROVIDER_APPLY_TOTAL_BYTES`（3 MiB），在解析前按字节检查（含整个消息/`input` 序列化字节与所有字段）并回 `too_large`；客户端附带的额外字段（如 `path` / `target`）被忽略，目标路径只由 Hub 解析。
- Claude 上传必须是 JSON 对象且 `env` 是对象（允许空对象）。Codex 上传的 `config.toml` 必须能被完整 TOML 解析（`smol-toml`）；只提取 provider 相关顶层键（`model_provider`、`model`、`model_reasoning_effort`、`model_context_window`、`model_auto_compact_token_limit`、`default_subagent_model`、`model_catalog_json`）、`model_provider` 指向的 `[model_providers.<id>]` 与 `[agents]`，没有任何可识别 provider 字段或结构错误（字段类型不符、provider 表缺失/不是表、`agents` 不是表）时返回 `bad_provider`。可选 `catalog` 必须对应 `model_catalog_json` 的安全 basename（拒绝路径分隔符、绝对路径/盘符、`..`、空/控制字符，且不得覆盖 `config.toml`），写到 `<codexHome>/<basename>`。
- Pi 上传的 `models.json` 必须是含 `providers` 对象的 JSON；每个 provider 条目必须是对象，`models` 若存在必须是模型对象数组且每个模型条目有非空字符串 `id`（已知 provider/model 字段类型不符或结构错误返回 `bad_provider`）。可选 `settings.json` 必须是 JSON 对象；只取其中存在的 `defaultProvider`（string）、`defaultModel`（string）、`enabledModels`（string[]），字段类型不符返回 `bad_provider`。Apply 在 Hub `<piAgentDir>/models.json` 合并 `providers`：同名 key 用上传值覆盖、Hub 独有的 provider 保留、其它顶层字段保留；上传的 `settings.json` 只合并上述三字段并保留 Hub 其它设置字段；未上传 settings 时不读取、不写入也不备份目标 `settings.json`；目标缺失且需要写入时创建（`0600`）。
- 两阶段：`provider.preview` 解析、校验并回复 `ProviderApplyPreviewResult { cli, summary, diff, changed }`，其中 `summary` 是文件角色（如 Codex 的 `["config.toml", basename]`、Pi 的 `["models.json", "settings.json"]`）、字段数与脱敏后的字段值，`diff` 是字段级 `add / update / remove`（`before` / `after` 已是显示值，凭据值脱敏为 `***`，`secret: true`；Codex catalog 文件变化以文件级条目出现在 diff 中；Pi provider 路径为 `providers.<id>...`、settings 字段为 `settings.<field>`，Hub 独有的 provider 不出现在 diff 中），预览绝不写盘；`provider.apply` 重新校验同一 `input`，仅在同目录备份（已有目标、时间戳 `0600`）、同目录临时文件（`0600`）+ 原子 `rename` 后写入 Hub 本机 CLI user 级配置，目标缺失时创建（`0600`），无变化时不写盘不备份，回复 `ProviderApplyResult { cli, changed, backups }`。Codex 写入采用保留段内/段外注释与其它表的文本级合并（只改确实变化的 provider 顶层键、指向的 `[model_providers.<id>]` 与 `[agents]` 键/子表，保留注释行与行尾注释；catalog 与 config 一起准备/备份/替换）；Claude 整块替换 `env`；Pi 合并 `models.json` 的 `providers`（同名覆盖、Hub 独有保留）与（若上传且变化）`settings.json` 的三字段（保留其它字段）。错误码：`bad_request`（消息字段形状）、`too_large`、`bad_provider`（上传文件解析/结构校验失败、危险 catalog 文件名）、`target_invalid`（已有 Hub 目标无法解析或结构不兼容）、`write_failed`；错误消息不回显上传内容或凭据（TOML/JSON 解析异常不进入日志）。
- 凭据不进入 agent-deck settings / DB / 日志；解析错误与 daemon 捕获不会记录上传文本（不把原始 `JSON.parse` 异常抛到日志）。

### Daemon 生命周期消息

- `daemon.stop`：`hub` 路由；回 `{}` 后异步走统一优雅停机并以 `0` 退出（ADR-0029）。
- `daemon.restart`：`hub` 路由；回 `{}` 后异步优雅停机并以 `75`（`RESTART_CODE`）退出，由 Launcher 重新拉起。非 Launcher 或 attach-started 返回 `restart_unavailable`；systemd 管理时两者都返回 `managed_by_systemd`。
- 两者由 `agent-deck stop` / `agent-deck restart` 使用，`update.restart` 复用同一条 exit 75 重启链路。

### Databases 消息

- `databases.list`：`named` 路由——缺省或 `local` 为 Hub 本机，`side: <id>` 转发给该 Side；返回该目标（本机或 Side）可发现的 Data source（Machine 与 Projects）、该目标在 Hub 上的 endpoint 状态（`unallocated` / `allocated` / `unavailable`）和 Hub 的 `tailscale: { enabled, hostname? }`，**永不包含密码**。Project 条目及其已保存的 endpoint 映射按当前浏览器允许的 roots（本机）或该 Side 返回的 `projectCwds`（Side）过滤。Side 负责发现自己的来源；Data endpoint 仍由 Hub 分配并监听，回复里的 `endpoints` / `tailscale` 总是 Hub 的数据。
- `databases.connection`：`named` 路由（缺省 / `local` 为 Hub 本机，`side: <id>` 转发给该 Side）；按 source key 返回连接 descriptor，必要时在 Hub 按需分配 Data endpoint；`includePassword` 默认 `false`，只有显式 `true` 时才在回复里带该 source 读到的密码（Side 侧 descriptor 默认剥离密码，只有显式请求时返回）。descriptor 的 `endpoint { host, port, address }` 始终是 Hub endpoint，`host` / `port` 是目标在所属机器上的地址。错误码：`unknown_source`、`source_unreachable`、`tailscale_disabled`、`endpoint_allocation_failed`、`port_range_exhausted`；Side 离线为 `side_not_ready`，未知 Side 为 `unknown_side`，不可解析的 Side 回复为 `bad_side_reply`；未知来源或超出允许 roots / `projectCwds` 的 Project 来源返回 `unknown_source`。
- `databases.forget`：`named` 路由（缺省 / `local` 为 Hub 本机，`side: <id>` 转发给该 Side）；删除 Hub 上的 endpoint 映射（Side 键为 `side:<encodeURIComponent(sideId)>:<sourceKey>`）、停止对应 relay / Tailscale watcher 并把端口记入 `retired`，不改动来源本身；`side.remove` 会清掉该 Side 的全部 Hub 映射 / relay 并退休端口。未知来源或超出范围的 Project 来源返回 `unknown_source`。
- Side 上的 `databases.*` 由 Side daemon 扫描来源并返回原始来源、descriptor 与 `projectCwds`；Hub 校验后在自己的 endpoint store 里分配 / 查询，并通过 Side 管道的 `db` 中继帧把字节转发到 Side 上的目标 source（Docker / WSL / SSH 统一路径，不要求 Side 暴露端口或配置 Tailscale；Side 不写自己的 endpoint store）。浏览器用 `@agent-deck/protocol` 的纯函数 `databaseDsn` 与 `dbxConnectionLink` 把 descriptor 拼成 DSN 与 `dbx://connection/new?...` 深链，query 参数选择集中在 `dbxConnectionLink`。

## Side 帧（attach 管道）

每行一个 JSON（`packages/daemon/src/side-frame.ts`），`SIDE_SCHEMA = [2,2]`（`AGENT_DECK_TEST_SCHEMA` 是测试用的覆盖钩子）；旧 Side 不兼容，Settings 提示更新，不做 `[1,x]` 降级分支：

- Hub → Side：`hello { schema }`、`open` / `close`（虚拟连接）、`send`（`{ c, m }` 带关联 id）、`git`、`grace`、`hb`、`db` 中继帧（`{ db: { r, op: "open", sourceKey } }`、`{ db: { r, data } }`、`{ db: { r, close: true } }`）；`media.read` 等消息按普通 `send` 转发到 Side，其中 `media.read` 支持 Hub 专用 `nonce` 变体用于读 Side 媒体分片。
- Side → Hub：`ready { killTree?, hb?, build?, schema?, version?, startedBy?, machine? }`、`hb`（`{ hb: 1 }`）、`running { running }`、`push { push: PushPayload }`（可带 `side`）、`message { c, m }`（带关联 id 的回复 / 事件）、`git { g, out, err, error? }`、`db` 中继帧（`{ db: { r, ok: true } }`、`{ db: { r, error } }`、`{ db: { r, data } }` base64、`{ db: { r, close: true } }`）。
- `db` 中继帧的数据块上限 256 KiB 字符（Side 实际按 64 KiB 原始字节 -> ~87 KiB base64 分块），Open 超时 10 秒；Side 在 TCP 连接建立前缓冲有界（1 MiB）。Hub 校验 Side 帧的字段 / base64 / 长度，未知或非法帧丢弃并记日志；Side 也校验 Hub 的 `db` 行。
- 不重叠的 schema 视为不兼容：`remoteOlder` 时 `side.updateRemote` 可让 Side 更新后重新附着，否则提示本侧更新；`side.updateRemote` / 更新流程沿用现有机制。

## 配置目录与文件

`<configDir>` = `$XDG_CONFIG_HOME/agent-deck`（默认 `~/.config/agent-deck`）；Windows 上无 `XDG_CONFIG_HOME` 时 `%APPDATA%\agent-deck`（除非旧的 `~/.config/agent-deck` 存在）。它与 CLI 的 user 级配置目录是两套路径：Provider apply 只写后者（`<claudeDir>` 遵守 `CLAUDE_CONFIG_DIR` 或 `~/.claude`，`<codexHome>` 遵守 `CODEX_HOME` 或 `~/.codex`，`<piAgentDir>` 遵守 `PI_CODING_AGENT_DIR` 或 `~/.pi/agent`），临时文件与时间戳备份都在目标文件同目录。

| 文件 | 内容 |
|---|---|
| `token` (0600) | 配对 token |
| `daemon-id` (0600) | Daemon 标识（浏览器缓存按它失效） |
| `daemon.json` | `{port, pid, version, startedAt, origins?, attach?, schema?, startedBy?, exec?, launcher?, managedBy?}`；不含 token。`origins` 是配对顺序的 base URL（HTTPS hostname、LAN IP、loopback），供 `start` / `restart` 打印二维码；`launcher: true` 表示由 Launcher 启动，`managedBy: "systemd"` 表示 `INVOCATION_ID` 存在 |
| `daemon.log`、`daemon.log.1` | `agent-deck start` 的 Daemon 日志（0600，追加；超过 10 MB 启动前轮转）；非 TTY 输出不含 token，交互式 `start` / `restart` 的配对 URL/QR 在命令 stdout 而非日志里 |
| `data-endpoints.json` (0600) | Hub 本地的 Data endpoint 映射（`version`、`nextPort`、`endpoints`、`retired`）；Hub 本机来源键为裸 `sourceKey`，Side 来源键为 `side:<encodeURIComponent(sideId)>:<sourceKey>`（如 `side:wsl%3AUbuntu:docker:app-pg`）；不放进同步的 `settings.json`；端口一旦退休不复用；Remove Side / Forget 会清对应映射并停止 relay / watcher |
| `settings.json` | 应用设置（见下） |
| `projects.json` | 用户添加的 Project（`opened` / `removed` / `seeded`） |
| `secrets.json` | 只写不读的 token（Jira 等） |
| `tui-sessions.json` | TUI Session 记录（Session ID、cli、cliSessionId、cwd、state、标题、hookToken、exit、可选 `workflow` run 元数据） |
| `sides.json`、`side-attached.json` | Configured Side 的保存配置（`{ sides: [...] }`，兼容旧数组格式；含 build key、`start: false` / `update: false` 偏好）与上次附着记录；`side-lists.json` 合并缓存已移除，不再读写 |
| `tmux.conf`、`tmux.sock` | tmux server 的配置与 socket |
| `tui/<id>.fifo` | 每个 TUI Session 的 pipe-pane FIFO |
| `settings/<id>.json` | 每会话的 CLI 设置（Claude 的 `--settings`；Codex/Pi 的 hook 文件在各自目录） |
| `bootstrap.json` (0600) | `agent-deck bootstrap` 的期望状态：`version: 1`、`components`（`wsl`/`dockerDesktop`/`tailscale`/`sshd`/`agentDeck` 开关）、`dockerAutoStart`、`windows` 覆盖（`distro`/`wslUser`/`user`）；ADR-0043 |
| `bootstrap/` | bootstrap 生成的辅助脚本（`wait-tailscale.sh`，systemd 单元的 `ExecStartPre`） |
| `history/` | Local history 快照（每文件最多 50 条、每条 ≤256 KiB） |
| `addons/`、`addons.json` | 已装 addon 的检出与登记（来源、sha、批准的能力、启用状态） |
| `uploads/` | 上传的图片/附件 |
| `vapid.json`、`push-subscriptions.json` | Web Push |
| `versions/` | GitHub Releases 自更新装下的版本（`<version>/node_modules/agent-deck`；`.partial` 安装中；`failed-start` 标记启动失败）；单一 Launcher 启动最新版，prune 保留当前与上一版 |
| `attach.sock`、`attach-hub.log` | 本机 Hub 的 attach socket 与日志 |
| `pi-context.json` | Pi 的上下文提示状态 |
| `pi-image-markers.json` | Pi 运行中扩展已声明支持 `[Image #N]` 标记的 CLI Session ID（0600；无 token），Daemon 重启后仍保持图片标记输入而不是回退成长路径 |
| `side-pack/` | Side 安装用的打包产物 |

浏览器侧：localStorage `agent-deck.*` —— `token`、`theme`、`tabs`（仍只是 `string[]`：Session id 与 `new`）、`split`、`closed-tabs`、`paneTabs`、`bottomTabs`、`sidePanelOpen` / `terminalOpen` 等布局键、`drafts` 索引与 `agent-deck.draft.<key>` prompt 草稿（New session 草稿键本机为 `new`，每个 Side 为 `new:<side>`）、`tab-meta`（每个打开 / 关闭栈 Session tab 的 `{ side?, title? }` 快照，用于离线 / 已移除 Side 的 tab 身份）、`sidebarSide`（侧栏 Side selector 上次选择，默认 `local`；Open Project 跟随它）、`editorTabs` / `editorDrafts`、`keybindings`、`guide`、`lastWorkspaceUrl`、`openInSshHost` 等；IndexedDB `agent-deck-cache`（View cache，只缓存 Hub 本机列表，schema 4）；Service Worker `/sw.js`（push + 通知点击：载荷带 `side`，点击打开 `/?side=<side>#<sessionId>` 或给已打开标签页发 `{ type: "open", sessionId, side }`，不缓存页面）。

## 设置（settings.json）

| 段 | 内容 | `SETTINGS_SCOPE` |
|---|---|---|
| `notifications` | 通知开关、push 偏好 | synced |
| `power` | 保持唤醒等 | synced |
| `performance` | 性能相关开关 | synced |
| `claude` / `codex` | 账户（Claude account、Codex 登录） | hub（秘密不复制到 Side） |
| `history` | Local history 开关/大小 | synced |
| `jira` | Jira 连接（URL 等设置；token 在 `secrets.json`） | synced |
| `git` | 仓库扫描、commit message 格式/指令与模型、submodules | synced |
| `sessions.defaultCli` | 默认 CLI（`claude` / `codex` / `pi`） | synced |
| `launcher` | 端口、根目录、tailscale、lan、updateCheck、osNotify、open | hub |
| `labels` | Project 与 Side 的 Label | synced |
| `projects.overrides` | 单项目覆盖：`cli`、`account`、`commitMessage.model`、`commitMessage.format`、`history`、`jira` | synced（`sideSettings` 只发该 Side 自己的条目，作为 `local`，去掉 `account`） |
| `editor` | 编辑器偏好 | hub |
| `app` | 应用图标、窗口名等 | synced |

- `SETTINGS_SCOPE` 决定哪些段会同步给被附着启动的 Side（`sideSettings`）；Claude/Codex 账户、launcher、editor 是 Hub 本地。`settings.set` / `settings.project` 成功后会重新同步给当前附着启动且已连接的 Side；`sessions.defaultCli` 与 Side 项目自己的 `cli` 覆盖在 Side 上也按 覆盖 → 默认 → `claude` 解析，保证与 Hub 行为一致。
- `settings.get` 的 `daemon.externalProvider`（`{ claude, codex }`，absent 于 Side 与旧 Daemon）报告外部 provider 是否在生效（ADR-0043）：只看 user 级 CLI 配置文件，现读磁盘。
- Databases 不新增 `settings.json` 段；Data endpoint 运行态在 `<configDir>/data-endpoints.json`，数据库凭据不落盘。
- 旧版本留下的已删段（`orchestration`、`opencode`、`usageLimit`、`focus`、`chat`、`terminalAccess`、`inlineTask`、`fork`、`back`、`discussion` 等）在 `settings.ts` 的 `REMOVED_SECTIONS` 里：读时忽略、保存时丢掉。

## 安全要点

- token/Origin/Host 校验；attach socket 与 tmux socket 0600；hook 端点仅 loopback、每会话 token（ADR-0008）。
- 路径 allowlist（`--roots`，默认 home）；`--lan` 明文，token 在网络上可读。
- Addon 在 sandbox iframe 里运行，按 manifest 声明的 capability 授权（`docs/architecture/addons.md`）。
- 日志脱敏（git URL 里的凭据等）；Provider apply 的上传内容、Provider profile 与凭据不写入 agent-deck settings / DB / 日志，不出现在错误消息与命令行参数中，预览/摘要中的凭据值脱敏为 `***`。

## 更新（GitHub Releases）

- 更新源：`latest.json`，默认 `https://github.com/dxinli/agent-deck/releases/latest/download/latest.json`；`AGENT_DECK_UPDATE_URL` 可覆盖（https 任意主机，或 loopback 的 http）。清单 `{version, tarball, sha256, node?}`：`version` 为 `X.Y.Z`，`tarball` 相对清单 URL 或绝对 URL（https；loopback http），`sha256` 为 64 位十六进制，`node` 可选。
- 安装：下载 tarball，校验 SHA-256，写临时文件，`npm install --prefix <versions>/<version>.partial --omit=dev --no-save --no-fund --no-audit <tarball>`（由 npm 解析 `node-pty`），确认包版本与 `dist/cli.js` 后原子 rename 到 `versions/<version>`；存在 `dist/cli.js` 且没有 `failed-start` 标记的版本才被 Launcher 选中。
- 消息：`update.check`（立即问清单，回 `UpdateCheckResult`；有更新也广播 `update_available`）、`update.install`（安装到 `versions/`，回 `UpdateInstallResult`）、`update.restart { now? }`（回 `UpdateRestartResult`；Launcher 管理的 Daemon 在空闲或 `now` 时进入 exit 75 重启链路，systemd/非 Launcher 返回 `manual`，attach-started Hub 走 retire）。三者都是 `hub` 路由。
- 状态：`update_state` 的 phase 为 `installing` / `waiting`（`waitingFor`、`terminals`）/ `manual`（带 `command`）/ `restarting`；`UpdateRestartResult` 的 `manual` 表示 systemd 或非 Launcher 不能自行重启。attach-started Hub 的更新是 retire（不安装，空闲后 exit 0）。
- 每日检查（`CHECK_INTERVAL_MS`）与 UI 更新提示保留，不静默自动安装；systemd 返回 `systemctl --user restart agent-deck.service`，非 Launcher 返回 `agent-deck stop && agent-deck start`，源码 checkout（`version === "dev"`）没有更新器。

## 版本与兼容

- 包版本在 `packages/agent-deck/package.json`；`update.ts` 读 GitHub Releases 的 `latest.json`（`AGENT_DECK_UPDATE_URL` 可覆盖），校验 SHA-256 后装到 `versions/`；单一 Launcher 启动最新版。不发布 npm 包。
- Side 兼容看帧 schema 范围 `[2,2]`（ADR-0048；旧 Side 在 Settings 提示更新，不做旧 Side 降级分支；`side.updateRemote` 让旧 Side 更新后重新附着）。
- Provider apply 的 `provider.preview` / `provider.apply` 是新增的 `hub` 路由消息，不转发到 Side，因此不需要改 Side 帧 schema；旧 Daemon 对未知消息回 `unknown_type`。
