# Settings 参考

Daemon 的设置存在 `<configDir>/settings.json`，所有浏览器共享。部分段（`SETTINGS_SCOPE`）会同步给被附着启动的 **Side**；Claude/Codex 账户、launcher、editor 是 Hub 本地。

Databases 不新增设置段：Data endpoint 映射是 Hub 本地运行态，存 `<configDir>/data-endpoints.json`（0600，不同步到 Side）；数据库凭据不落盘，归客户端 DBX。详见 `docs/architecture/databases.md`、ADR-0036、ADR-0037。

## 段

| 段 | 内容 |
|---|---|
| `notifications` | 通知开关、Web Push 偏好 |
| `power` | 保持唤醒（Keep awake） |
| `performance` | 性能相关开关 |
| `claude` | Claude account：Default（Daemon 环境）/ CLI 登录 / `claude setup-token` 的有名 token |
| `codex` | Codex 账户 |
| `history` | Local history 开关与上限 |
| `jira` | Jira 站点与凭据引用（凭据本体在 `secrets.json`） |
| `git` | 仓库扫描（含自动检测、子目录深度）、commit message 指令与模型、submodules |
| `sessions.defaultCli` | 默认 CLI：`claude` / `codex` / `pi` |
| `launcher` | `port`、`roots`、`tailscale`、`lan`、`updateCheck`、`osNotify`、`open` |
| `labels` | Project 与 Side 的名字、图标（Label） |
| `projects.overrides` | 单项目覆盖：`cli`、`account`、`commitMessage.model`、`history`、`jira` |
| `editor` | Open in app：自定义编辑器命令与菜单名称（Hub 本地）；SSH Side 用 Hub 探测到的 VS Code / Cursor / OpenIDEA / Winc 经 SSH 打开；Remote browser 的本机 SSH host 不在这里，见 ADR-0032、ADR-0038 |
| `app` | 应用图标、窗口标题名等（Hub 本地） |

## Open in app

- `Settings › Files & Git › Open in app`：Hub 本地的自定义编辑器命令与菜单名（`editor` 段）；只有 Host-local browser 能修改，Remote browser 只读。Host-local browser 的 Reveal、默认应用、自定义命令和探测到的编辑器由 Daemon 在它所在机器（以及 WSL Side 宿主 Windows）执行；SSH Side 只允许 Hub 机器的 VS Code / Cursor / OpenIDEA / Winc 经 SSH 打开。
- `Settings › Files & Git › Open in app on this device`：只对 Remote browser 显示，保存该浏览器机器的 SSH Host alias（`localStorage` 的 `agent-deck.openInSshHost`）。Remote browser 只显示 VS Code / Cursor / OpenIDEA，点击后在本机用 `vscode://vscode-remote/ssh-remote+<alias>/<folder>` / `cursor://...` / `openidea://open?ssh=<alias>&project=<folder>` 打开（Winc 没有远程 URI，不显示）；Android 浏览器不显示 Open in app。Remote browser 的 `fs.openExternal` / `machine.openExternal` 请求一律被服务端以 `not_local` 拒绝，不会在 Hub 或 Side 机器启动应用。详见 ADR-0032。

## 已删除的段

TUI-only 化之后删掉的段留在 `packages/daemon/src/settings.ts` 的 `REMOVED_SECTIONS` 里（`orchestration`、`opencode`、`usageLimit`、`focus`、`chat`、`terminalAccess`、`inlineTask`、`fork`、`back`、`discussion`、`git.commitMessageEngine` 等）：读到忽略、保存时丢掉。

## 浏览器侧状态

- `localStorage`：`agent-deck.token`、`agent-deck.layout`、`agent-deck.tabs`、`agent-deck.theme`、`agent-deck.colorTheme`、`agent-deck.locale`、`agent-deck.side`、`agent-deck.drafts`、`agent-deck.editorDrafts`、`agent-deck.keybindings`、`agent-deck.guide` 等（每个浏览器各自一份）。
- `IndexedDB`：`agent-deck-cache`（View cache）。
- Remote browser 的 Open in app：`agent-deck.openInSshHost` 保存本设备 SSH config 里的 Host alias（`Settings › Files & Git › Open in app on this device`），只用于本机 VS Code / Cursor / OpenIDEA 的 Remote-SSH；不写 Daemon settings。
- Databases 页的 Open in DBX / Copy DSN 在浏览器所在设备直接跳 `dbx://` 或写剪贴板，不写 Daemon settings，也不持久化数据库密码。
