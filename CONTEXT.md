# agent-deck 术语表

**agent-deck** 是一个在你自己机器（们）上运行终端 coding agent 会话的浏览器工作台。这里只定义这个项目的领域语言：定义它**是什么**，不写它怎么实现（那在 `docs/architecture/`）。写代码、issue、PR、文档都用这里的词，不用 `_Avoid_` 里列的同义词。

## 运行与拓扑

**Daemon**:
拥有全部 TUI 会话、项目、文件和 git 状态的本地进程，通过 WebSocket 服务浏览器。唯一事实来源。
_Avoid_: server, backend

**Hub**:
浏览器连着的那个 Daemon。它把自己能处理的请求留下，其余的转给拥有该会话、终端或路径的 **Side**。
_Avoid_: main daemon, host daemon

**Side**:
一台机器（WSL 发行版、Docker 容器或 SSH 主机）上的同款 Daemon，由另一个 **Hub** 附着后替它干活，拥有那台机器上的项目、文件、git、终端、TUI Session 与数据库来源。只有 **Configured Side** 且连接就绪时才出现在工作台（ADR-0048）；每台机器只有一个 Hub，没有 Hub 时附着的 Hub 会启动一个。
_Avoid_: remote, node, peer Hub, upstream（也不是侧边栏）

**Configured Side**:
用户在 Settings 中明确安装 / 添加并保存过的 Side。只有 Configured Side 连接就绪时才出现在侧栏 **Side selector**、**Tool view** 页头等正常界面（**Open project** 直接使用侧栏当前选择的 Side）；离线或依赖缺失（缺 tmux / 没有受支持的 CLI）时只在 Settings 显示状态与 Retry。
_Avoid_: saved side, configured machine, manual side

**Side candidate**:
在 Settings 的“添加 Side”中发现并通过 **Side handshake** 的候选机器（WSL 发行版、运行中的 Linux Docker 容器、SSH Host），尚未安装 / 保存，不出现在工作台。
_Avoid_: discovered side, pending side

**Side handshake**:
对 Side candidate 的只读探测：检查连通性（SSH / Docker / WSL）、是否已有运行中的 agent-deck 以及机器指纹；不安装、不启动。握手失败的候选不显示，属于 **Self** 的候选被过滤（见 ADR-0048）。
_Avoid_: probe, ping, health check

**Self**:
与 Hub 是同一机器身份（平台、hostname 与稳定机器标识组成的机器指纹）的候选或 Side 记录。它永远是 **本机（Hub）**，不作为 Side 展示；被识别为 Self 的记录会被清掉（见 ADR-0048）。
_Avoid_: local side, itself

**本机（Hub）**:
Hub 所在的机器及其 Daemon，协议字段值是 `local`。UI 在 Side 列表中统一显示为“Hub”（tooltip / 副标题显示 hostname）；它不是 Side，不计入 Side 数量，不出现在 Settings 的 Side 管理或 Side 发现里。
_Avoid_: local side, host daemon

**SSH host**:
用户 ssh config 里的一个 `Host` 条目，以它的别名出现在 SSH 类型的 **Side candidate / Configured Side** 里；指向 **Self** 的条目会被过滤。
_Avoid_: server, remote, machine

**Host-local browser**:
跑在 Hub 本机、经 loopback 连上 Hub 的浏览器。只有它能拿到 **Tool view** 里整机的 Filesystem 和 **HOME Terminal**；是否 Host-local 由 Hub 从真实连接判定，并带给 Side。
_Avoid_: local browser, same-machine browser

**Remote browser**:
不是 Host-local browser 的浏览器（Tailscale、LAN、另一台机器，或连远程 Hub 的浏览器）。它只能看到每个 Side 允许的根目录。
_Avoid_: external browser, untrusted browser

**Routing class**:
Hub 找到一条客户端消息的去向的方式：`hub`、`session`、`sessionOrPath`、`path`、`terminal`、`named`、`explicit`、`request` 或 `fanOut`。每种消息恰好属于一类，声明在 `packages/daemon/src/side-routes.ts`；按 `side` 字段路由的 `named` 与发给各就绪 Side 的 `fanOut` 见 docs/architecture/protocol.md。
_Avoid_: route type, target kind

**Grace period**:
被附着启动的 Hub 在既没有 Hub 附着、也没有浏览器连接、也没有回合在跑时，还活着的时间（默认 30 分钟，每个 Side 各自算）。用户自己启动的 Hub 永远不会被它关掉。
_Avoid_: timeout, keep-alive

**Claude account**:
Daemon 的 CLI 进程使用的 Claude 凭据：Default（Daemon 的环境）、CLI 登录、或 `claude setup-token` 生成的有名 token。只存在 Hub 本地，在 Settings 或 Project settings 里选；不会自动复制到 **Side**，Side Session 使用 Side 自己的 CLI 登录 / 环境（ADR-0048）。
_Avoid_: profile, user

**External provider**:
外部工具（AI Toolbox、CC Switch 等）写进 CLI 自己配置文件的 provider：Claude 看 `<claudeDir>/settings.json` 的 `env.ANTHROPIC_BASE_URL`，Codex 看 `<codexHome>/config.toml` 的 `model_provider` → `[model_providers.<id>]` 的 `base_url`。存在时 agent-deck 的账号设置让位（不注入账号 token、账号选择器禁用，ADR-0043）。只看 user 级文件，每次现读磁盘；Pi 不算。与 **Provider apply**（用户显式写入配置）区分。
_Avoid_: custom provider, third-party provider, gateway

**Provider profile**:
外部工具（如 CC Switch）为某个 CLI 保存的一套 provider 配置（base URL、凭据、模型映射等）。agent-deck 只读取用户选中的 profile 文件，不存储、不编辑它。
_Avoid_: provider preset, provider config, gateway

**Provider apply**:
用户显式把一份 **Provider profile** 合并写入目标 Daemon 主机上的某个 CLI user 级配置并保留无关配置；不创建、不保存、不编辑 provider 本身，也不自动重启运行中的 Session。它按用户选择写入配置，与 **External provider** 的检测与让位是两件事（ADR-0049）。
_Avoid_: provider sync, provider import, hub cli

**Label**:
用户给 Project 或 Side 选的名字和图标，存在 Daemon settings 里、所有浏览器共享。只替换 UI 里的文件夹名或机器名，不换查找用的路径。
_Avoid_: alias, nickname

**Client command**:
`agent-deck <command>`（`status`、`open`、`sessions`、`projects`、`addon dev`、`update` 等）——在终端里问运行中的 Daemon 一句就退出。它从不启动 Daemon，也不创建 token；通过 config 目录里的 `daemon.json` 找到 Daemon（`update` 在没有 Daemon 时直接安装到版本目录）。
_Avoid_: CLI session, remote control

**Lifecycle command**:
管理本机 Daemon 进程生命周期的 `agent-deck start|stop|restart`。`start` 用 detached Launcher 在后台启动 Daemon（日志写 `daemon.log`），`stop` 请求运行中的 Daemon 统一优雅停机，`restart` 让 Launcher 重新拉起它（未运行时等同 `start`；systemd 管理的 Daemon 改用 `systemctl`）；与只问运行中 Daemon 一句的 **Client command** 区分。
_Avoid_: service command, daemon control, server control

**Bootstrap command**:
管理本机启动链（Windows + WSL）的 `agent-deck bootstrap install|status|uninstall`：按 `<configDir>/bootstrap.json`（**Bootstrap config**，期望状态）reconcile systemd 用户/系统单元、linger 与 Windows 登录计划任务，探测各组件健康；不创建 token、不启动 Daemon、不做更新检查（ADR-0043）。
_Avoid_: autostart command, init command, startup daemon

## 会话与 CLI

**CLI**:
一个会话所运行的交互式命令行 agent：**Claude Code CLI**（`claude`）、**Codex CLI**（`codex`）或 **Pi CLI**（`pi`）。创建时固定，会话中途不换 CLI。
_Avoid_: engine, agent, harness

**Session**:
一个 CLI 在一个工作目录里的一次对话。要么是 **TUI Session**（由 agent-deck 拥有、有记录），要么是 **External terminal conversation**（只有 Transcript）。它的 CLI 创建时固定，该 CLI 的 transcript 是它持久的历史。
_Avoid_: chat, conversation, thread

**TUI Session**:
由拥有它的 Daemon（**Hub** 或 **Side**）在 tmux 里运行、通过浏览器驱动的 Session：一个 Attach PTY 负责输入和尺寸，`pipe-pane` 负责输出，浏览器用终端渲染它；Transcript + hooks 是只读语义旁路。TUI Session 是唯一的 Session 形态。Side 上运行 TUI Session 要求该机器有 tmux 与受支持的 CLI（ADR-0048）。
_Avoid_: SDK session, composer session, TUI mode

**External terminal conversation**:
没有 TUI 记录、只有 Transcript 的会话（包括用户在终端里自己开的 `claude`、`codex`、`pi`）。只读列出：能看 transcript 和图片；被外部 CLI 持有时只读；没有 CLI 占着它时可用 Resume 收编成 TUI Session；Delete 从列表隐藏且不可恢复，直到 CLI 自己清理 transcript（ADR-0034）。
_Avoid_: external TUI, orphan session

**Missing-cwd Session**:
cwd 已经不存在（仍在允许的根目录之内）的 Session：TUI Session 或 External terminal conversation。它不会单独成为 Project：路径在某个已打开 Project 的 `<project>/.claude/worktrees/<name>` 下时，归为该 Project 的 **Missing worktree** 行下的会话；认不出原 Project 的（例如 Project 目录本身也被删了，或 worktree 建在仓库外）保持独立的兜底分组。在侧栏里默认隐藏；侧栏选项里的 `Show missing sessions` 勾选后会与正常会话一起显示（默认不勾选），`@status=missing` 过滤器只显示它们。见 ADR-0040。
_Avoid_: missing session, orphan session, ghost session

**Driver**:
此刻正在跑某个 Session 的那个 CLI 进程（在 tmux 里，或在用户自己的终端里）。一个 Session 同时至多一个 live Driver。
_Avoid_: mode, renderer, view

**CLI adapter**:
一个 CLI 在 `CliAdapter` 后面的实现：找二进制、版本检查、启动/恢复命令、hooks、transcript 读取、占用检测、图片附件、能力表。缺某 CLI 的二进制只影响该 CLI 的会话创建。
_Avoid_: engine, driver adapter

**Default CLI**:
新 TUI Session 没指定 CLI 时用哪个，由拥有该会话的 Daemon 解析：Project 的 `cli` 覆盖 → 全局 `sessions.defaultCli` → `claude`。设置里有 "Default CLI"，Project settings 有 "Session CLI" 覆盖。
_Avoid_: default agent, default engine

**Transcript**:
CLI 自己写的 JSONL 历史（Claude 在 `~/.claude/projects/<cwd>/<id>.jsonl`，Codex 在 `$CODEX_HOME/sessions/…`，Pi 在 Pi 的 agent 目录的 `sessions/…`）。在 agent-deck 里只读：不重命名、不删除、不改写。
_Avoid_: history file, log

**Turn**:
一次用户输入 + CLI 在回到空闲前做的工作；hooks 和 transcript 条目按 Turn 分组。
_Avoid_: exchange, round

**Subagent run**:
一个回合里父会话发起的一次 Agent/Task 调用：有自己的时间线，存在父会话的 transcript 里，Transcript 面板渲染成 run 卡。
_Avoid_: child session, subtask

**Part**:
只读的规范化 transcript 模型中的一个单元（`assistant_text`、`tool_call`、`permission_request` 等）。UI 只渲染 Part。
_Avoid_: block, chunk

**Tool card**:
Transcript 面板里把一次 `tool_call` 和它的 `tool_result` 按 `toolUseId` 合并起来的卡片。

**Permission request**:
CLI 向用户要一次工具授权的事件。在 Transcript / 通知里只读显示；真正的回答在 TUI 里点。
_Avoid_: approval prompt

**Permission mode**:
Claude Code CLI 的工具授权模式（default、acceptEdits、plan、auto、bypass）。它属于 CLI，在 TUI 里切换；Daemon 没有权限模式设置。
_Avoid_: approval mode, auto-approve

**Activity**:
会话当前处于什么状态的汇总信号（running、needs_input、idle、exited），加上是否 attached。

**Needs input**:
会话在等用户（权限请求、提问或到了提示符）。是本应用最需要引起注意的状态。

**Hook Event**:
CLI 通过 hook 报上来的一个事件（工具开始/结束、回合结束、权限请求等）。尽力而为：hook 失败就降级，不阻塞 TUI。

**Shell Terminal**:
属于 Project（或某台机器的 HOME）的普通 shell 终端，用 xterm + node-pty 跑，不是 TUI Session。
_Avoid_: bash panel

**Interactive Command**:
`agent-deck` 交互式命令，比如登录 CLI、设置向导；在终端面板里跑，结束即消失。
_Avoid_: wizard step

**HOME**:
Side 上运行 Daemon 的进程用户的 home 目录（`$HOME`）。它是该 Side 的 Filesystem 与 **HOME Terminal** 的起始目录；不是 Project 根，也不是 TUI Session 的工作目录。

## 项目与 Git

**Project**:
用户添加进应用的一个工作目录（在允许的根目录之下）。
_Avoid_: workspace, folder

**Project settings**:
存在 Daemon settings 里的单项目覆盖（CLI、账户、commit message 模型、History、Jira 等），不写进仓库。
_Avoid_: repo config

**Repository**:
Project 目录里的一个 git 仓库。一个 Project 可以包含多个（含嵌套仓库）。
_Avoid_: repo root

**Worktree**:
同一个仓库的第二个工作目录（git worktree），建在 `<repo>/.claude/worktrees/<name>`。
_Avoid_: checkout

**Missing worktree**:
某个已打开 Project 的 `<project>/.claude/worktrees/<name>` 目录已被删除、但仍挂着 **Missing-cwd Session** 的灰显行（行名用目录名）。由 `session.list` 的 `worktrees` 里一条 `missing: true`（`main: false`、无 branch）的行表示；不提供 New session、删除 worktree 或 Clean up 操作，也不进入 Clean up 候选和 new-session 可选目录；会话全部消失或原 Project 从列表移除时随之消失。在侧栏里默认隐藏；侧栏选项 `Show missing sessions` 或 `@status=missing` 过滤器显示。见 ADR-0040。
_Avoid_: orphan worktree, deleted worktree, ghost worktree

**Nested repository**:
位于另一个仓库目录之内、自己也是 git 仓库的目录。

**Selected repository**:
面板当前作用在那个仓库上（一个 Project 里有多个仓库时）。

**Branch source**:
新建 worktree 时的起点：某个分支、某个提交，或当前 HEAD。

**Created branch**:
agent-deck 为新建 worktree 创建的分支，在 git config 里打标（`branch.<name>.agentDeckCreated = true`）；删 worktree 时一并删掉。其它分支默认留下。
_Avoid_: owned branch, temp branch

**Conflict banner**:
Changes 标签页顶部、仓库有未完成的 merge/rebase/cherry-pick/revert/am 或有未合并文件时的提示条；列出冲突文件并给 Continue 和 Abort。
_Avoid_: merge bar, conflict panel

**Rollback**:
把一个文件或一个 hunk 的未提交改动退回 HEAD（新增的文件被删除）。
_Avoid_: revert, discard, reset

**Smart checkout**:
切换分支时本地改动会冲突的处理：stash 跟踪的改动、切换、再重新应用（不保留 staged 状态）。
_Avoid_: autostash

**Branch switcher**:
顶部/侧边的分支选择器：切分支、建分支、fetch、pull（fast-forward，分支分叉时可选 Rebase onto upstream / Merge upstream）、push、merge、rebase、stash。

**Pull request entry**:
Git 面板的分支菜单里打开托管平台创建 PR / MR 页面的入口；请求本身在托管平台页面上创建，描述用项目 `.github/pull_request_template.md`（没有则用设置里的默认模板）预填。

**Jira ticket**:
项目管理里关联的一个 Jira 条目（设置里配 Jira 后出现）。

**Local history**:
agent-deck 自己维护的、文件被覆盖前的内容快照，存在 config 目录，不依赖 git。
_Avoid_: backups, snapshots

**Timeline**:
Files 面板里的一条时间线：Local history 与 git 提交合在一起看。

**Spec**:
一次工作的规格文档，由 skill 产出，按 Project 的 issue tracker 存储：GitHub tracker 下是带 `/to-spec` 正文模板（`## Problem Statement`、`## Solution`、`## User Stories` 三个二级标题）的 GitHub issue；本地 tracker 或未配置 tracker 时是 `.scratch/<slug>/spec.md`。UI 面板显示为 Spec。
_Avoid_: plan

**Ticket**:
Spec 拆出来的一条工作项，放在 `.scratch/<slug>/issues/NN-slug.md`，或 GitHub Issues（取决于 Project 的 issue tracker）。
_Avoid_: task, issue（在指内部票据时）

**Artifact**:
`.scratch/**/*.html` 的本地预览页面，经 `fs.htmlPreview` 打开。

## 工作流

**Workflow action**:
Work pane 里由用户触发的一个 skill 动作：选定 CLI 与调用句，对某个目标（Spec、Ticket 或无目标的 Grilling）发起一次 **Workflow run**；目标已有活跃 run 时打开那个 Session。内置 mattpocock 动作 `grill-with-docs`、`to-spec`、`to-tickets`、`implement-spec`、`implement`：`grill-with-docs` 固定 Claude，`to-spec` 跟随所在 Session，`to-tickets` 默认 Claude，`implement-spec` / `implement` 默认 Pi，可按动作覆盖 CLI（全局默认 + Project 覆盖）。动作只调用已安装的 skill，不重新实现流程；动作目录是数据（目标、CLI、预期产物、提示词模板），各 CLI 的 skill 调用前缀来自适配器能力表，可用性由共享纯函数计算；无 `code-review` / `review` 动作。
_Avoid_: skill button, job, task, step

**Workflow run**:
由 **Workflow action** 发起并被 Daemon 监控的 TUI Session，绑定目标（Spec、Ticket 或无目标）。元数据保存在 Session 记录上，状态由 Session 状态与 Work 列表派生，不解析 Transcript。有预期产物的 run（`to-spec` → 新 Spec；`to-tickets` → 该 Spec 名下的 Ticket）在产物未出现且 Session 为 `needs_input` 或 `idle` 时是**暂停**的，Work pane 显示进入会话的入口；产物出现即完成，但不自动关闭 Session；Session 在产物出现前退出时显示已退出，并提供重启旧 Session（调用现有 `tui.restart`）与打开会话的入口。`implement-spec` / `implement` 不判产物，状态跟随 Session，run 行保留到 Session 删除；只要目标已存在这两个动作的 run Session（含已退出），再次点击该动作只打开那个已有 Session，绝不新建也不发送提示词（恢复已退出 Session 走 run 行显式的「重启」`tui.restart`）。同一 Spec 或 Ticket 同时至多一个活跃 run（不限动作）；Grilling 不占 Spec 目标，可多个并行。Grill 启动的 run 在同一 Session 里连续提供 `to-spec` 和 `to-tickets`（Matt 主流程步骤 1–3 不中断上下文）；open Spec 的 `to-tickets` 在存在同链活跃 run 时复用该 Session 发送 `/to-tickets <ref>` 在当前 `/to-spec` 会话继续（会话忙碌或已发起时只打开、不重复发送），否则新起 Session。
_Avoid_: job, task, workflow instance, pipeline

**Grilling**:
mattpocock 主流程的起点（`/grill-with-docs` = `/grilling` + `/domain-modeling`）。Work pane 页头的 `Grill` 动作输入主题后创建 Claude Session 并发送 `/grill-with-docs <topic>`；它是无目标的 **Workflow run**。讨论结束由用户点 `发布纪要`，向同一 Session 发送固定提示词，把讨论决策纪要与本次改动/新增的 ADR、CONTEXT 要点写入 `.scratch/<slug>/grilling.html`（单文件覆盖、带更新时间），作为 **Artifact** 出现在 Work → Artifacts。slug 由主题生成 kebab-case，非 ASCII 主题回退为 `grill-YYYYMMDD`。`发布纪要` 只在链开始前（尚未开始 `to-spec`）提供与接受；链进入 `to-spec` / `to-tickets` 后隐藏并拒绝，避免覆盖链的预期产物与基线。
_Avoid_: interview, grill session

**Handoff**:
把**源会话**（写交接的现有 TUI Session）的对话通过 `handoff` skill 压缩成一份可移植的 **Handoff 文档**，再交由**接收会话**（新建或指定的已存在 TUI Session）读取并继续工作的会话级动作。它不是 Session 的一种形态，也不是 Work pane 的 **Workflow action / Workflow run**，不占用任何 Spec / Ticket 目标锁，也不要求幂等（同一源会话可对不同或同一接收会话反复发起）。每次发起生成新的 Handoff 文档；已存在的接收会话先压缩上下文再读取文档，新建接收会话直接读取。
_Avoid_: handoff session, workflow handoff, compact session

**Handoff 文档**:
由 **Handoff** 产出、供**接收会话**读取的交接 Markdown 文件（含下个会话的建议 skills 与上下文指针，不重复已有产物、脱敏），存放在源会话目录的 `.scratch/handoff/` 下且不纳入 git 管理。它是普通文件，不是 **Artifact**、**Spec** 或 **Ticket**。
_Avoid_: handoff artifact, summary note

## 界面

**Session tab**:
顶部 tab 条里的一个 **Session**。顶部只显示 Session tab 和 **New session tab**，平铺、无分组、无 pin、无自动排序，顺序可手动拖拽。
_Avoid_: top tab, project tab

**New session tab**:
顶部 tab 条里创建 Session 的入口；创建后由新 **Session tab** 取代。

**Main area**:
顶部 **Session tab** 条和它下面的区域：只显示一个 **Session**，或两个 **Session** 的 **Split view**；不显示 **Pane**、文件或 **Tool view**。

**Current session**:
当前激活 **Session tab** 的 Session。**Side panel**、**Bottom panel** 和 **Pane sheet** 里的 pane 跟着它（以及它所属的 Side）；**Tool view** 激活时工作台卸载，没有 current session。

**Side panel**:
固定在右侧的 pane 区，默认收起。只显示固定归属的 **Pane**（**Files tab**、**Git pane**、**Work pane**、addon pane），不能与 bottom panel / **Main area** 互移。头部左侧是 Pane 标签行，右侧只有 `Terminal` 与 `Database` 两个图标开关（把对应 tab 挂到 Bottom panel；当前正显示对应 Pane 时再点只关闭该 tab）；没有统一刷新按钮，每个 Pane 自带刷新。
_Avoid_: dock, right sidebar

**Bottom panel**:
固定在底部的 pane 区，默认收起；放 **Shell Terminal** 与 **Project Databases** 两个独立的 **Pane** tab，一次显示一个。**Side panel** 头部的 `Terminal` / `Database` 图标把对应 tab 挂到 dock（dock 已打开则追加，未打开则打开），当前显示的 tab 再点一次只关闭该 tab、不影响另一个；关闭 dock 中最后一个 tab 时整个 dock 收起（按下态表示当前显示的 Pane）。打开的 tab 集合与开合按浏览器记住。
_Avoid_: dock, terminal dock

**Project Databases**:
工作台 **Bottom panel** 里的 **Pane**，只显示当前 **Session** 所属的 **本机（Hub）** 或 **Side** 上当前 **Project** 的 Project 类 **Data source**（不列 Machine，也不混入其它 Project）；跟随 Session / Project 及其 Side 切换，首次打开扫描，之后靠自己的 Refresh。与 **Tool view** 里的 Databases 区域无关。
_Avoid_: sidebar databases, databases tab

**Pane sheet**:
宽屏以下（`lg` 以下）从会话头部打开的整屏面板层，顶部是 pane 标签行；它展示与 side panel / bottom panel 相同的 **Pane**（含 Shell Terminal、Project Databases 和 addon pane），不把 **Main area** 换成 pane。
_Avoid_: narrow pane tabs, mobile pane switcher

**Tools**:
工作台里打开 **Tool view** 的唯一入口：标题栏一个图标、手机抽屉一个图标、命令面板一条 “Open tools” 命令。入口始终可点。
_Avoid_: tools tab, tool launcher

**Tool view**:
整页显示的统一工具页面（`/tools`），从 **Tools** 入口打开；内部同时包含三块区域：Filesystem（主区域，始终显示）、**HOME Terminal**（底部 dock）、Databases（右侧面板，只显示 Machine 类 **Data source**，不显示 Projects，ADR-0047）。它不是 tab、不是 **Pane**、也不在 **Main area**；打开时工作台卸载（会话继续在 tmux / Daemon 里跑），返回恢复。Filesystem、HOME Terminal 与 Databases（Machine 来源）共用一个页面级 **Side selector**；选项为 **本机（Hub）** 与就绪的 **Configured Side**，选 Side 时 Databases 显示该 Side 的 Machine 来源，选 **本机（Hub）** 时仍只做 Hub 本机；Project 类来源归工作台的 **Project Databases**、与这里无关（ADR-0047、ADR-0048）。HOME Terminal dock 与 Databases 面板默认收起、按浏览器记住开合与尺寸；Databases 首次展开时扫描；窄屏（`lg` 以下）由页头开关以整屏面板打开。旧 `/tools/filesystem`、`/tools/home-terminal`、`/tools/databases` 重定向到 `/tools` 并触发对应区域。
_Avoid_: Filesystem tab, HOME Terminal tab, Databases tab, standalone pane, global page, Tools page

**Side selector**:
侧栏顶部与 **Tool view** 页头共用同一个 Side 列表组件：选项为扁平的 **本机（Hub）** 与就绪的 **Configured Side**（本机显示为“Hub”，只是普通第一项，不单独分组；tooltip / 副标题带 hostname）；只展示可选目标，不提供 Manage Sides 入口（管理统一走 Settings › Sides）。**Open project** 不单独选择 Side，直接使用侧栏当前选择的 Side。侧栏的会话列表与项目列表只显示所选 **本机（Hub）** 或 **Side**，不做跨 Side 合并；默认本机，按浏览器记住上次选择（ADR-0048）。
_Avoid_: machine switcher, side filter, side picker

**HOME Terminal**:
Side 的 HOME 下的 shell 终端，显示在 **Tool view** 的底部 dock（界面标题 “Terminal”）；shell 归 Daemon 内存，不进入 Session 的 **Shell Terminal** pane。

**Turn navigator**:
Transcript 模式右侧的纵向导航条：每个 Turn 的起点（用户提问）一个刻度，悬停/聚焦显示该 Turn 的提问与回答摘要，点击跳到该 Turn；`md` 以下改为 Transcript 右下角按钮打开底部抽屉列表（每行显示提问与回答摘要，点按跳转）。

**Pane**:
side panel 或 bottom panel 里的一个面板（Files tab、Git pane、Work pane、Shell Terminal、Project Databases、addon pane 等）；宽屏以下在 **Pane sheet** 里显示。每个 pane 有固定归属，不能移到其他区域。
_Avoid_: dock pane

**Owner session**:
某个 pane 所属的会话（或 Project 目录）。

**Pane identity**:
"已经开着"按什么比较：Files、Git、Work、Shell Terminal、Project Databases 按 owner 的目录，addon pane 按 owner session 和视图。

**Workspace layout**:
一个浏览器窗口的 **Session tab**、顺序、**Split view**、关闭栈和激活 tab，以及它们之间的规则；顺序可手动拖拽。

**Split view**:
**Main area** 里并排或上下两个 **Session** 的分屏；pane 不参与分屏。

**Files tab**:
side panel 里的 pane，只显示文件列表：顶部是一行过滤框与收起 / 定位 / 刷新按钮（没有 `Files` 标题和折叠开关），下面是文件树（过滤、git 标记、上下文菜单）和当前文件的 Timeline，根是 owner 的目录；点击文件在 **File dialog** 中打开并渲染，不在 pane 内嵌编辑器标签；文件不再作为 **Main area** 的独立标签打开。

**Git pane**:
**Side panel** 里的 **Pane**（标签固定 `git`，不显示改动数量），合并 **Current changes** 与提交历史：顶部共享仓库、分支 / 同步与筛选工具栏；历史列只有提交列表（默认 6 条提交的高度），没有单独的 Current changes 行；详情区统一用文件列表 + diff 布局（提交条目只读，Current changes 可提交与 Rollback）；侧栏内紧凑布局把模式下拉、可点击的改动摘要和筛选放在一行，CommitBox 在底部，Expand all / 上一 / 下一个文件 / unified-split 切换只在 `Maximize2` 弹窗里；点击改动摘要回到 Current changes；提交详情在侧栏内隐藏提交信息（Pop out 后显示），用文件数前的回退按钮返回 Current changes；每次打开默认落在 Current changes。
_Avoid_: Changes pane, Changes tab, Graph pane, Git graph pane

**Current changes**:
**Git pane** 里当前未提交改动的视图（默认选中）：Uncommitted（工作区对 HEAD）或 Branch（工作区对某个分支）两种模式；保留提交框、勾选、Rollback、冲突条与 Resolve；摘要文本（`N files +A -D`）可点击切回。
_Avoid_: review panel

**Work pane**:
**Side panel** 里的 **Pane**（标签 `work`），合并 **Spec**、**Ticket** 与 **Artifact**：默认 `Specs & Tickets` 视图按 Spec→Ticket 父子分组（本地 `.scratch` 按 feature slug；GitHub 只认 sub-issue、`Part of #N`、wayfinder map 等明确关系，未关联单独分组），默认只显示 open，`Open | Closed | All` 可切换；Ticket 行只留 id、标题、状态徽标与 blocker 标记，点击打开详情弹窗；页头的「关系图」按钮打开全尺寸弹窗，画父子连线与 Ticket blocker 依赖；`Artifacts` 是第二个视图，不提供单独命令。页头还有 `Grill` 动作；open Spec / Ticket 的行菜单与详情弹窗提供 **Workflow action**，对应 **Workflow run** 的状态行（含暂停/已退出时的进入会话入口，以及已退出时的重启入口）显示在 Spec 分组或页头活动区。
_Avoid_: Spec pane, Tickets pane, Artifacts pane, Artifacts tab

**Editor state**:
编辑器里的打开文件、光标/滚动位置与草稿状态。

**Open in app**:
用外部应用打开文件或文件夹的入口，菜单里显示为 "Open in <应用名>"。Host-local browser 让 Daemon 在它所在的机器上打开（Reveal、默认应用、自定义命令、编辑器；WSL Side 经宿主 Windows 互操作，SSH Side 由 Hub 编辑器经 SSH 远程打开）；Remote browser 只显示有远程 URI 的 VS Code / Cursor / OpenIDEA，在浏览器所在设备用 URI scheme 经 Remote-SSH 打开，不触发 Daemon 宿主或 Side 的应用；Android 不显示。Winc 有 SSH 远程 CLI 但没有远程 URI，只在 Host-local browser 出现。见 ADR-0032、ADR-0038。
_Avoid_: external editor、外部编辑器（口语除外）；不要与 UI 里指应用内文件弹窗编辑器的 "Open in file dialog" 混用

**File dialog**:
点击 Files tab 的列表项、文件链接或 Read 卡片时弹出的模态渲染层，使用共享 **Editor state**：顶部文件标签和当前文件的编辑/预览（源码 / 预览 / 分屏、Save、Annotate、媒体与 Add to chat）；不显示文件树，关闭后焦点回到打开它的元素。

**In-app notification**:
应用内的通知卡片（权限请求、回合结束、会话需要你等）。

**Signal only**:
只做提醒、不带操作按钮的通知。

**Guided tour**:
首次使用的引导：遮罩页面 + 聚光灯 + 带 Back/Next/Skip 的弹框，两章（Basics、Your session）。每个浏览器各自记状态，可从 Settings 或命令面板重开。
_Avoid_: onboarding, walkthrough, wizard

**View cache**:
浏览器 IndexedDB 里缓存的最近 Hub 本机会话列表（和只读视图），只为了首屏先画出来；永远不是事实来源。Side 的列表不进入缓存，离线时正常界面不展示缓存会话。
_Avoid_: offline mode, local history

**Data source**:
一个被发现的数据库或消息服务：kind、地址、端口和读取到的凭据来源，不是持久化的连接对象。来源分 Machine（运行该 Daemon 的机器上的宿主服务与 Docker 容器）和 Project（该 Project 目录里的 compose、`.env` 等配置）；**本机（Hub）** 与 **Side** 各自发现自己的来源；凭据归 DBX 所有，agent-deck 不落盘保存。
_Avoid_: database connection, service connection, DB connection

**Data endpoint**:
Hub 为某个 Data source 暴露的稳定入口：固定端口在 Hub 的 loopback / tailnet 上监听，relay 每次新连接时按当前状态转发到该 source 的实际端口（Side 上的 source 经 Side 管道转发，ADR-0048）。按需分配，端口绝不复用给别的 source；Remove Side 会清掉该 Side 的映射并退休端口。
_Avoid_: DB endpoint, service endpoint, port mapping

**Open in DBX**:
把 Data source 交给客户端设备上的 DBX 的入口：浏览器在客户端设备用 `dbx://` 深链打开 DBX，DBX 经 Tailscale 连接 Data endpoint。只面向桌面版 DBX，移动端不提供；与文件/文件夹的 Open in app 分开。
_Avoid_: Open DB, Connect DB

## 配置与扩展

**Config scope**:
MCP server 或 plugin 设置存在哪：local（本项目、仅自己）、user（所有项目）、project（仓库里共享）。Claude Code 自己的术语；Pi 只有 user/project 两档。
_Avoid_: permission rule scope

**Skill state**:
Claude 能看到多少 skill：On、Name only、User only、Off（Claude Code 的 `skillOverrides` 值）。

**Plugin**:
一个 Claude Code 插件（`name@marketplace`）：命令、skill、agent、hook 和 MCP server 打成一个包，按 config scope 安装启用。Pi 则从本地路径 / npm / git 装包。
_Avoid_: extension, addon

**Addon**:
跑在浏览器里的 agent-deck 定制：主题、面板、slash command、消息/代码块渲染器等等。由 Hub 的拥有者从 git 或本地目录安装并批准能力，对所有连上来的浏览器生效；它只能通过自己声明的能力做事，不能自己提交 prompt。addon pane 的桥接上下文带当前会话的 Side 与 cwd；addon 只安装在 Hub，不在 Side 上单独安装（ADR-0048）。
_Avoid_: plugin, extension, mod, UI mod

**Claude Code mod**:
带 hooks 模块、钩在 Claude Code 自己界面上的 Claude Code 插件。它在这里已不适用（hooks 只能当旁路）。
_Avoid_: mod, addon

**Marketplace**:
Claude Code CLI 认识的一个插件目录（GitHub 仓库、git/URL 源、本地目录或文件、npm 包）。
_Avoid_: plugin store, registry
