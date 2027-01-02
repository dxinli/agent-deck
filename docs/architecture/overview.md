# 架构概览

> 相关 ADR：[ADR-0050](../adr/0050-runtime-performance-budgets.md)（accepted，运行时性能优化）。

**agent-deck** 是一个在你自己机器（们）上运行终端 coding agent 会话的浏览器工作台。核心取向是 **terminal-first**：会话区就是真实终端，语义（状态、标题、Transcript、权限卡）来自 CLI 自己的文件和 hooks，不从屏幕反推。

术语以 `CONTEXT.md` 为准。下面说“怎么工作”。

## 组件

```
┌────────────── 浏览器（Svelte 5 + xterm.js，PWA） ──────────────┐
│  Session tab 条  Main area（Session / Split）  通知              │
│  Side / Bottom panel（固定） Pane sheet（lg 以下） Tool view     │
└──────────────┬───────────────────────────────────────────────┘
               │ HTTP + WebSocket（token，subprotocol `agent-deck`）
┌──────────────▼────────────── Hub（本机 Daemon）───────────────┐
│  路由 side-routes.ts → 本地处理 或 转给拥有它的 Side            │
│  ├─ 会话管理（tui-session/）：tmux 会话 + Attach PTY + 缓冲     │
│  ├─ CLI adapter（claude / codex / pi）：启动、hooks、transcript │
│  ├─ 文件 / git / 终端 / Local history / settings / addons      │
│  ├─ Databases：Data source 发现 + Data endpoint（按需）        │
│  └─ Side 管理：WSL / Docker / SSH 上的同款 Daemon（attach 管道） │
└──────────────┬───────────────────────────────────────────────┘
               │ tmux socket（<configDir>/tmux.sock）
        tmux server ── 每个 TUI Session 一个窗口（真实 CLI 进程）
               │
   CLI 自己的文件：Transcript（JSONL）+ hook 回调 → 只读旁路
```

- **Daemon** 一个进程做完一切：静态资源、WebSocket、settings、会话、git、终端、Databases 发现与 Data endpoint。没有单独的数据库。Side 上跑的是同款 Daemon，因此它也能拥有 TUI Session、项目、文件、终端与数据库来源；Hub 按路由把这些请求转给它（ADR-0048）。
- **Hub / Side**：浏览器连的是 Hub；Side 是另一台机器（或 WSL / 容器）上的同款 Daemon，由 Hub 通过 attach 管道挂上，拥有那台机器上的项目、文件、终端、TUI Session 与数据库来源。每台机器只有一个 Hub；Hub 本机在 UI 中显示为“Hub”（tooltip / 副标题带 hostname），不是 Side、不计入 Side 数量，也不在 Settings 的 Side 列表里。正常界面只显示已安装且连接就绪的 Configured Side；候选发现（`side.discover`）、只读握手、Self 过滤、`side.check`（tmux / CLI）、添加 / 移除与离线 Retry / Update 只在 Settings 管理（ADR-0048）。
- **持久化**：TUI Session 的宿主是 tmux server（不是 Daemon 进程）；对话历史是 CLI 自己的 Transcript；Daemon 在 config 目录里只存自己的状态（设置、会话登记表、本地历史、缓存、Data endpoint 映射等）。数据库凭据不落盘，连接与密码最终归 DBX。
- **语义**：Transcript（只读）+ Hook Event（尽力而为）→ Part / Activity / 权限卡 / 标题。**不抓屏**。

## 浏览器工作台布局

- **侧栏 Side selector（ADR-0048）**：侧栏顶部选择当前目标，选项为 **本机（Hub）** 与就绪的 **Configured Side**；本机显示为“Hub”（tooltip / 副标题带 hostname），默认本机，按浏览器以独立键 `agent-deck.sidebarSide` 记住上次选择；Open Project 使用侧栏当前选择的 Side，不再有自己的 Side 选择器。侧栏的项目、会话列表、搜索、Needs attention、Clean up、新建 worktree、项目设置、移除项目等只作用于当前选中的 **本机（Hub）** 或 **Side**；Hub 本机会话只在“本机（Hub）”视图出现，不与 Side 会话混排，不再跨 Side 合并项目 / 会话（没有 `multiSide` 合并 badge，列表里的 `origins` 只属于该列表所属目标自己的仓库来源）。New session 草稿按所属目标隔离（prompt 草稿键本机 `new`，Side 为 `new:<side>`；项目 cwd / 标题草稿也随目标）；本机与多个 Side 的 Session tab 可同时打开，每个 tab 在 `agent-deck.tab-meta` 保存所属 Side 与标题快照，Side tab 显示 Side badge，Side panel / Bottom panel / Pane sheet / Tool view 跟随 active tab 的所属侧；离线 / blocked / removed Side 的 tab 保留标题与 `tab-offline` 遮罩（状态 + 可用 Retry / Update），Side 回来后重新拉取并重连。
- **顶部 tab 条**只放 **Session tab** 与 **New session tab**，平铺（无分组、折叠、compact、pin），可手动拖拽排序；每个 Session tab 保留项目色 / 图标和 tooltip（project / worktree / cwd / Side），Side tab 在图标位显示 Side badge。
- **Main area** 在任何宽度都只渲染 **Session**（TUI mode / Transcript mode）；**Split view** 只允许两个 Session 左右或上下分屏。文件、Artifact 和 Tool view 不进入 Main area。
- **Side panel** 固定右侧，默认收起，只放固定 Pane：`files`（**Files tab**）、`git`（**Git pane**）、`work`（**Work pane**）与启用的 addon pane（多了走溢出菜单）；**Bottom panel** 固定底部，默认收起，放 **Shell Terminal** 与 **Project Databases** 两个独立的 Pane tab，一次显示一个；关闭一个 tab 不影响另一个，关闭 dock 中最后一个 tab 时整个 Bottom panel 收起。Side panel 标签行右侧只有 `Terminal` 与 `Database` 两个图标开关（中间细分隔线、带按下态与 tooltip），分别把对应 tab 挂到 dock（未打开时）、切换到已挂上的 tab，或关闭当前显示的 tab；不再有统一 Refresh 按钮。两块面板记住每个浏览器上次开关、打开的 tab 集合与尺寸；pane 不能互移、翻转或 reset layout。Files tab 只显示文件列表（文件树与 Timeline），点击文件在文件弹窗（编辑器标签 + 源码 / 预览 / 媒体）中打开和编辑；Artifact 预览留在 Work 的 Artifacts 视图的模态对话框。
- **Git pane**：合并 **Current changes** 与提交历史。顶部共享原 Git graph 的仓库 / 分支（含 merge、rebase、stash）/ 筛选 / Fetch、Pull、Push / Stash 工具栏；历史列只有提交列表，默认显示 6 条提交的高度、底边可拖动并按浏览器记住、滚到底每次自动加载 20 条（保留 lane、ref chips 与提交元信息），不再单独显示 `Current changes` 行；详情区侧栏内为紧凑布局：一行放模式下拉、可点击的改动摘要（`N files +A -D`）与筛选（默认是搜索图标，点击展开输入框），下面是文件列表 / diff，CommitBox 固定在底部，复杂操作（Expand all、上一 / 下一个文件、unified / split 切换）只在 `Maximize2` 弹窗里提供；提交详情在侧栏内保持同样的精简头部和筛选交互：隐藏提交信息（Pop out 后显示），并在文件数前用回退按钮切回 Current changes。分支菜单里的 Pull 默认只做 fast-forward；当前分支有可用 upstream 时还提供显式的 Rebase onto upstream（`git pull --rebase`）与 Merge upstream（`git pull --no-rebase --no-edit`），用于本地与 upstream 分叉的情况。Create pull request…（GitLab 为 Create merge request…）在浏览器新标签页打开托管平台的创建页面，描述用项目 `.github/pull_request_template.md`（没有则用设置里的默认 PR 模板）预填；本地分支未推送、远端不受支持或是远端默认分支时禁用并显示原因。每次打开默认回到 Current changes。Side panel 的 `git` 标签固定显示名称，不带改动数量。文件树的 Show changes、命令面板 commit box 与 graph / commit 跳转都落到这里。
- **Work pane**：合并 **Spec**、**Ticket**、**Artifact**。默认 `Specs & Tickets` 分组列表（顶部 `Open | Closed | All`，默认 Open、按浏览器记住；Spec 父行含状态点与子 Ticket 进度，Ticket 子行只留 `#id`、标题、一个状态徽标与 blocker 标记；未关联 Ticket 归 `Unlinked`；点击打开现有详情弹窗）；父子关系本地按 `.scratch` feature slug、GitHub 只认 sub-issue / `Part of #N` / wayfinder map 等明确关系。页头「关系图」用全尺寸弹窗画 Spec→Ticket 父子与 Ticket blocker 依赖并共享筛选。Artifacts 是 Work 内第二个视图 `Specs & Tickets | Artifacts`。open Spec / Ticket 只在行 `⋯` 操作菜单提供 **Workflow action**（详情弹窗底部不再放实现类按钮；open Spec 详情弹窗头部另有低强调「关闭 spec」按钮，二次确认后调 `spec.close`：`.scratch` 写 `Status: resolved`、GitHub 执行 `gh issue close`）（可用性由共享纯函数计算：open 且无关联 Ticket 的 Spec 提供 `to-tickets`；open 且已关联 Ticket 的 Spec 提供 `implement-spec`；open Ticket 提供 `implement`；closed 项与 wayfinder map 伪行不提供）；点击后在当前 Project cwd 创建或复用对应的 **Workflow run** Session，按动作目录数据（目标、CLI、预期产物、提示词模板）与设置中的动作 CLI、目标/tracker、各 CLI 适配器能力表 `skillInvocation` 前缀拼出对应 CLI 的 skill 调用句（`to-tickets` 默认 Claude，`implement-spec` / `implement` 默认 Pi；全局默认 + Project 覆盖，改动只影响后续动作），CLI 就绪后投递提示词（Claude/Pi 有启动就绪信号；Codex 无启动就绪能力时返回明确错误、不写终端），并自动打开该 Session tab。对应 run 的状态行显示在 Spec 分组或 Ticket 行下：有预期产物的 run 为进行中 / 等待你处理 / 完成 / 已退出（等待或已退出时带「打开会话」入口，已退出时另带调用 `tui.restart` 的「重启」入口并显示失败原因），`implement-spec` / `implement` 不判产物、只跟随 Session 状态（进行中 / 等待你 / 已退出）并始终提供「打开会话」入口，run 行保留到 Session 被删除；这两个动作只要目标已有 run Session（含已退出）就只打开已有 Session（`reused: true`），不新建也不发提示词（已退出可显式「重启」）；run 状态由 Session 状态与 Work 列表派生，不解析 Transcript。同一目标已有活跃 run 时任意动作都打开已有 Session，不同目标互不阻塞；run 元数据保存在 Session 记录的 `workflow` 字段（无独立 store），随 Session 删除消失。页头还有 `Grill` 动作：弹窗填写主题，slug 生成 kebab-case（空或非 ASCII 回退 `grill-YYYYMMDD`），在当前 Project cwd 创建名为主题的 Claude Session 并自动打开，初始提示词 `/grill-with-docs <topic>` 附带 feature slug 与 `.scratch/<slug>/grilling.html` 约定；无目标的 **Grilling** run 不占 Spec 目标、可多个并行，显示在 Work pane 顶部活动区（进行中 / 等待你处理 / 完成 / 已退出；发布纪要后为发布完成），始终可打开会话。Session 为 idle 且链尚未开始（stage 为 `grill-with-docs`）时 run 提供「发布纪要」，向同一 Session 发送固定提示词，由 agent 把讨论决策纪要与本次改动/新增的 ADR、CONTEXT 要点（含 diff 摘要和页内 `Updated` 时间）写成单文件 HTML 并覆盖 `.scratch/<slug>/grilling.html`；Daemon 不生成 HTML，只在文件出现或 mtime 更新后标记发布完成（不自动关闭 Session）。进入 `to-spec` / `to-tickets` 后隐藏并拒绝「发布纪要」，避免覆盖链的预期产物与基线；发布纪要后仍可开始 `to-spec`。该文件经现有 `.scratch/**/*.html` 扫描与 `fs.htmlPreview` 作为 **Artifact** 出现在 Artifacts 的 Project 区，文件变化或重新发布时刷新预览；Grilling run 在 Session 为 idle 且尚未关联 Spec 时还提供 `to-spec`：向同一 Session 发送 `/to-spec`（不新建 Session），启动时记录当前 cwd 未过滤的本地 + GitHub Spec 基线；同 cwd 出现基线之外的新 Spec（多个取最新：本地按 spec.md mtime、GitHub 按 issue 编号）后自动关联到该 run（持久化 `linkedSpecKey`）并推进链阶段，随后在 idle 时提供同 Session 的 `to-tickets`（发送 `/to-tickets <ref>`，记录该 Spec 名下已有 Ticket 基线）；该 Spec 名下出现基线之外的新 Ticket 后 run 完成，Session 保持打开不自动关闭。关联前 Grilling 不占 Spec 目标锁；关联后该链 run 计入该 Spec 的活跃 run，同一 Spec 上任何动作都打开已有 Session（Spec 行 `to-tickets` 复用同链 Session：会话 `idle` 且尚未发起时在当前 `/to-spec` 会话继续发送 `/to-tickets <ref>` 并记录 Ticket 基线；会话忙碌或已发起时只打开、不新建也不重复发送提示词），链已退出后仍按原规则新起 Session。tracker 不可用或 GitHub 降级时记录的 Spec/Ticket 基线标记为 partial，恢复后不会把重新可见的既有条目误判为完成；链元数据（stage、linkedSpecKey、基线与预期产物）保存在 Session 记录的 `workflow` 字段，Daemon 重启后恢复关联与阶段并继续监控，Session 删除后 run 随之消失。Session 为 running / needs_input 时只提供打开会话，Daemon 拒绝非 idle 的同 Session 动作并返回明确错误。列表走 daemon 聚合接口与短 TTL 内存缓存（约 30 秒），列表不取正文，GitHub 用一次 `gh` 调用，切换 Pane 不重查（stale-while-revalidate），Refresh 强制 fresh，写入或 `.scratch` 变化失效；仅在存在活跃且有预期产物、且需要 GitHub Work 数据的 run（GitHub tracker 下的 `new-spec` / `new-ticket`）时对相关 Project 低频（约 15 秒）刷新 GitHub 列表并广播 `workflow.runs`，run 结束后停止；本地 tracker 与 Grilling Artifact run 不轮询，本地 `.scratch` 继续靠 `fs.changed` 触发检查（Work pane 监听 Project 根目录作为 `.scratch` 出现前的祖先，并在列表更新后重新提交监听路径），`work.list` 对账出的 run 变化也立即广播。关闭项默认隐藏、只在选择 Closed / All 时请求。
- **逐 Pane 刷新**：没有统一刷新；Files 在文件面板头部、Git 在 Git 工具栏、Work 在 Work 头部（当前视图 + 打开的详情）、Project Databases 在内容头部各有自己的 Refresh；Shell Terminal 无刷新，addon pane 无统一刷新；Pane sheet 也没有全局刷新。
- **Project Databases**：Bottom panel 里的项目级 Databases Pane，只显示当前 Session 所属的本机（Hub）或 Side 上当前 Project 的 Project 类 Data source（不显示 Machine、不混入其它 Project）；无当前 Session / Project 时入口禁用；首次打开扫描一次，之后靠自己的 Refresh；Open in DBX、Copy DSN、Forget 沿用现有行为；窄屏与 Shell Terminal 一起进 Pane sheet。它对 Side 会话用显式 `side` 经 Hub 转发 `databases.*` 取 Side 来源（结果按 `(side, project)` 分开缓存，连接 / Forget 带 side），Data endpoint 仍由 Hub 在命名空间 store（`side:<encoded sideId>:<sourceKey>`）中分配并经 Side 管道中继（ADR-0048）。它与 **Tool view**（`/tools`）里的 Databases 右侧面板无关。左侧栏底部不再有 Databases 按钮；项目菜单的 Databases 跳转与 `databases.open` 打开工作台的 Project Databases。
- **Pane sheet**：`lg` 以下隐藏 Side / Bottom panel，会话头部的 Panes 按钮打开整屏 Pane sheet，展示与桌面相同的 pane（含 Shell Terminal、Project Databases 与 addon phone 规则）；关闭 / Back / Escape 回到会话，Main area 保持 Session。
- **Tool view**：单个整页路由 `/tools`，不是 tab 或 pane；打开时整个工作台树卸载（会话继续在 tmux / Daemon 运行），Back / Close 或浏览器历史返回后恢复先前 Session 并回放终端快照。页面内部仿工作台同时包含三块区域：**Filesystem** 主区域（现有左右两级列表与页内编辑器不变，始终显示）、**HOME Terminal** 底部 dock（界面标题 “Terminal”）、**Databases** 右侧面板（只显示 Machine 类 Data source，不显示 Project 类来源，ADR-0047；Project 类来源由工作台 **Project Databases** Pane 承载）；Terminal dock 与 Databases 面板默认收起，页头各有开关，开合与尺寸按浏览器记忆；Databases 首次展开时扫描、保留 Refresh。页头放 Back / Close、标题 **Tools**、一个同时作用于 Filesystem、HOME Terminal 与 Databases（Machine 来源）的页面级 **Side selector**（与侧栏共用同一个扁平的 Side 列表组件，选项为 **本机（Hub）** 与就绪的 Configured Side，本机显示为“Hub”并带 hostname 提示，不单独分组，不提供 Manage Sides 入口；即使当前只有本机也保留该选择器，与侧栏一致；各 Side 的 HOME Terminal shell 与编辑器标签保留）和两个区域开关。选 Side 时 Filesystem / HOME Terminal / Databases 请求带显式 `side`，Databases 显示该 Side 的 Machine 来源；选本机时仍只针对 Hub 本机（请求不带 `side`）；与工作台的 **Project Databases** 无关（ADR-0047、ADR-0048）。窄屏（`lg` 以下）主区只显示 Filesystem，Terminal 与 Databases 由页头开关以整屏面板打开。旧 `/tools/filesystem`、`/tools/home-terminal`、`/tools/databases` 与 `agent-deck open <file>` 全部重定向到 `/tools` 并触发对应区域（`?side=` 保留，`?path=` 定位文件）。默认在当前浏览器标签页打开。
- **Tools 入口**：标题栏一个图标、手机抽屉一个图标、命令面板一条 “Open tools” 命令（无默认键，可绑定 `tools.open`）替换原来的三个入口；入口始终可点，Filesystem / HOME Terminal 的不可用或权限提示在页面内对应区域显示。
- **持久化与旧状态**：`agent-deck.tabs` **只存 `string[]`**（Session / New session），`agent-deck.split` 只存 Session；`agent-deck.tab-meta` 单独保存每个打开 / 关闭栈 Session tab 的 `{ side?, title? }` 快照（Side 离线 / 移除时保留 tab 与遮罩）；侧栏 Side 选择按浏览器存在独立键 `agent-deck.sidebarSide`；Open Project 使用侧栏当前 Side，旧 `agent-deck.side` / `agent-deck.side.<kind>` 不再使用；prompt 草稿在 `agent-deck.draft.<key>`（New session tab 本机 `new`、每个 Side `new:<side>`）。`agent-deck.paneTabs` 只使用新 id `files`、`git`、`work`、`terminal`、`databases`，旧 Pane id（`changes` / `graph` / `plan` / `tickets` / `artifacts`）当缓存直接忽略、不迁移并回退 `files`；命令只有 `pane.files`、`pane.git`、`pane.work`，旧 `pane.*` 命令删除、无别名（`mod+shift+g` 归 `pane.git`，原 `mod+shift+h` 取消）；Work 子视图与筛选、Git 历史高度按浏览器记住；旧 Pane / item / standalone / Databases 记录与设置被过滤或清理，旧 hash 降级到 owner Session 或 workspace（详见 `docs/reference/settings.md`）。

## 进程模型与启停

- **Launcher**：`agent-deck` 的 bin 是 `dist/launcher.js`。它在前台（或由 `start` 分离启动时）运行最新的 Daemon：自己的包或 `<configDir>/versions/` 里更新的已安装版本（`installedVersions()` 忽略 `.partial` 与带 `failed-start` 标记的目录）。Daemon 以 `75`（`RESTART_CODE`）退出时，Launcher 用原始启动参数重新拉起并设 `AGENT_DECK_RESTARTED=1`（浏览器重连，不再开新标签）；启动后 10 秒内以非 0、非 2（用法错误）、非 75、非信号退出码退出的已安装版本会写 `failed-start` 标记并回退到上一个版本。Launcher 通过 `AGENT_DECK_LAUNCHER=1` 与 `AGENT_DECK_LAUNCHER_PATH` 告诉 Daemon 自己受 Launcher 管理。
- **Lifecycle command**：`agent-deck start` 用 detached `spawn` + `unref` 启动 Launcher（默认追加 `--no-open`，不强制 `--tailscale`），日志追加到 `<configDir>/daemon.log`（0600；超过 10 MB 时启动前轮转为 `daemon.log.1`），等新 `daemon.json` 的 pid 活着且 `/auth` 探活通过才返回。`agent-deck stop` 通过已认证 WebSocket 发 `daemon.stop`；`agent-deck restart` 发 `daemon.restart`，由 Daemon 以 `75` 退出后交给 Launcher 重拉。`stop`/`restart` 默认分别等 10 秒/30 秒，超时只报错并提示 `--force`，不会自动 SIGKILL；systemd 管理时都拒绝并提示 `systemctl`。
- **统一优雅停机**：信号（SIGINT/SIGTERM/SIGHUP）、`daemon.stop`（exit 0）、`daemon.restart`（exit 75）、`update.restart`（exit 75）和 attach-started Hub 的退出共用 `main.ts` 的同一个幂等流程：停止接受新连接并关闭 Attach 管道、`server.stopAll()` 关闭本机终端与 TUI manager（保存 registry，绝不 `kill-session`）、关闭本机 Side 桥接（Side 上的 daemon 不动）、关闭 Data endpoint relay、`server.closeClients()` 关闭浏览器连接、等待本 Daemon 启动的 `tailscale serve` watcher（443 与 TCP Data endpoint）退出（有界 5 秒），等 HTTP 收尾后由 exit handler 移除 `daemon.json` 与 attach socket。tmux 会话因此跨 Daemon 重启存活（ADR-0002、ADR-0029、ADR-0036）。
- **`daemon.json` 与归属**：除 `port`、`pid`、`version`、`startedAt`、`origins`、`attach`、`schema`、`startedBy`、`exec` 外，还记录 `launcher: true`（Launcher 启动）与 `managedBy: "systemd"`（`INVOCATION_ID` 存在）；`origins` 按配对顺序保存 HTTPS hostname、LAN IP、loopback（不含 token），不依赖启动参数即可让 `start` 复现二维码目标。`daemon.stop` 与 `daemon.restart` 是 `hub` 路由消息；`daemon.restart` 在非 Launcher 或 attach-started 时返回 `restart_unavailable`，systemd 管理时两者都返回 `managed_by_systemd`。
- **配对输出**：Daemon 的 stdout 不是 TTY 时（`start` 的 `daemon.log`、systemd journal），不打印带 token 的配对 URL 与二维码，只打印摘要并提示在本机运行 `agent-deck open --print`；日志与 journal 里不落 token。交互式 `agent-deck start` / `restart`（TTY 且非 `--json`）在就绪/完成重启后从 `daemon.json` 的 `origins` + token 生成配对 URL、手机提示和二维码，打印到命令自己的 stdout；非 TTY 与 `--json` 不输出 token/QR。
- **更新渠道**：`update.ts` 从 GitHub Releases 的 `latest.json`（`AGENT_DECK_UPDATE_URL` 可覆盖）读取 `version`、`tarball`、`sha256`，下载 `agent-deck-<version>.tgz` 并校验 SHA-256，用 `npm install --prefix` 装到 `<configDir>/versions/<version>`（versions 目录 + 单一 Launcher，不动全局安装、不需要 sudo）。每日检查与 UI 更新提示保留但不静默安装；`agent-deck update` 安装后按空闲/`--now` 重启（ADR-0030）。

## 包（packages/）

| 包 | 做什么 |
|---|---|
| `daemon` (`@agent-deck/daemon`) | 上面的一切服务端逻辑与测试；`tsx src/main.ts` 启动 |
| `protocol` (`@agent-deck/protocol`) | `ClientMessage`/`ServerMessage`、Parts、`CliName`/能力表、addon 类型、git/文件辅助 |
| `web-svelte` (`@agent-deck/web-svelte`) | 唯一 Web 应用（Svelte 5 + Vite + Tailwind + xterm + CodeMirror） |
| `web` (`@agent-deck/web`) | 纯 TS 逻辑包：i18n、tabs/layout/workspace 状态、theme、shortcuts、public 资产、Vite 插件。**不是应用** |
| `addon-sdk` (`@agent-deck/addon-sdk`) | addon 浏览器侧桥（`agent-deck-addon.js` + `.d.ts`，无构建） |
| `agent-deck` | 可安装的 CLI 包：`bin/agent-deck` → `dist/launcher.js`（单一 Launcher，选择最新的 Daemon 版本）；构建把 daemon、web、side bundle 打进 `dist/` |
| `e2e` (`@agent-deck/e2e`) | Playwright + playwright-bdd（真 daemon + 真 Claude CLI，不进 CI） |

## 内联可视化（visualize）

回复里的 ```` ```visualize ```` 代码块由 web-svelte 的 `VisualizeFence` 渲染：代码块里是自包含的 HTML 片段（或一个 `.html` 文件的绝对路径，经 `fs.read` 读取，必须在允许的根内），画在 `sandbox="allow-scripts"` 的 iframe 里——iframe 的页面是 Daemon 的 `/visualize` shell（严格 CSP：内联脚本 + 常见图表 CDN，`connect-src 'none'`，只能被自家页面 frame）。shell 收到宿主发来的 `render` 消息后，把文档替换成 fence 的 HTML，加上主题变量和内置组件套件（`packages/protocol/src/visualize-kit.ts`），并回报高度与主题变化。宿主侧开关是 `VisualizeContext`（app-root 设为开），读取文件是 `VisualizeReadContext`。skill 由 `plugins/visualize` 插件提供（Claude Code 插件市场安装）。

## 一次浏览器请求怎么走

1. 浏览器连到 Hub 的 WebSocket（`/`，带 token；见 `docs/architecture/protocol.md`）。
2. 每条客户端消息按它的 **Routing class**（`packages/daemon/src/side-routes.ts`）找到目标：`hub`（Hub 自己）、`session`（拥有该 Session ID 的 daemon）、`sessionOrPath`、`path`（按路径归属的 Side）、`terminal`、`named`（按 `side` 字段：`session.list`、`settings.get`、`fs.copy`、`databases.*`）、`explicit`（必须显式给 `side`：Filesystem / HOME Terminal 区域）、`request`（发起请求的那个 Side）或 `fanOut`（`push.focus` / `fs.watch`；`fs.watch` 显式 side 只发该 Side）。`session.list` 按 `side` 拉取单个目标（缺省 / `local` 只取 Hub 本机，Side 只返回该 Side 且 claim / 过滤归属）；`tui.*` 按 `path` / `session` / `sessionOrPath` 转发给拥有会话的 Side；`tui.attach.result` 按特殊回复处理；会话 / 工作台请求显式带 `side`，未知显式 side 报 `unknown_side`、离线报 `side_not_ready`，同路径多 Side 未指定报 `side_conflict`（ADR-0048）。
3. 目标是本机就在 Hub 内处理；是 Side 就经 attach 管道的帧（`ready`/`hb`/`running`/`push`/`message`/`git`/`db`，schema `[2,2]`）转发。Side 的流式事件与 `push` 带来源 Side（`PushPayload.side` 进入通知点击），会话真实身份是 `(side, sessionId)`；`tui.image` / `tui.transcriptMedia` 的媒体 URL 由 Hub 重签并经 Side `media.read { nonce }` 代理字节（浏览器只访问 Hub `/media`）；Databases 的 Data endpoint 由 Hub 监听（endpoint store 中 Side 键为 `side:<encoded sideId>:<sourceKey>`），并经 Side 管道的 `db` 中继帧转发到 Side 上的目标（ADR-0048）。

## 访问方式

- 默认只监听 `127.0.0.1`（loopback）。
- `--lan`：绑 `0.0.0.0`，明文 HTTP；token 在网络上可读；禁用 push 与应用安装，可用系统桌面通知。
- `--tailscale`：预检 Tailscale，`tailscale serve --https=443` 反代到 loopback，打印 HTTPS hostname；Databases 面板按需为 Data source 分配 TCP Data endpoint 时，Daemon 另起 `tailscale serve --tcp=<port> tcp://127.0.0.1:<port>` watcher（ADR-0036）。
- `--hostname`：用已有的 HTTPS 反向代理域名。
- `agent-deck start` 接受同样的 `--tailscale` / `--lan` / `--hostname` 选项并在后台启动；Daemon 只释放自己启动的 `tailscale serve` watcher，不运行 `tailscale serve off`，也不碰预检发现已有的持久化 serve 配置（ADR-0020、ADR-0029）。
- Origin / Host 白名单 = loopback + 配置的 hostnames。

## 不变量（违反了就是 bug）

1. **会话区是真实 TUI 终端**：只渲染 PTY 字节流；不得用时间线/composer/聊天卡片当主视图。
2. **禁止抓屏生成语义**：消息、工具调用、权限卡、Activity 只来自 Transcript 与 Hooks。
3. **PTY + tmux 是唯一的输入与持久化路径**：一个 TUI Session 一个 Attach PTY；tmux 是宿主；Daemon 退出不杀 tmux。
4. **终端尺寸只有一个来源**：Attach PTY 的尺寸；多客户端时最新一次 Resize 胜出；不直接 `resize-window`。
5. **Transcript 只读**：不改写、不删除、不迁移、不重命名 CLI 的 JSONL；外部会话行同样只读。
6. **Hooks 不阻塞 TUI**：有超时；失败/超时/未授权只降级侧栏状态。
7. **有界缓冲与背压**：RingBuffer、输出帧、输入队列都有上限；慢客户端丢分块、靠 Replay 恢复。
8. **终端兼容性**：`TERM=xterm-256color`；CJK/emoji、Nerd Font、鼠标、bracketed paste、alternate screen、scrollback、focus events 都要对。
9. **安全**：token、Origin/Host 校验、hook 仅 loopback 且每会话 token（0600）、路径白名单、参数正确引用、日志脱敏、CSP。
10. **测试边界**：自动化测试不启动真实 CLI；用 fake PTY/tmux 与录制 fixture（E2E 例外）。
11. **平台**：tmux 可用的 Linux / WSL；Windows 原生不支持；macOS 可用。
12. **TUI 是唯一的 Session 形态**：没有 Session kind、SDK 会话、Engine、composer、handoff。
13. **一个 CLI 一种适配器**：UI 和管理层不按 CLI 名字分叉，一律走 `CliAdapter` + 能力表。
14. **Side 隔离与归属（ADR-0048）**：Session 的真实身份是 `(side, sessionId)`（Hub 本机为 `local`）；不同 Side 的会话 / 项目只在各自视图中出现；Side 候选必须通过握手且不能是 Self；未配置候选与离线 / blocked Side 只在 Settings 管理。

对应决策记录在 `docs/adr/`（尤其 0001–0016、0029–0030）。
