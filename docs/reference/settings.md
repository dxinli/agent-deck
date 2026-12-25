# Settings 参考

Daemon 的设置存在 `<configDir>/settings.json`，所有浏览器共享。部分段（`SETTINGS_SCOPE`）会同步给被附着启动的 **Side**；Claude/Codex 账户、launcher、editor 是 Hub 本地。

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
| `editor` | Open in app：自定义编辑器命令与菜单名称（Hub 本地）；SSH Side 只用 Hub 探测到的 VS Code / Cursor 经 Remote-SSH 打开；Remote browser 的本机 SSH host 不在这里，见 ADR-0032 |
| `app` | 应用图标、窗口标题名等（Hub 本地） |

## 已删除的段

TUI-only 化之后删掉的段留在 `packages/daemon/src/settings.ts` 的 `REMOVED_SECTIONS` 里（`orchestration`、`opencode`、`usageLimit`、`focus`、`chat`、`terminalAccess`、`inlineTask`、`fork`、`back`、`discussion`、`git.commitMessageEngine` 等）：读到忽略、保存时丢掉。

## 浏览器侧状态

- `localStorage`：`agent-deck.token`、`agent-deck.layout`、`agent-deck.tabs`、`agent-deck.theme`、`agent-deck.colorTheme`、`agent-deck.locale`、`agent-deck.side`、`agent-deck.drafts`、`agent-deck.editorDrafts`、`agent-deck.keybindings`、`agent-deck.guide` 等（每个浏览器各自一份）。
- `IndexedDB`：`agent-deck-cache`（View cache）。
- Remote browser 的 Open in app：`agent-deck.openInSshHost` 保存本设备 SSH config 里的 Host alias（`Settings › Files & Git › Open in app on this device`），只用于本机 VS Code / Cursor 的 Remote-SSH；不写 Daemon settings。
