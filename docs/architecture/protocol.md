# 协议、存储与设置

## WebSocket

- 浏览器连 Hub 的 `/`，带 token；子协议 `agent-deck`（`packages/protocol/src/wire.ts`）；token 也可以在 `#token=` 配对链接里带过来（第一次 `GET /auth` 换成会话）。
- 校验：token、Origin、Host（loopback + 配置的 hostname 白名单）。
- 消息是两个判别联合：`ClientMessage`（浏览器 → Daemon）与 `ServerMessage`（Daemon → 浏览器）；类型在 `packages/protocol/src/wire.ts`。
- 多浏览器：多个浏览器可连同一个 Hub；一个 TUI Session 可以有多个 attach；每次 attach 替换该连接自己的 listener。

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
| `explicit` | 必须显式给 `side`（Filesystem 页、HOME Terminal） |
| `request` | 发起请求的那个 Side |
| `fanOut` | 所有 ready 的 Side，回包合并 |

## Side 帧（attach 管道）

每行一个 JSON（`packages/daemon/src/side-frame.ts`）：`ready`（`killTree`、`hb`、`build`、`schema`、`version`、`startedBy`、`machine`）、`hb`、`running`、`push`、`message`（`{c, m}` 带关联 id）、`git`（`{g, out, err, error}`）。schema 范围 `[1,1]`；不重叠即不兼容。未知帧丢弃并记日志。

## 配置目录与文件

`<configDir>` = `$XDG_CONFIG_HOME/agent-deck`（默认 `~/.config/agent-deck`）；Windows 上无 `XDG_CONFIG_HOME` 时 `%APPDATA%\agent-deck`（除非旧的 `~/.config/agent-deck` 存在）。

| 文件 | 内容 |
|---|---|
| `token` (0600) | 配对 token |
| `daemon-id` (0600) | Daemon 标识（浏览器缓存按它失效） |
| `daemon.json` | `{port, pid, version, startedAt, attach?, schema?, startedBy?, exec?}`；不含 token |
| `settings.json` | 应用设置（见下） |
| `projects.json` | 用户添加的 Project（`opened` / `removed` / `seeded`） |
| `secrets.json` | 只写不读的 token（Jira 等） |
| `tui-sessions.json` | TUI Session 记录（Session ID、cli、cliSessionId、cwd、state、标题、hookToken、exit） |
| `sides.json`、`side-lists.json`、`side-attached.json` | Side 配置与状态 |
| `tmux.conf`、`tmux.sock` | tmux server 的配置与 socket |
| `tui/<id>.fifo` | 每个 TUI Session 的 pipe-pane FIFO |
| `settings/<id>.json` | 每会话的 CLI 设置（Claude 的 `--settings`；Codex/Pi 的 hook 文件在各自目录） |
| `history/` | Local history 快照（每文件最多 50 条、每条 ≤256 KiB） |
| `addons/`、`addons.json` | 已装 addon 的检出与登记（来源、sha、批准的能力、启用状态） |
| `uploads/` | 上传的图片/附件 |
| `vapid.json`、`push-subscriptions.json` | Web Push |
| `versions/` | 自更新装下的版本（launcher 启动最新版） |
| `attach.sock`、`attach-hub.log` | 本机 Hub 的 attach socket 与日志 |
| `pi-context.json` | Pi 的上下文提示状态 |
| `side-pack/` | Side 安装用的打包产物 |

浏览器侧：localStorage `agent-deck.*`（`token`、`layout`、`tabs`、`theme`、`drafts`、`keybindings`、`guide`、`side` 等）；IndexedDB `agent-deck-cache`（View cache）；Service Worker `/sw.js`（push + 通知点击，不缓存页面）。

## 设置（settings.json）

| 段 | 内容 |
|---|---|
| `notifications` | 通知开关、push 偏好 |
| `power` | 保持唤醒等 |
| `performance` | 性能相关开关 |
| `claude` / `codex` | 账户（Claude account、Codex 登录） |
| `history` | Local history 开关/大小 |
| `jira` | Jira 连接 |
| `git` | 仓库扫描、commit message 指令与模型、submodules |
| `sessions.defaultCli` | 默认 CLI（`claude` / `codex` / `pi`） |
| `launcher` | 端口、根目录、tailscale、lan、updateCheck、osNotify、open |
| `labels` | Project 与 Side 的 Label |
| `projects.overrides` | 单项目覆盖：`cli`、`account`、`commitMessage.model`、`history`、`jira` |
| `editor` | 编辑器偏好（Hub 本地） |
| `app` | 应用图标、窗口名等（Hub 本地） |

- `SETTINGS_SCOPE` 决定哪些段会同步给被附着启动的 Side；Claude/Codex 账户、launcher、editor 是 Hub 本地。
- 旧版本留下的已删段（`orchestration`、`opencode`、`usageLimit`、`focus`、`chat`、`terminalAccess`、`inlineTask`、`fork`、`back`、`discussion` 等）在 `settings.ts` 的 `REMOVED_SECTIONS` 里：读时忽略、保存时丢掉。

## 安全要点

- token/Origin/Host 校验；attach socket 与 tmux socket 0600；hook 端点仅 loopback、每会话 token（ADR-0008）。
- 路径 allowlist（`--roots`，默认 home）；`--lan` 明文，token 在网络上可读。
- Addon 在 sandbox iframe 里运行，按 manifest 声明的 capability 授权（`docs/architecture/addons.md`）。
- 日志脱敏（git URL 里的凭据等）。

## 版本与兼容

- 包版本在 `packages/agent-deck/package.json`；`update.ts` 查 npm `agent-deck/latest`（本项目不发布 npm，查不到即不提示更新），`versions/` 下可装新版本，launcher 启动最新版。
- Side 兼容看帧 schema 范围（`[1,1]`）。
