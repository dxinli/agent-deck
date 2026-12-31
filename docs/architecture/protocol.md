# 协议、存储与设置

> 状态：本页已按 [ADR-0046](../adr/0046-side-full-support-and-discovery.md)（accepted，待实现）更新 Side 相关目标设计；标有“（ADR-0046，待实现）”的部分尚未落地。

## WebSocket

- 浏览器连 Hub 的 `/`，带 token；子协议 `agent-deck`（`packages/protocol/src/wire.ts`）；token 也可以在 `#token=` 配对链接里带过来（第一次 `GET /auth` 换成会话）。
- 校验：token、Origin、Host（loopback + 配置的 hostname 白名单）。
- 消息是两个判别联合：`ClientMessage`（浏览器 → Daemon）与 `ServerMessage`（Daemon → 浏览器）；类型在 `packages/protocol/src/wire.ts`。
- 多浏览器：多个浏览器可连同一个 Hub；一个 TUI Session 可以有多个 attach；每次 attach 替换该连接自己的 listener。
### TUI Transcript 与 Turn navigator 消息

- `tui.transcript`：`before`（向旧翻页）、`anchor`（从锚点 part 所在页开始）、`after`（不透明 `newer` 游标向前翻页）与 `limit`（三者互斥，`limit` 1–300）；回复带 `older` 和 `newer` 游标。路由类 `sessionOrPath`：Hub 本机在 Hub 处理，Side 会话转发给拥有会话的 Side；external 行同样可用 `cwd` 解析（ADR-0046，待实现）。
- `tui.transcriptPrompts`：全量提问锚点的前缀增量；`known` 游标匹配时返回 `updated`（末条可能变化的回答摘要）+ `added`，`transcriptId` / `branchKey` / `epoch` 变化或前缀不匹配时返回 `reset: true` 与全量 `prompts`。路由类 `sessionOrPath`；external 行同样用 `cwd` 解析（ADR-0046，待实现）。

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
| `fanOut` | 所有 ready 的 Side，回包合并 |

- **按 Side 拉取（ADR-0046，待实现）**：`session.list` 改为 `named` 路由——`side` 缺省或 `"local"` 只返回 Hub 本机列表，`side: <id>` 转发给该 Side 并只返回该节点列表；不再通过 `fanOut` 合并所有 Side，也不再在回复里携带全量 `sides` / `docker` / `ssh` 字段。新增 `side.list`（`hub` 路由）返回已配置 Side 的状态；Settings 的候选发现 / 握手走 Hub 专用的独立消息，不在正常工作流探测未安装候选。
- **TUI 路由（ADR-0046，待实现）**：`tui.create` → `path`；按 `sessionId` 的 `tui.attach` / `tui.detach` / `tui.restart` / `tui.close` / `tui.rename` / `tui.delete` / `tui.imagePaste` 等 → `session`；`tui.transcript` / `tui.transcriptPrompts` / `tui.context` / `tui.image` / `tui.transcriptMedia` → `sessionOrPath`。`tui.attach.result` 作为已转发请求的特殊回复处理；`tui:<sessionId>` 的 `terminal.input` / `terminal.resize` 按 `(side, sessionId)` 归属解析。会话 / 工作台请求显式携带 `side`，forwardable 路由类优先认显式 `side`。

### Daemon 生命周期消息

- `daemon.stop`：`hub` 路由；回 `{}` 后异步走统一优雅停机并以 `0` 退出（ADR-0029）。
- `daemon.restart`：`hub` 路由；回 `{}` 后异步优雅停机并以 `75`（`RESTART_CODE`）退出，由 Launcher 重新拉起。非 Launcher 或 attach-started 返回 `restart_unavailable`；systemd 管理时两者都返回 `managed_by_systemd`。
- 两者由 `agent-deck stop` / `agent-deck restart` 使用，`update.restart` 复用同一条 exit 75 重启链路。

### Databases 消息

- `databases.list`：ADR-0046 起按目标 `side` 路由（缺省或 `local` 为 Hub 本机，`side: <id>` 转发给该 Side）；返回该节点可发现的 Data source（Machine 与 Projects）、endpoint 状态（`unallocated` / `allocated` / `unavailable`）和 `tailscale: { enabled, hostname? }`，**永不包含密码**。Project 条目及其已保存的 endpoint 映射按当前浏览器允许的 roots 过滤。Side 负责发现自己的来源；Data endpoint 仍由 Hub 分配并中继。
- `databases.connection`：按目标 `side` 路由（ADR-0046，待实现）；按 source key 返回连接 descriptor，必要时按需分配 Data endpoint；`includePassword` 默认 `false`，只有显式 `true` 时才在回复里带该 source 读到的密码。错误码：`unknown_source`、`source_unreachable`、`tailscale_disabled`、`endpoint_allocation_failed`、`port_range_exhausted`；未知来源或超出当前浏览器 roots 的 Project 来源返回 `unknown_source`。
- `databases.forget`：按目标 `side` 路由（ADR-0046，待实现）；删除 Hub 上的 endpoint 映射、停止对应 relay/Tailscale watcher 并把端口记入 `retired`，不改动来源本身；未知来源或超出当前浏览器 roots 的 Project 来源返回 `unknown_source`。
- Side 上的 `databases.*` 由 Side daemon 扫描来源并返回 descriptor；Hub 监听 Data endpoint，并通过 Side 管道把字节转发到 Side 上的目标 source（Docker / WSL / SSH 统一路径，不要求 Side 暴露端口或配置 Tailscale）。浏览器用 `@agent-deck/protocol` 的纯函数 `databaseDsn` 与 `dbxConnectionLink` 把 descriptor 拼成 DSN 与 `dbx://connection/new?...` 深链，query 参数选择集中在 `dbxConnectionLink`。

## Side 帧（attach 管道）

每行一个 JSON（`packages/daemon/src/side-frame.ts`）：`ready`（`killTree`、`hb`、`build`、`schema`、`version`、`startedBy`、`machine`）、`hb`、`running`、`push`、`message`（`{c, m}` 带关联 id）、`git`（`{g, out, err, error}`）。ADR-0046 起 schema 范围为 `[2,2]`（不兼容旧 Side，旧 Side 在 Settings 提示更新）；Side 转发的消息与 `push` 带来源 Side（`side`），`tui.image` / `tui.transcriptMedia` 的媒体 URL 由 Hub 代理重签。不重叠即不兼容；未知帧丢弃并记日志。

## 配置目录与文件

`<configDir>` = `$XDG_CONFIG_HOME/agent-deck`（默认 `~/.config/agent-deck`）；Windows 上无 `XDG_CONFIG_HOME` 时 `%APPDATA%\agent-deck`（除非旧的 `~/.config/agent-deck` 存在）。

| 文件 | 内容 |
|---|---|
| `token` (0600) | 配对 token |
| `daemon-id` (0600) | Daemon 标识（浏览器缓存按它失效） |
| `daemon.json` | `{port, pid, version, startedAt, origins?, attach?, schema?, startedBy?, exec?, launcher?, managedBy?}`；不含 token。`origins` 是配对顺序的 base URL（HTTPS hostname、LAN IP、loopback），供 `start` / `restart` 打印二维码；`launcher: true` 表示由 Launcher 启动，`managedBy: "systemd"` 表示 `INVOCATION_ID` 存在 |
| `daemon.log`、`daemon.log.1` | `agent-deck start` 的 Daemon 日志（0600，追加；超过 10 MB 启动前轮转）；非 TTY 输出不含 token，交互式 `start` / `restart` 的配对 URL/QR 在命令 stdout 而非日志里 |
| `data-endpoints.json` (0600) | Hub 本地的 Data endpoint 映射（`version`、`nextPort`、`endpoints`、`retired`）；不放进同步的 `settings.json`；端口一旦退休不复用 |
| `settings.json` | 应用设置（见下） |
| `projects.json` | 用户添加的 Project（`opened` / `removed` / `seeded`） |
| `secrets.json` | 只写不读的 token（Jira 等） |
| `tui-sessions.json` | TUI Session 记录（Session ID、cli、cliSessionId、cwd、state、标题、hookToken、exit） |
| `sides.json`、`side-attached.json` | Configured Side 的保存配置与上次附着记录（`side-lists.json` 合并缓存随 ADR-0046 移除，待实现） |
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

浏览器侧：localStorage `agent-deck.*`（`token`、`layout`、`tabs`、`theme`、`drafts`、`keybindings`、`guide`、`side` 等；ADR-0046 起还为每个打开的 Session tab 保存所属 `side` 与标题快照，并按浏览器记住侧栏 Side 选择，待实现）；IndexedDB `agent-deck-cache`（View cache）；Service Worker `/sw.js`（push + 通知点击，不缓存页面）。

## 设置（settings.json）

| 段 | 内容 |
|---|---|
| `notifications` | 通知开关、push 偏好 |
| `power` | 保持唤醒等 |
| `performance` | 性能相关开关 |
| `claude` / `codex` | 账户（Claude account、Codex 登录） |
| `history` | Local history 开关/大小 |
| `jira` | Jira 连接 |
| `git` | 仓库扫描、commit message 格式/指令与模型、submodules |
| `sessions.defaultCli` | 默认 CLI（`claude` / `codex` / `pi`） |
| `launcher` | 端口、根目录、tailscale、lan、updateCheck、osNotify、open |
| `labels` | Project 与 Side 的 Label |
| `projects.overrides` | 单项目覆盖：`cli`、`account`、`commitMessage.model`、`commitMessage.format`、`history`、`jira` |
| `editor` | 编辑器偏好（Hub 本地） |
| `app` | 应用图标、窗口名等（Hub 本地） |

- `SETTINGS_SCOPE` 决定哪些段会同步给被附着启动的 Side；Claude/Codex 账户、launcher、editor 是 Hub 本地。
- `settings.get` 的 `daemon.externalProvider`（`{ claude, codex }`，absent 于 Side 与旧 Daemon）报告外部 provider 是否在生效（ADR-0043）：只看 user 级 CLI 配置文件，现读磁盘。
- Databases 不新增 `settings.json` 段；Data endpoint 运行态在 `<configDir>/data-endpoints.json`，数据库凭据不落盘。
- 旧版本留下的已删段（`orchestration`、`opencode`、`usageLimit`、`focus`、`chat`、`terminalAccess`、`inlineTask`、`fork`、`back`、`discussion` 等）在 `settings.ts` 的 `REMOVED_SECTIONS` 里：读时忽略、保存时丢掉。

## 安全要点

- token/Origin/Host 校验；attach socket 与 tmux socket 0600；hook 端点仅 loopback、每会话 token（ADR-0008）。
- 路径 allowlist（`--roots`，默认 home）；`--lan` 明文，token 在网络上可读。
- Addon 在 sandbox iframe 里运行，按 manifest 声明的 capability 授权（`docs/architecture/addons.md`）。
- 日志脱敏（git URL 里的凭据等）。

## 更新（GitHub Releases）

- 更新源：`latest.json`，默认 `https://github.com/dxinli/agent-deck/releases/latest/download/latest.json`；`AGENT_DECK_UPDATE_URL` 可覆盖（https 任意主机，或 loopback 的 http）。清单 `{version, tarball, sha256, node?}`：`version` 为 `X.Y.Z`，`tarball` 相对清单 URL 或绝对 URL（https；loopback http），`sha256` 为 64 位十六进制，`node` 可选。
- 安装：下载 tarball，校验 SHA-256，写临时文件，`npm install --prefix <versions>/<version>.partial --omit=dev --no-save --no-fund --no-audit <tarball>`（由 npm 解析 `node-pty`），确认包版本与 `dist/cli.js` 后原子 rename 到 `versions/<version>`；存在 `dist/cli.js` 且没有 `failed-start` 标记的版本才被 Launcher 选中。
- 消息：`update.check`（立即问清单，回 `UpdateCheckResult`；有更新也广播 `update_available`）、`update.install`（安装到 `versions/`，回 `UpdateInstallResult`）、`update.restart { now? }`（回 `UpdateRestartResult`；Launcher 管理的 Daemon 在空闲或 `now` 时进入 exit 75 重启链路，systemd/非 Launcher 返回 `manual`，attach-started Hub 走 retire）。三者都是 `hub` 路由。
- 状态：`update_state` 的 phase 为 `installing` / `waiting`（`waitingFor`、`terminals`）/ `manual`（带 `command`）/ `restarting`；`UpdateRestartResult` 的 `manual` 表示 systemd 或非 Launcher 不能自行重启。attach-started Hub 的更新是 retire（不安装，空闲后 exit 0）。
- 每日检查（`CHECK_INTERVAL_MS`）与 UI 更新提示保留，不静默自动安装；systemd 返回 `systemctl --user restart agent-deck.service`，非 Launcher 返回 `agent-deck stop && agent-deck start`，源码 checkout（`version === "dev"`）没有更新器。

## 版本与兼容

- 包版本在 `packages/agent-deck/package.json`；`update.ts` 读 GitHub Releases 的 `latest.json`（`AGENT_DECK_UPDATE_URL` 可覆盖），校验 SHA-256 后装到 `versions/`；单一 Launcher 启动最新版。不发布 npm 包。
- Side 兼容看帧 schema 范围（ADR-0046 起 `[2,2]`，待实现；旧 Side 在 Settings 提示更新，不做旧 Side 降级分支）。
