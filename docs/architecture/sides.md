# Side 与多机

> 状态：本文档已按 [ADR-0046](../adr/0046-side-full-support-and-discovery.md)（accepted，待实现）更新目标设计；其中握手发现、Self 过滤、Side 会话、按 Side 隔离、数据库中继等新行为尚未落地，当前代码仍以旧行为为准。

## 概念

- **Hub**：浏览器连着的那个 Daemon。
- **Side**：另一台机器（WSL 发行版、Docker 容器、SSH 主机）上的同款 Daemon，由 Hub 附着后替它干活，拥有那台机器上的项目、文件、git、终端、TUI Session 与数据库来源。
- **本机（Hub）**：Hub 所在机器及其 Daemon，协议字段值是 `local`。UI 显示为“本机”（需要时“本机（Hub）”），不是 Side，不计入 Side 数量、不进入 Settings 的 Side 管理或 Side 发现。
- **Configured Side**：用户在 Settings 中安装 / 添加并保存过的 Side；只有它连接就绪时才出现在侧栏 Side 选择器、Open Project、Tool view 等正常界面。
- **Side candidate**：Settings 的“添加 Side”中发现并通过握手的机器，尚未安装 / 保存，只出现在 Settings。
- **Self**：与 Hub 同一机器身份（机器指纹）的候选或已保存 Side；永远是本机，不作为 Side 展示。
- **Side 种类**（`packages/daemon/src/side-kinds.ts`）：
  - **WSL**：Windows 上用 `wsl.exe -l -q` 发现发行版；
  - **Docker**：用 `docker ps` 发现运行中的 Linux 容器；
  - **SSH**：列用户 ssh config 里的 `Host`（`AGENT_DECK_SSH_CONFIG` 可覆盖）。

## 发现、握手与 Self 过滤

- **正常界面只显示 Configured Side 且连接就绪的 Side**。未安装的候选只在 Settings › Sides 的“添加 Side”里出现；已保存但离线 / blocked 的 Side 只在 Settings 显示状态与 Retry / Update。未保存的旧自动发现候选升级后从正常界面消失。
- **Settings 是唯一的发现入口**：
  - 打开“添加 Side”时发现候选：WSL 发行版（仅 Windows Hub）、运行中的 Linux Docker 容器、ssh config 的 Host（解析 `Include`），并提供现有 `ssh.add` 手动添加 SSH Host 的入口；
  - 打开时探测一次 + 手动 Refresh；**不在后台周期性探测未安装候选**；
  - 对每个候选做只读 **Side handshake**：先检查连通性（SSH BatchMode 登录 / `docker exec` / `wsl` 可执行），再用类似 `HUB_PROBE` 的方式探测该机器是否已有 agent-deck（`daemon.json`、pid 存活、attach socket）并取回机器指纹；握手不安装、不启动任何东西；握手失败的候选不显示。
- **Self 按机器身份判定**：机器指纹由平台、hostname 与稳定机器标识（Linux `/etc/machine-id`、Windows MachineGuid 等，传输时做不可逆摘要）组成，与 Hub 自身比较；相同即 Self。Self 不出现在候选、Settings 或正常 Side 选择器里；已有 saved 记录若被识别为 Self 一并清除。
- **候选去重**：握手得到相同机器指纹的多个 SSH 别名 / 容器候选在 Settings 里合并为一项（保留可切换的别名）。
- **添加/移除**：
  - 选中可达候选后运行 `side.check`；**缺少 tmux 或没有任何受支持的 CLI（claude / codex / pi）时 blocked，不能添加**；只缺某个 CLI 时只阻止用该 CLI 新建 / 恢复会话。不自动安装 tmux 或 CLI。
  - 通过后安装 / 启动并保存为 Configured Side；失败显示原因与 Retry。
  - Settings 可以 **Remove Side**：清除 Hub 的 saved / attached / 运行时连接与缓存，不停止、不删除远端 daemon、会话、项目或数据；Hub 上的标签与项目 overrides 保留，重新添加后恢复。
- 现有 `saved` / `attached` 记录升级后保留为 Configured Side；已保存但当前缺 tmux / 无受支持 CLI 的 Side 留在 Settings 显示 blocked + 原因，不进入正常界面、不自动启动，补齐依赖后 Retry 恢复。

## 附着的建立

1. 打开添加面板的握手 / 启动流程用 `wsl.exe` / `docker exec` / `ssh` 在该机器上跑探活脚本（`hub-probe.ts`）：读 Side 上的 `<configDir>/daemon.json`，确认 pid 活着、attach socket 存在；输出 `AGENT_DECK_CHECK hub=<daemon.json 的 base64>`。
2. **已经有 Hub**：用 `agent-deck side --attach` 把 stdio 桥到那个 Hub 的 attach socket（`side-attach.ts`）。
3. **没有 Hub**：装一份当前版本到 Side，然后以 `--no-open --port 0` 分离启动（`AGENT_DECK_STARTED_BY=attach`）。SSH 上这台 Hub 是否随 attach 启动由用户选择（"Start with Agent Deck"）；WSL / Docker 保存后自动。
4. 连上后先交换帧：`ready`（`{schema, version, build, startedBy, machine}`）、`hb` 心跳、`running`、`push`、`message`、`git`。ADR-0046 起帧 schema 为 `[2,2]`，不兼容旧 Side（旧 Side 在 Settings 提示需要更新，沿用现有 `side.updateRemote` / 更新流程后重新附着）；不重叠即版本不匹配（`remoteOlder` → 可 `side.updateRemote` 让 Side 更新）。
5. **已保存 Side 的生命周期**保留现有机制：Hub 启动时按上次附着记录 / “Start with Agent Deck”自动启动并附着，心跳、断线重连与已保存 Docker Side 的容器重新运行轮询照旧；这些只作用于已保存 Side。

## attach socket 与信任

- 每台 POSIX Hub 都在 `<configDir>/attach.sock` 接受同用户的附着的 Hub（拿不到 `<configDir>` 时退到 `$XDG_RUNTIME_DIR/agent-deck-attach.sock` 或 `/tmp/agent-deck-<uid>/attach.sock`）；socket 权限 0600。
- attach 管道上的每台 Side 是**不可信输入**：帧逐行校验，未知帧丢弃并记日志。
- Side 的安装位置：`$HOME/.local/share/agent-deck/side`；bundle 缓存 `$XDG_CACHE_HOME/agent-deck/side`。Docker 的 Node 二进制在用户电脑上下载并按 checksum 校验后拷进容器（见 `THIRD_PARTY_NOTICES.md`）；装不上 bundle 时退回 npm tarball。
- 被附着启动的 Hub 在没 Hub 附着、没浏览器连接、没回合在跑时 30 分钟后退出（**Grace period**，`SIDE_GRACE_MINUTES`）；用户自己启动的 Hub 不会。用户在本机自己启动一个 Hub 时，先前被附着启动的那个会**退休**（`ctl/retire.ts`）。

## 请求路由与按 Side 拉取

- **`session.list` 按节点拉取，不再 fanOut 合并**：`session.list { side? }` 缺省或 `"local"` 只返回 Hub 本机列表（结构、排序、delta / version 与本机原有行为一致）；`side: <sideId>` 路由转发给该 Side，只返回该节点的会话、项目、worktree、recent、origins 等。Hub 收到 Side 的列表回复后把 Session ID 登记到 `sessionSide`（本地 ID 优先；多 Side 声称同一未认领 ID 记为 contested，沿用现有 claim / clash 规则）。
- **轻量管理消息**：`side.list`（`hub` 路由）返回已配置 Side 的状态列表供侧栏 Side 选择器和 Settings 使用；候选发现 / 握手只在 Settings 触发。`session.list` 回复不再携带全量 `sides` / `docker` / `ssh` 发现字段。
- **会话 / 工作台请求显式携带 `side`**：forwardable 路由类优先认显式 `side`；`cwdSides` / `pathSide` 仅作旧请求兼容兜底。会话真实身份是 `(side, sessionId)`，用户可见 UUID 不变。
- **TUI 会话路由**：`tui.create` → `path`；按 sessionId 的 `tui.attach/detach/restart/close/rename/delete/imagePaste` → `session`；`tui.transcript/transcriptPrompts/context/image/transcriptMedia` → `sessionOrPath`（外部会话可用 cwd 寻址）。`tui.attach.result` 按已转发请求的特殊回复处理（校验、清理 pending、claim 归属）；`tui:<sessionId>` 的 `terminal.input` / `terminal.resize` 按会话归属解析到 Side，不要求全局 `terminalSide` 预先登记。
- **事件与推送**：Side 转发的 `terminal.output` / `terminal.geometry` / `tui.state` / `transcript.changed` / `sessions.changed` / `push` 带来源 Side；`push` 载荷携带 side，通知点击后自动切到对应 Side 和会话。未知 Session ID 仍用现有 `session.ids` 懒查找（只向 Side 问 ID，不暴露其他 ID）并把归属缓存。
- **媒体代理**：`tui.image` / `tui.transcriptMedia` 在 Side 上生成的媒体 URL 由 Hub 重新签发并代理字节（与 `fs.media` 的 Side 代理一致），浏览器只访问 Hub 的 `/media/...`。
- **兼容后退**：附件 / 设置 / Open in app / Filesystem 等旧机制中，`path` 路由仍按已认领 cwd 推断归属；但会话作用域的新请求不再依赖它。

## 会话与工作台隔离

- 侧栏顶部有 **Side 选择器**：选项为 **本机（Hub）** 与就绪的 **Configured Side**；默认本机，按浏览器记住上次选择。切换后侧栏的项目、会话列表、搜索、Needs attention、Clean up、新建 worktree、项目设置、移除项目等全部只作用于当前节点。
- **Hub 本机的会话只在“本机（Hub）”视图出现**，不与 Side 会话混排；不再做跨 Side 的项目 / 会话合并（移除 `origins` 合并组）。
- 多节点 Session tab 可以同时打开；每个 tab 记住所属 side，Side panel / Bottom panel / Pane sheet 跟随 active tab 的所属侧；从通知或侧栏打开 Side 会话会自动把 Side 选择器切到对应 Side。
- New session 草稿按节点隔离；项目选择器只列当前节点的 Project / Worktree；Open Project、Tool view、跨 Side 复制等目标选择器只提供本机（Hub）与就绪的 Configured Side，并提供“管理 Side…”入口。
- **离线行为**：Configured Side 掉线后从正常选择器移除，只在 Settings 显示离线状态与 Retry / Update；已打开的该 Side 会话 tab 保留并显示“Side 离线 / 重连中”遮罩，Side 回来后自动重连；不显示缓存会话列表或假的可操作行。浏览器 workspace 为每个打开的 Session tab 保存 side 与标题快照；daemon 不再用 `side-lists.json` 合并 / 缓存其他节点的会话列表。

## 能力对等

- **Side 上的 TUI Session**：与 Hub 完全对等（TUI / Transcript 两种模式、外部会话 Resume / Continue、Missing-cwd 换目录 Resume、worktree、hooks 状态、推送、图片粘贴 / 预览、transcript 媒体、Shell Terminal 各 pane）。Side 必须有 tmux 与对应 CLI；`side.check` 报告 tmux 与各 CLI 是否存在 / 版本。
- **右侧栏与 Bottom panel**：Files、Changes / Git、Work、Shell Terminal、Addon pane 对 Side 会话完整可用；显式 `side` 路由；Side 必须 ready，否则返回 `side_not_ready` 等明确错误。
- **Addons**：仍由 Hub 安装、批准并在浏览器 iframe 中运行；addon pane 的桥接上下文补充当前会话的 `side` 与 `cwd`，addon 发起的文件 / git / 会话请求按该 Side 路由；v1 不在 Side 上单独安装或列出 addon。
- **Databases**：`databases.*` 按 Side 转发；Side daemon 发现自己的 Machine 与 Project Data source 并返回连接 descriptor；**Data endpoint 仍由 Hub 分配和监听**（Hub loopback / Tailscale），连接字节经 Side 管道转发到 Side 上的目标 source——Docker / WSL / SSH 统一走这条路径，不要求 Side 暴露端口或配置 Tailscale。Project Databases 只显示当前会话所属 Side 的当前 Project 来源；Tool view 的 Databases 面板跟随页面级 Side 选择器（选 Side 时显示该 Side 的 Machine / Project 来源，选本机时保持 Hub 本机行为）；浏览器只访问 Hub 的 endpoint 地址，Host-local / Remote browser 门禁与 Deep link 规则不变。
- **凭据与设置**：Side 会话使用 Side 自己的 CLI 登录 / 环境与 Side daemon 的 settings；Hub 的 Claude / Codex 账号等秘密不复制到 Side。非秘密段沿用现有 `SETTINGS_SCOPE` / `sideSettings` 同步规则（只对被附着启动的 Side）；Project overrides 与默认 CLI 在 Side 项目上的解析与 Hub 一致。

## 设置与数据

- 设置里标为同步的段（`SETTINGS_SCOPE`）只推给**被附着启动的** Hub；用户自己启动的 Hub 不接收（`sides.ts`）。
- 每个 Side 有自己的一份 config 目录与 tmux socket：会话、终端、历史、数据库来源等都在那台机器上；Hub 只存 Side 配置（saved / attached）、Agent-deck 标签、项目 overrides 与状态。
- 数据库凭据不落盘；Data endpoint 映射与 relay 在 Hub 的 `data-endpoints.json`；Side 侧只提供来源与连接 descriptor。

## 浏览器信任边界

- **Host-local browser**（在 Hub 本机、经 loopback 连上来）：Hub 从真实连接判定，并把这个信任带给 Side。只有它拿到 **Tool view** 里整机的 Filesystem 和 **HOME Terminal**。
- **Remote browser**（Tailscale、LAN、另一台机器）：只能看每个 Side 允许的根目录（allowlist）。
- **Filesystem 区域**（**Tool view** 主区域，按页面级 Side 选择器打开，`machine-fs/`、`machine-policy.ts`）：
  - Host-local：以 `/` 为根，从该 Side 的 HOME 开始；界面不单列 `/` 根层（面包屑从第一层目录起算）；顶部路径（面包屑）承载层级，右侧 Contents 是当前目录列表，左侧是当前目录的上一级目录列表（例如路径为 `/home/me/code` 时，左侧是 `/home/me` 的目录列表，右侧是 `/home/me/code` 的目录列表）；切换目录时左侧父级列表随之更新，并高亮、滚动到当前目录所在行；左侧顶部是带搜索图标的筛选输入框（按名称筛选当前父级列表，不显示挂载点/只读/受保护徽标）；左侧列表和 Contents 里目录排在文件前，目录只用文件夹图标，文件类型图标只用于文件；符号链接目标路径在悬浮提示里显示，不在列表里另起一行；顶部边界（整机 `/`、Remote 多 root 的 Roots 列表）没有上一级列表；除 Project 专属功能（Git pane、Work pane、git 标记、Timeline）外与 Files 一样。
  - Remote：只看 allowlist 根；多个根显示成合成 Roots 列表，进入某个 root 后左侧列 Roots 列表（上一级）并高亮当前 root；单 root 直接进入 root，顶部左侧显示合成 root 行（与 Host-local 父级列表外观一致，不读取根外目录）；面包屑与 Host-local 一样按完整路径分段显示（`home / sakura / ...`），位于 root 之上的祖先段仅展示、不可点击；Up 止于 root；HOME 快捷只在 HOME 位于根内时出现；不探不报根外任何东西（符号链接越界显示为越界项，不跟随）。
  - 窄屏（`< md`）：隐藏左侧父级列与父级筛选，只显示右侧 Contents/编辑器；目录操作栏仍显示在右侧列表上方，层级切换依靠面包屑、HOME 与 Up。
  - 始终保护：`/`、各挂载点、含挂载点的目录不可改名/删除/移动；`/proc`、`/sys`、`/dev` 只读且不参与搜索；正在被 TUI Session、正在删的 worktree、或打开的 Shell Terminal 使用的路径拒绝操作；跨挂载点移动（EXDEV）在 v1 拒绝。
  - 整机范围（allowlist 之外）的编辑不产生 Local history 快照。
- **HOME Terminal**（**Tool view** 底部 dock，界面标题 “Terminal”，按页面级 Side 选择器打开）：在 Side 的 HOME 里起 shell，同机浏览器共享；不是 tmux 持久；不出现在 Session 的 terminal 面板里。打开 Tool view 时工作台卸载，返回后恢复同一个 Side 的 shell 与浏览状态。
- 决策：ADR-0015（整机信任边界）、ADR-0023（Hub attach / Side）、ADR-0020（Tailscale）、ADR-0046（Side 全功能与发现）。

## Open in app 与多机

执行位置由浏览器连接是否为 Host-local browser 决定（ADR-0032）：

- **Host-local browser（浏览器在 Hub 本机经 loopback 连接）**：Daemon 在它所在的机器上打开全部应用。
  - **本机**：Hub 机器打开外部应用（Reveal、默认应用、自定义命令、探测到的编辑器）。
  - **WSL Side**：Side 里的 Daemon 在那台机器上打开（与 Windows 共桌面），`fs.openExternal` / `machine.openExternal` 转发过去。
  - **SSH Side**：Side 只校验路径（文件树按 roots，**Tool view** 的 Filesystem 按 machine policy），由 Hub 机器的编辑器经 SSH 远程打开；`<alias>` 是 ssh config 的 Host。VS Code / Cursor 用 `--remote ssh-remote+<alias>`，OpenIDEA 用 `ssh://<alias>/<folder>`（文件打开项目根），Winc 用 `ssh://<alias>/<path>`（文件带项目根）。不提供 Reveal、默认应用、自定义编辑器或 IntelliJ IDEA。`AGENT_DECK_SSH_CONFIG` 自定义配置时，用户需让编辑器读同一份 config（VS Code / Cursor 的 `remote.SSH.configFile`）。
  - **Docker Side**：不支持外部打开（`side_unsupported`）。
- **Remote browser（外部桌面浏览器、Android 浏览器等）**：不显示 Reveal、默认应用、自定义命令；只显示有远程 URI 的 VS Code / Cursor / OpenIDEA，由浏览器所在设备通过 URI scheme 打开 `vscode://vscode-remote/ssh-remote+<alias>/<folder>` / `cursor://...` / `openidea://open?ssh=<alias>&project=<folder>`（不向 Daemon 发 openExternal）。Winc 没有远程 URI，不显示。Hub 路径的 alias 来自该浏览器本地的 `Settings › Files & Git › Open in app on this device`（localStorage `agent-deck.openInSshHost`）；SSH Side 路径使用 Side 的 `ssh:<alias>`。Android 全部隐藏。
- **服务端门禁**：`fs.openExternal`、`machine.openExternal` 及 router 转发到 Side / SSH remoteApp 只在 Host-local trust 下允许；Remote browser 一律 `not_local`。WSL 的宿主 Windows 互操作只对 Host-local browser 开放。

决策见 ADR-0032、ADR-0038（修订 ADR-0025、ADR-0031）。

## 失败与恢复

- 附着管道断了：Side 上的 Hub 和你 tmux 里的会话还在；宽限期 30 分钟内可重连（重试间隔 2s/5s/15s/30s）。
- 离线 / 不可达的 Configured Side：从正常选择器移除，只在 Settings 显示状态与 Retry / Update；打开过的 Side 会话 tab 保留离线遮罩，Side 回来自动重连。
- Remove Side 只清 Hub 记录，不停止、不删除远端 daemon 与会话；重新添加后可恢复看到远端数据。
- SSH Side 重启 Hub 后重新附着到同一个 Hub（不重新启动会话）。
- Side 版本旧：帧 schema 不重叠 → 提示更新（`side.updateRemote`）或显示不匹配；ADR-0046 起要求 `[2,2]`，不做旧 Side 降级分支。
- Side 装不上（无 tar/gzip、HOME 不可写、无 node）或缺少 tmux / 受支持 CLI：Setup 错误码（`AGENT_DECK_SETUP <code>`）给出可读原因；缺 tmux / 无 CLI 的 Side blocked，不进入正常界面。
