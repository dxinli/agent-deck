# Settings 参考

> 状态：本页已按 [ADR-0046](../adr/0046-side-full-support-and-discovery.md)（accepted，待实现）更新 Side 管理与工具目标设计；标有“（ADR-0046，待实现）”的部分尚未落地。

Daemon 的设置存在 `<configDir>/settings.json`，所有浏览器共享。部分段（`SETTINGS_SCOPE`）会同步给被附着启动的 **Side**；Claude/Codex 账户、launcher、editor 是 Hub 本地。Side 会话使用 Side 自己的 CLI 登录 / 环境与 Side 设置，不会复制 Hub 的账号凭据（ADR-0046，待实现）。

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
| `git` | 仓库扫描（含自动检测、子目录深度）、commit message 格式/指令与模型、默认 PR 模板、submodules |
| `sessions.defaultCli` | 默认 CLI：`claude` / `codex` / `pi` |
| `launcher` | `port`、`roots`、`tailscale`、`lan`、`updateCheck`、`osNotify`、`open` |
| `labels` | Project 与 Side 的名字、图标（Label） |
| `projects.overrides` | 单项目覆盖：`cli`、`account`、`commitMessage.model`、`commitMessage.format`、`history`、`jira` |
| `editor` | Open in app：自定义编辑器命令与菜单名称（Hub 本地）；SSH Side 用 Hub 探测到的 VS Code / Cursor / OpenIDEA / Winc 经 SSH 打开；Remote browser 的本机 SSH host 不在这里，见 ADR-0032、ADR-0038 |
| `app` | 应用图标、窗口标题名等（Hub 本地） |

## External provider

外部工具（如 AI Toolbox、CC Switch）把 provider 写进 CLI 自己的 user 级配置文件时，agent-deck 的账号设置**让位**（ADR-0043）：

- 判定：Claude 看 `<claudeDir>/settings.json` 的 `env.ANTHROPIC_BASE_URL` 非空；Codex 看 `<codexHome>/config.toml` 顶层 `model_provider` 指向的 `[model_providers.<id>]` 有非空 `base_url`；Pi 不判定。
- 效果：该 CLI 不注入账号 token（`CLAUDE_CODE_OAUTH_TOKEN` / `CODEX_API_KEY`），Settings 与 Project settings 里的账号选择器禁用并说明原因；project 级 `account` 覆盖同样被忽略。
- 只看 user 级文件，每次现读磁盘（创建 / 重启 Session、`settings.get`）；`settings.get` 的 `daemon.externalProvider` 回报 `{ claude, codex }`。
- 切换不自动重启 Session：新开 / Restart 才生效。
- commit message 生成的一次性 Claude 调用也读取 user 级设置（`--setting-sources user`），因此外部 provider 的 base URL、token 与模型映射直接生效；`--safe-mode` 继续跳过 hooks、插件与自定义命令。

## Commit message

- `git.commitMessageFormat`（全局）与单项目 `commitMessage.format`：`off`（默认，任意非空消息）或 `conventional`（Conventional Commits：`<type>(<scope>): <summary>` 或 `<type>: <summary>`，scope 可选，summary 允许中英文，不强制 72 字符；跳过 `Merge ...` 合并提交；允许类型：`feat`、`fix`、`docs`、`refactor`、`chore`、`test`、`style`、`perf`、`build`、`ci`、`revert`）。
- 开启 `conventional` 时，生成器提示词追加格式要求；Git Pane 的 Current changes 提交框在消息为空时点 Commit 先用模型生成（`git.commitMessage`），再校验并提交；手动输入和 Amend 同样校验；daemon 的 `git.commitFiles` 会再次校验，不能绕过。
- `git.commitMessageInstruction` 与项目级 `commitMessageInstructions` 只是模型生成提示，不校验手动提交的格式。

## Pull request

- Create pull request…（GitLab 为 Create merge request…）优先读取项目里的 `.github/pull_request_template.md`（也兼容 GitHub 的单模板位置：`.github/PULL_REQUEST_TEMPLATE.md`、根目录 `pull_request_template.md` / `PULL_REQUEST_TEMPLATE.md`、`docs/` 下同名文件），把内容编码为托管平台创建页的 PR / MR 描述；符号链接和仓库外文件不读。
- 项目没有模板时使用 `git.pullRequestTemplate`；设置中默认是常见的 `Summary / Changes / Testing` 模板，留空也回退到这个内置默认。模板最长 4000 字符（`PULL_REQUEST_TEMPLATE_MAX`）。

## Open in app

- `Settings › Files & Git › Open in app`：Hub 本地的自定义编辑器命令与菜单名（`editor` 段）；只有 Host-local browser 能修改，Remote browser 只读。Host-local browser 的 Reveal、默认应用、自定义命令和探测到的编辑器由 Daemon 在它所在机器（以及 WSL Side 宿主 Windows）执行；SSH Side 只允许 Hub 机器的 VS Code / Cursor / OpenIDEA / Winc 经 SSH 打开。
- `Settings › Files & Git › Open in app on this device`：只对 Remote browser 显示，保存该浏览器机器的 SSH Host alias（`localStorage` 的 `agent-deck.openInSshHost`）。Remote browser 只显示 VS Code / Cursor / OpenIDEA，点击后在本机用 `vscode://vscode-remote/ssh-remote+<alias>/<folder>` / `cursor://...` / `openidea://open?ssh=<alias>&project=<folder>` 打开（Winc 没有远程 URI，不显示）；Android 浏览器不显示 Open in app。Remote browser 的 `fs.openExternal` / `machine.openExternal` 请求一律被服务端以 `not_local` 拒绝，不会在 Hub 或 Side 机器启动应用。详见 ADR-0032。

## 已删除的段

TUI-only 化之后删掉的段留在 `packages/daemon/src/settings.ts` 的 `REMOVED_SECTIONS` 里（`orchestration`、`opencode`、`usageLimit`、`focus`、`chat`、`terminalAccess`、`inlineTask`、`fork`、`back`、`discussion`、`git.commitMessageEngine` 等）：读到忽略、保存时丢掉。

## 浏览器侧状态

- 工作台布局（每个浏览器各自一份）：`agent-deck.tabs`（只含 Session id 与 New session tab）、`agent-deck.split`（只含 Session）、`agent-deck.closed-tabs`、`agent-deck.paneTabs`（固定 Side / Bottom panel 与 Pane sheet 的选中项，只使用 `files`、`git`、`work`、`terminal`、`databases`）、`agent-deck.bottomTabs`（Bottom panel 打开的 Pane tab 集合，只使用 `terminal`、`databases`）、`agent-deck.sidePanelOpen` / `agent-deck.terminalOpen`（默认收起，记住上次开关）、`agent-deck.terminalHeight`、`agent-deck.sidebarWidth`、`agent-deck.sidebarView`、`agent-deck.collapsed`、`agent-deck.tabAutoClose`、`agent-deck.diffMode` / `agent-deck.diffScope` 等；Git 历史区域高度、Work 子视图（Artifacts 开关）与筛选（`Open | Closed`，旧值 `all` 按 `open` 处理）也按浏览器记住。ADR-0046 起每个已打开的 Session tab 还保存所属 side 与标题快照（Side 离线时保留 tab 与遮罩），并记录侧栏 Side selector 的上次选择（默认本机（Hub）；待实现）。
- 其他：`agent-deck.token`、`agent-deck.theme`、`agent-deck.colorTheme`、`agent-deck.theme-options`、`agent-deck.locale`、`agent-deck.side` / `agent-deck.side.<kind>`、`agent-deck.editorTabs` / `agent-deck.editorDrafts`、`agent-deck.drafts`、`agent-deck.keybindings`、`agent-deck.key-tips`、`agent-deck.guide`、`agent-deck.recommendations`、`agent-deck.seen` / `agent-deck.shown-activity`、`agent-deck.lastWorkspaceUrl` 等。
- 旧布局键在加载时清理或忽略：`agent-deck.layout`、`agent-deck.terminalDock`、`agent-deck.dockedSessions`、`agent-deck.pinned-tabs`、`agent-deck.tabGrouping`、`agent-deck.tabCompact`、`agent-deck.tab-groups-collapsed*`、`agent-deck.standalone-active`；旧 `agent-deck.sidePanelHidden` 迁移到 `agent-deck.sidePanelOpen` 后移除。`agent-deck.tabs`、`agent-deck.closed-tabs`、`agent-deck.split` 中的旧 Pane / addon / item / standalone / Databases 记录会被过滤或降级；旧 `#plan:` / `#file:` / `#artifact:` hash 退到 owner Session，旧 `#databases` / `#filesystem` / `#home-terminal` / `#file:@...` hash 回到 workspace，不出现坏 tab 或空 panel。`agent-deck.paneTabs` 中的旧 Pane id（`changes` / `graph` / `plan` / `tickets` / `artifacts`）当缓存直接忽略、不做迁移，回退到 `files`；旧 `pane.changes`、`pane.graph`、`pane.plan`、`pane.tickets`、`pane.artifacts` 命令已删除，不设别名。
- Tool view 单一路由（`/tools`）及其 Terminal dock / Databases 面板的开合与尺寸按浏览器记忆（`agent-deck.toolTerminalOpen`、`agent-deck.toolTerminalHeight`、`agent-deck.toolDatabasesOpen`、`agent-deck.toolDatabasesWidth`），不属于工作台布局存储；同一时刻只显示一个节点，页面级 Side selector 作用于 Filesystem、HOME Terminal 与 Databases（ADR-0046 起选项为本机（Hub）+ 就绪 Configured Side；选 Side 时 Databases 显示该 Side 的 Machine / Project 来源，选本机时保持 Hub 本机行为；待实现）。旧 Tool view 路径（`/tools/filesystem`、`/tools/home-terminal`、`/tools/databases`）重定向到 `/tools` 并触发对应区域。
- `IndexedDB`：`agent-deck-cache`（View cache）。
- Remote browser 的 Open in app：`agent-deck.openInSshHost` 保存本设备 SSH config 里的 Host alias（`Settings › Files & Git › Open in app on this device`），只用于本机 VS Code / Cursor / OpenIDEA 的 Remote-SSH；不写 Daemon settings。
- Databases 面板的 Open in DBX / Copy DSN 在浏览器所在设备直接跳 `dbx://` 或写剪贴板，不写 Daemon settings，也不持久化数据库密码。

## Settings › Sides（ADR-0046，待实现）

- **正常界面不再展示发现候选与离线 Side**：侧栏 Side selector、Open Project、Tool view、跨 Side 复制对话框只列本机（Hub）与就绪的 Configured Side；未安装候选、被 blocked 或缺 tmux / 受支持 CLI 的机器只在 Settings 显示。
- **添加 Side**：打开面板时发现候选（WSL 发行版、运行中的 Linux Docker 容器、ssh config Host + Add SSH Host），探测一次 + 手动 Refresh；候选经 Side handshake（连通性 + agent-deck 探测 + 机器指纹），握手失败与 Self 不显示；相同机器指纹的候选合并；通过 `side.check`（tmux + 至少一个受支持 CLI）后安装 / 启动并保存为 Configured Side；缺 tmux 或没有受支持 CLI 时 blocked，不能添加。
- **已配置 Side 行**：显示状态、自定义名称 / 图标、Start with Agent Deck 与 Update automatically；离线 / blocked 时显示原因与 Retry / Update，不进入正常界面；Remove Side 只清 Hub 记录（saved / attached / 缓存 / 连接），不删除远端数据。
- **已保存 Side 的迁移**：现有 `saved` / `attached` 记录保留为 Configured Side；未保存的旧自动发现候选从正常界面消失，需要时在 Settings 重新添加。
- **持久化**：Hub 仍保存 `sides.json`（Configured Side 配置）、`side-attached.json`（上次附着记录）；`side-lists.json` 合并缓存随 ADR-0046 移除。
