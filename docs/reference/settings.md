# Settings 参考

Daemon 的设置存在 `<configDir>/settings.json`，所有浏览器共享。`SETTINGS_SCOPE` 决定每个段是否同步给被附着启动的 **Side**（`startedBy: "attach"`）：同步段是 `notifications`、`power`、`performance`、`history`、`sessions`（含默认 CLI）、`workflow`、`jira`、`git`、`projects`、`labels`、`app`；`claude`、`codex`、`launcher`、`editor` 是 Hub 本地。Side 会话使用 Side 自己的 CLI 登录 / 环境与 Side daemon 的 settings，不会复制 Hub 的 Claude / Codex 账号等秘密；`projects.overrides` 只把该 Side 自己的条目作为 `local` 发给它，并去掉 `account`。`settings.set` / `settings.project` 成功后会重新同步给当前附着启动且已连接的 Side。详见 ADR-0048。

Databases 不新增设置段：Data endpoint 映射是 Hub 本地运行态，存 `<configDir>/data-endpoints.json`（0600，不同步到 Side）；Hub 本机来源的键保持裸 `sourceKey`，Side 来源使用命名空间键 `side:<encodeURIComponent(sideId)>:<sourceKey>`（例如 `side:wsl%3AUbuntu:docker:app-pg`），避免同一 source key 在本机与 Side 之间冲突。Remove Side 会清掉该 Side 的映射与 relay / watcher，并把端口记入 `retired`。数据库凭据不落盘，归客户端 DBX。详见 `docs/architecture/databases.md`、ADR-0036、ADR-0037。

## 段

| 段 | 内容 | 同步（`SETTINGS_SCOPE`） |
|---|---|---|
| `notifications` | 通知开关、Web Push 偏好 | synced |
| `power` | 保持唤醒（Keep awake） | synced |
| `performance` | 性能相关开关 | synced |
| `claude` | Claude account：Default（Daemon 环境）/ CLI 登录 / `claude setup-token` 的有名 token | hub（秘密，不复制到 Side） |
| `codex` | Codex 账户 | hub（秘密，不复制到 Side） |
| `history` | Local history 开关与上限 | synced |
| `jira` | Jira 站点与凭据引用（凭据本体在 `secrets.json`；引用的 URL 随段同步，token 不落设置） | synced |
| `git` | 仓库扫描（含自动检测、子目录深度）、commit message 格式/指令与模型、默认 PR 模板、submodules | synced |
| `sessions.defaultCli` | 默认 CLI：`claude` / `codex` / `pi`；Side 项目也按自己的 Project 覆盖 → 同步的默认 CLI → `claude` 解析 | synced |
| `workflow` | 可配置 **Workflow action** 的默认 CLI：`toTickets`（默认 `claude`）、`implementSpec`（默认 `pi`）、`implement`（默认 `pi`） | synced |
| `launcher` | `port`、`roots`、`tailscale`、`lan`、`updateCheck`、`osNotify`、`open` | hub（本机启动选项） |
| `labels` | Project 与 Side 的名字、图标（Label） | synced |
| `projects.overrides` | 单项目覆盖：`cli`、`account`、`commitMessage.model`、`commitMessage.format`、`history`、`jira`、`workflow`（按动作 CLI；Side 项目不提供 Workflow action CLI 覆盖） | synced（仅该 Side 自己的条目，作为 `local`，去掉 `account`） |
| `editor` | Open in app：自定义编辑器命令与菜单名称（Hub 本地）；SSH Side 用 Hub 探测到的 VS Code / Cursor / OpenIDEA / Winc 经 SSH 打开；Remote browser 的本机 SSH host 不在这里，见 ADR-0032、ADR-0038 | hub |
| `app` | 应用图标、窗口标题名等 | synced |

## Workflow actions

- 动作目录是数据（目标、CLI、预期产物、提示词模板）；可配置 CLI 的动作与默认值从目录派生。`workflow.toTickets`、`workflow.implementSpec`、`workflow.implement` 分别是 `to-tickets`、`implement-spec`、`implement` 动作的默认 CLI（默认 `claude`、`pi`、`pi`），在 Settings › New sessions 的 Workflow actions 区选择。
- `grill-with-docs` 固定 `claude`，`to-spec` 跟随所在 Session，均不可单独配置；设置里也没有对应字段。
- Project settings 的 Workflow actions 区（`projects.overrides[*][cwd].workflow`）可按动作覆盖本 Project（含其 worktrees）的 CLI；未设置时继承全局 `workflow` 默认。Side 上的 Project 不提供动作 CLI 覆盖（Workflow action 只在 Hub 运行）。
- 动作启动时读取当前设置，修改只影响之后的动作，已创建的 Session 与 run 不变；每个动作的 CLI 也可全局/项目覆盖为 `codex`，但 Codex 缺少启动就绪信号，动作会返回 `prompt_delivery_unsupported` 而不是误写终端。

## External provider

外部工具（如 AI Toolbox、CC Switch）把 provider 写进 CLI 自己的 user 级配置文件时，agent-deck 的账号设置**让位**（ADR-0043）：

- 判定：Claude 看 `<claudeDir>/settings.json` 的 `env.ANTHROPIC_BASE_URL` 非空；Codex 看 `<codexHome>/config.toml` 顶层 `model_provider` 指向的 `[model_providers.<id>]` 有非空 `base_url`；Pi 不判定。
- 效果：该 CLI 不注入账号 token（`CLAUDE_CODE_OAUTH_TOKEN` / `CODEX_API_KEY`），Settings 与 Project settings 里的账号选择器禁用并说明原因；project 级 `account` 覆盖同样被忽略。
- 只看 user 级文件，每次现读磁盘（创建 / 重启 Session、`settings.get`）；`settings.get` 的 `daemon.externalProvider` 回报 `{ claude, codex }`。
- 切换不自动重启 Session：新开 / Restart 才生效。
- commit message 生成的一次性 Claude 调用也读取 user 级设置（`--setting-sources user`），因此外部 provider 的 base URL、token 与模型映射直接生效；`--safe-mode` 继续跳过 hooks、插件与自定义命令。

## Provider apply（ADR-0049）

- **入口与两阶段**：`Settings › Provider`（Integrations 类别下的独立分组）按 CLI 分卡片（Claude、Codex、Pi 各自独立）；用户在浏览器文件选择器里选浏览器侧机器上的 CLI live 配置文件，浏览器读取文本后经现有已认证的浏览器↔Hub WebSocket 发送 `provider.preview`（预览不写盘），用户确认后再发送 `provider.apply`。Apply 会重新校验上传内容，不信任客户端状态。三个 CLI 分块相互独立，未选中的 CLI 不改。
- **文件与合并**：
  - Claude 选 `settings.json`（`Settings › Provider` 的 Claude 卡片），只取 `env` 对象作为 Provider profile；Apply 整块替换 Hub `<claudeDir>/settings.json` 的 `env` 并保留其它顶层字段，空 `env` 对象可清空 Hub 的 `env`。
  - Codex 选 `config.toml`，可再选 `cc-switch-model-catalog.json`；上传的 `config.toml` 必须能被完整 TOML 解析，只提取 provider 相关顶层键（`model_provider`、`model`、`model_reasoning_effort`、`model_context_window`、`model_auto_compact_token_limit`、`default_subagent_model`、`model_catalog_json`）、`model_provider` 指向的 `[model_providers.<id>]` 段与 `[agents]` 段。Apply 采用文本级合并，只改这些键/段：更新/插入上传中的顶层键，并按字段合并指向的 provider 表与 `[agents]`（含子表）——只改确实变化的键/子表，保留这两类段及子段内的注释行、行尾注释，以及 Hub 的 `profiles`、`projects`、`hooks.state`、`mcp_servers` 等其它表与注释；`model_provider` 切换时保留其它未指向的 provider 表。上传了 model catalog 时，`model_catalog_json` 必须是安全 basename（拒绝 `/`、`\`、绝对路径/盘符、包含 `..`、空/`.`/控制字符等，也拒绝覆盖 `config.toml`），catalog 写到 Hub `<codexHome>/<basename>`；未上传 catalog 时只合并 `config.toml`。
  - Pi 选 `models.json`，可再选 `settings.json`。上传的 `models.json` 必须是含 `providers` 对象的 JSON，且每个 provider 条目形状正确（provider 为对象；`models` 若存在必须是模型对象数组，每个模型条目有非空字符串 `id`；已知字段类型不符或缺少 `providers` 对象时拒绝，不做猜测补齐）。Apply 合并 Hub `<piAgentDir>/models.json` 的 `providers`：同名 key 用上传值覆盖，Hub 独有的 provider 保留，保留无关顶层字段（如 `$schema`）；上传的 `settings.json` 必须是 JSON 对象，只合并其中存在的 `defaultProvider`（string）、`defaultModel`（string）、`enabledModels`（string[]），类型不符时拒绝；保留 Hub 的 `packages`、`sessionDir` 等其它设置。未上传 `settings.json` 时目标 `settings.json` 不读取、不写入也不备份（即使它是坏 JSON 也不影响 models.json 的合并）；目标缺失且上传包含上述三字段之一时创建（`0600`）。
- **目标与解析**：目标路径只由 Hub Daemon 自己解析：`<claudeDir>` 遵守 `CLAUDE_CONFIG_DIR` 或 `~/.claude`，Codex 遵守 `CODEX_HOME` 或 `~/.codex`，Pi 遵守 `PI_CODING_AGENT_DIR` 或 `~/.pi/agent`；不接受浏览器传入的路径，只允许固定文件名。第一版只写 Hub 主机，不写任何 Side。
- **预览与拒绝**：预览返回解析摘要与字段级 diff；token / API key / Authorization 等凭据值（含 Codex provider 的 bearer token、headers 与 Pi provider 的 `apiKey` / `headers` 等）在摘要与 diff 中脱敏为 `***`。上传文件无法解析（JSON / TOML）、缺关键字段、结构错误（如 Codex `model_provider` 未指向 `[model_providers.<id>]` 表、`model_providers` / `agents` 不是表、字段类型不符、没有任何可识别 provider 字段；Pi 缺 `providers` 对象、provider 条目或模型条目结构错误、settings 三字段类型不符）、catalog 文件名不是安全 basename、超过请求体大小上限（单文件 2 MiB、单次请求 3 MiB，含全部输入字段），或 Hub 目标配置本身无法解析/结构不兼容（包括 Pi 目标 `models.json` 结构无效或 `settings.json` 三字段类型不符）时拒绝并显示错误，目标配置保持不变；Hub 不做猜测式补齐。
- **安全写入**：已有目标（Claude `settings.json`、Codex `config.toml` 与可选 catalog、Pi `models.json` 与上传且需要变更的 `settings.json`）在内容有变化时先在同一目录生成时间戳备份（`<file>.<UTC 时间戳>.bak`，权限 `0600`），再写同目录临时文件（`0600`）+ 原子 `rename`；目标不存在时创建（`0600`）；多目标（如 Codex config + catalog、Pi models + settings）一起准备、备份与替换，失败时保留全部原文件并清理临时文件与本次备份；内容无变化（幂等）时不写盘、不产生备份（例如只改 settings 或只改 models 时只写/备份对应文件）。
- **边界**：凭据只在上传内容与最终 CLI 配置文件中，不进入 agent-deck settings / `secrets.json` / DB / 日志 / 错误消息，不出现在命令行参数或 shell history；Remote browser 可以触发这个窄动作（与 `settings.set` 的认证边界一致），但不会开放任意 home `fs.*` 读写。不自动重启运行中的 Session，新开或 Restart 的 Session 才读取新配置；**External provider** 检测与账号让位规则（ADR-0043）不变，Pi 仍不参与 External provider 判定。只在 Provider apply 下允许写 Pi 的 `models.json` `providers` 与 `settings.json` 的 `defaultProvider`/`defaultModel`/`enabledModels`（ADR-0014 C5 例外）；其它 Pi 文件（`auth.json`、`trust.json`、`mcp-auth.json`、`mcp.log` 等）仍严格只读。不读取 CC Switch 的 SQLite 数据库；provider 的编辑与存储仍归外部工具，agent-deck 不新增 settings 段或 provider 存储。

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

- 工作台布局（每个浏览器各自一份）：`agent-deck.tabs`（**只存 `string[]`**：Session id 与 New session tab，保持旧格式兼容）、`agent-deck.split`（只含 Session）、`agent-deck.closed-tabs`、`agent-deck.paneTabs`（固定 Side / Bottom panel 与 Pane sheet 的选中项，只使用 `files`、`git`、`work`、`terminal`、`databases`）、`agent-deck.bottomTabs`（Bottom panel 打开的 Pane tab 集合，只使用 `terminal`、`databases`）、`agent-deck.sidePanelOpen` / `agent-deck.terminalOpen`（默认收起，记住上次开关）、`agent-deck.terminalHeight`、`agent-deck.sidebarWidth`、`agent-deck.sidebarView`、`agent-deck.collapsed`、`agent-deck.tabAutoClose`、`agent-deck.diffMode` / `agent-deck.diffScope` 等；Git 历史区域高度、Work 子视图（Artifacts 开关）与筛选（`Open | Closed`，旧值 `all` 按 `open` 处理）也按浏览器记住。`agent-deck.tab-meta` 单独保存每个打开 / 关闭栈 Session tab 的快照 `{ side?, title? }`（ADR-0048）：Side 离线或移除时保留 tab 身份、标题与离线遮罩，Side 恢复后重新拉取并重连；旧数据没有这个键时按原行为加载。侧栏 Side selector 的上次选择存在独立键 `agent-deck.sidebarSide`（默认 `local`，显示“Hub”）；Open Project 跟随侧栏当前 Side，不再另存目标。
- 其他：`agent-deck.token`、`agent-deck.theme`、`agent-deck.colorTheme`、`agent-deck.theme-options`、`agent-deck.locale`、`agent-deck.sidebarSide`、`agent-deck.tab-meta`、`agent-deck.editorTabs` / `agent-deck.editorDrafts`、`agent-deck.drafts`（索引）与 `agent-deck.draft.<key>`（prompt 草稿；New session tab 的键本机为 `new`，每个 Side 为 `new:<side>`，按所属目标隔离）、`agent-deck.keybindings`、`agent-deck.key-tips`、`agent-deck.guide`、`agent-deck.recommendations`、`agent-deck.seen` / `agent-deck.shown-activity`、`agent-deck.lastWorkspaceUrl` 等。
- 旧布局键在加载时清理或忽略：`agent-deck.layout`、`agent-deck.terminalDock`、`agent-deck.dockedSessions`、`agent-deck.pinned-tabs`、`agent-deck.tabGrouping`、`agent-deck.tabCompact`、`agent-deck.tab-groups-collapsed*`、`agent-deck.standalone-active`；旧 `agent-deck.sidePanelHidden` 迁移到 `agent-deck.sidePanelOpen` 后移除。`agent-deck.tabs`、`agent-deck.closed-tabs`、`agent-deck.split` 中的旧 Pane / addon / item / standalone / Databases 记录会被过滤或降级；旧 `#plan:` / `#file:` / `#artifact:` hash 退到 owner Session，旧 `#databases` / `#filesystem` / `#home-terminal` / `#file:@...` hash 回到 workspace，不出现坏 tab 或空 panel。`agent-deck.paneTabs` 中的旧 Pane id（`changes` / `graph` / `plan` / `tickets` / `artifacts`）当缓存直接忽略、不做迁移，回退到 `files`；旧 `pane.changes`、`pane.graph`、`pane.plan`、`pane.tickets`、`pane.artifacts` 命令已删除，不设别名。旧 `agent-deck.side` / `agent-deck.side.<kind>`（原 Open Project 上次目标）不再读取或写入，实际存储保留不动。
- Tool view 单一路由（`/tools`）及其 Terminal dock / Databases 面板的开合与尺寸按浏览器记忆（`agent-deck.toolTerminalOpen`、`agent-deck.toolTerminalHeight`、`agent-deck.toolDatabasesOpen`、`agent-deck.toolDatabasesWidth`），不属于工作台布局存储；同一时刻只显示一个目标（本机或 Side），页面级 Side selector 作用于 Filesystem、HOME Terminal 与 Databases（Machine 来源）；Databases 只列 Machine 区、不列 Projects（ADR-0047），Project 类来源在工作台 Project Databases Pane。选项为**本机（Hub）** + 就绪 Configured Side（与侧栏共用同一个扁平的 Side 列表组件，本机显示为“Hub”并带 hostname 提示，不单独分组，不提供 Manage Sides 入口，即使只有本机也显示该选择器）；选 Side 时 Databases 向该 Side 请求 `databases.list` 并显示其 Machine 来源（Data endpoint 仍由 Hub 分配与中继），选本机时保持 Hub 本机行为；各 Side 的 HOME Terminal shell 与编辑器标签按 Side 保留。旧 Tool view 路径（`/tools/filesystem`、`/tools/home-terminal`、`/tools/databases`）重定向到 `/tools` 并触发对应区域。
- `IndexedDB`：`agent-deck-cache`（View cache）。
- Provider apply 的所选文件与上传内容只存在于设置组件的临时状态，不写入任何浏览器存储（`localStorage` / `IndexedDB`）。
- Remote browser 的 Open in app：`agent-deck.openInSshHost` 保存本设备 SSH config 里的 Host alias（`Settings › Files & Git › Open in app on this device`），只用于本机 VS Code / Cursor / OpenIDEA 的 Remote-SSH；不写 Daemon settings。
- Databases 面板的 Open in DBX / Copy DSN 在浏览器所在设备直接跳 `dbx://` 或写剪贴板，不写 Daemon settings，也不持久化数据库密码。

## Settings › Sides（ADR-0048）

- **正常界面不再展示发现候选与离线 Side**：侧栏 Side selector、Tool view 页头、跨 Side 复制对话框只列本机（Hub）与就绪的 Configured Side（`usableSides`：`local` + `state === "ready"` 且未 blocked / missing），共用同一个扁平的 Side 列表组件；Open Project 不列选择器，直接使用侧栏当前选择的 Side；本机在 Side 列表中显示为“Hub”（tooltip 带 hostname），只是普通选项、不单独分组，不是 Side，不出现在 Settings 的 Side 行里。正常界面只展示可选 Side，不提供 Manage Sides 入口，管理统一走 Settings › Sides。未安装候选、被 blocked 或缺 tmux / 受支持 CLI 的机器只在 Settings 显示。
- **添加 Side**：`side.discover` 只在打开 Add Side 面板或点 Refresh 时运行一次，发现 WSL 发行版（仅 Windows Hub）、运行中的 Linux Docker 容器、ssh config 的 Host（含 `Include`），并提供 `ssh.add` 手动添加 SSH Host。每个候选经只读 Side handshake（连通性 + agent-deck 探测 + 机器指纹摘要），握手失败与 Self 不显示，同一机器指纹的多个别名合并为一项（可切换 alias），候选显示是否已有运行中的 agent-deck 及版本 / 兼容提示。发现后对每个候选当前 alias 运行只读 `side.check`：报告 tmux 与 `claude` / `codex` / `pi` 的存在 / 版本（`facts.tmux` / `facts.clis`，缺失的 CLI 显示未安装）；缺 tmux（`tmux_missing`）或没有受支持 CLI（`cli_missing`）时显示 blocked 原因与 Check again，Add 禁用；只缺某个 CLI 仍可添加并显示缺失。点击 Add Side 后 `side.prefs { start: true }` 保存并 `side.start`（`setup: "needed"` 或 `"never"`）安装 / 启动 / 附着；失败显示原因与 Retry；已配置的机器从重新发现中消失。
- **Configured Side 行**：由 `side.list` 返回（本机 `local` 行在首，带 `hostname`；Configured Side 含状态、`blocked? { reason, message }`、`mismatch?`、`update` / `updatePending`、`missing` 等）。显示状态、自定义名称 / 图标、Start with Agent Deck 与 Update automatically；离线 / blocked / missing 时显示原因与 Retry / Update，不进入正常界面；schema 不匹配的旧 Side 提示更新并走 `side.updateRemote` / `side.start` 流程，不做旧 schema 降级。Remove Side（`side.remove`）只清 Hub 的记录与连接（saved / attached / configured / 运行时连接 / 缓存，并清掉该 Side 的 Hub Data endpoint 映射、relay / watcher 与退休端口记录），不停止、不删除该 Side 上的 daemon、会话、项目或数据；Hub 上的标签与项目 overrides 保留，重新添加后可恢复。
- **既有 Side 记录的迁移**：现有 `saved`（含旧 `sides.json` 数组格式）/ `attached` 记录保留为 Configured Side；未保存的旧自动发现候选从正常界面消失，需要时在 Settings 重新添加；缺 tmux / 没有受支持 CLI 的 Side 留在 Settings 显示 blocked，不自动启动，补齐依赖后 Retry 恢复。被识别为 Self 的既有记录会被清除，同时清掉该 Self 的 Hub Data endpoint 映射 / relay / watcher 并退休端口（Hub 本机映射、标签与项目 overrides 保留）。
- **持久化**：Hub 保存 `sides.json`（`{ sides: [...] }`；Configured Side 的保存配置、build key、`start: false` / `update: false` 偏好）、`side-attached.json`（上次附着记录）；`side-lists.json` 合并缓存已移除（不再读写）；`data-endpoints.json` 保存 Hub 本机与 Side 命名空间的 endpoint 映射；数据库凭据不落盘。
