# Side 与多机

## 概念

- **Hub**：浏览器连着的那个 Daemon。
- **Side**：另一台机器（或 WSL 发行版、Docker 容器）上的同款 Daemon，由 Hub 附着后替它干活。每台机器只有一个 Hub。
- **Side 种类**（`packages/daemon/src/side-kinds.ts`）：
  - **WSL**：Windows 上用 `wsl.exe -l -q` 发现发行版；
  - **Docker**：用 `docker ps` 发现容器；
  - **SSH**：列用户 ssh config 里的 `Host`（`AGENT_DECK_SSH_CONFIG` 可覆盖）。

## 附着的建立

1. Hub 用 `wsl.exe` / `docker exec` / `ssh` 跑一段探活脚本（`hub-probe.ts`）：读 Side 上的 `<configDir>/daemon.json`，确认 pid 活着、attach socket 存在；输出 `AGENT_DECK_CHECK hub=<daemon.json 的 base64>`。
2. **已经有 Hub**：用 `agent-deck side --attach` 把 stdio 桥到那个 Hub 的 attach socket（`side-attach.ts`）。
3. **没有 Hub**：装一份当前版本到 Side，然后以 `--no-open --port 0` 分离启动（`AGENT_DECK_STARTED_BY=attach`）。SSH 上这台 Hub 是否随 attach 启动由用户选择（"Start with Agent Deck"）；WSL / Docker 保存后自动。
4. 连上后先交换帧：`ready`（`{schema, version, build, startedBy, machine}`）、`hb` 心跳、`running`、`push`、`message`、`git`。帧的 schema 范围目前是 `[1,1]`（`side-frame.ts`）；不重叠就是版本不匹配（`remoteOlder` → 可 `side.updateRemote` 让 Side 更新）。

## attach socket 与信任

- 每台 POSIX Hub 都在 `<configDir>/attach.sock` 接受同用户的附着的 Hub（拿不到 `<configDir>` 时退到 `$XDG_RUNTIME_DIR/agent-deck-attach.sock` 或 `/tmp/agent-deck-<uid>/attach.sock`）；socket 权限 0600。
- attach 管道上的每台 Side 是**不可信输入**：帧逐行校验，未知帧丢弃并记日志。
- Side 的安装位置：`$HOME/.local/share/agent-deck/side`；bundle 缓存 `$XDG_CACHE_HOME/agent-deck/side`。Docker 的 Node 二进制在用户电脑上下载并按 checksum 校验后拷进容器（见 `THIRD_PARTY_NOTICES.md`）；装不上 bundle 时退回 npm tarball。
- 被附着启动的 Hub 在没 Hub 附着、没浏览器连接、没回合在跑时 30 分钟后退出（**Grace period**，`SIDE_GRACE_MINUTES`）；用户自己启动的 Hub 不会。用户在本机自己启动一个 Hub 时，先前被附着启动的那个会**退休**（`ctl/retire.ts`）。

## 设置与数据

- 设置里标为同步的段（`SETTINGS_SCOPE`）只推给**被附着启动的** Hub；用户自己启动的 Hub 不接收（`sides.ts`）。
- 每个 Side 有自己的一份 config 目录与 tmux socket：会话、终端、历史、addons 都在那台机器上。

## 浏览器信任边界

- **Host-local browser**（在 Hub 本机、经 loopback 连上来）：Hub 从真实连接判定，并把这个信任带给 Side。只有它拿到 **Tool view** 里整机的 Filesystem 和 **HOME Terminal**。
- **Remote browser**（Tailscale、LAN、另一台机器）：只能看每个 Side 允许的根目录（allowlist）。
- **Filesystem 区域**（**Tool view** 主区域，按页面级 Side 选择器打开，`machine-fs/`、`machine-policy.ts`）：
  - Host-local：以 `/` 为根，从该 Side 的 HOME 开始；界面不单列 `/` 根层（面包屑从第一层目录起算）；顶部路径（面包屑）承载层级，右侧 Contents 是当前目录列表，左侧是当前目录的上一级目录列表（例如路径为 `/home/me/code` 时，左侧是 `/home/me` 的目录列表，右侧是 `/home/me/code` 的目录列表）；切换目录时左侧父级列表随之更新，并高亮、滚动到当前目录所在行；左侧顶部是带搜索图标的筛选输入框（按名称筛选当前父级列表，不显示挂载点/只读/受保护徽标）；左侧列表和 Contents 里目录排在文件前，目录只用文件夹图标，文件类型图标只用于文件；符号链接目标路径在悬浮提示里显示，不在列表里另起一行；Contents 行右侧只显示文件大小与挂载点 / 只读 / 受保护 / 越界 / 循环 / 特殊徽标，修改时间放在行悬浮提示里（`YYYY-MM-DD HH:mm` 24 小时制），文件操作（Duplicate、Copy、Cut、Copy to、Move、Rename、Delete）与 Open in app 一起收在右键菜单里，不在行内常显按钮；顶部边界（整机 `/`、Remote 多 root 的 Roots 列表）没有上一级列表；除 Project 专属功能（Git pane、Work pane、git 标记、Timeline）外与 Files 一样。
  - Remote：只看 allowlist 根；多个根显示成合成 Roots 列表，进入某个 root 后左侧列 Roots 列表（上一级）并高亮当前 root；单 root 直接进入 root，顶部左侧显示合成 root 行（与 Host-local 父级列表外观一致，不读取根外目录）；面包屑与 Host-local 一样按完整路径分段显示（`home / sakura / ...`），位于 root 之上的祖先段仅展示、不可点击；Up 止于 root；HOME 快捷只在 HOME 位于根内时出现；不探不报根外任何东西（符号链接越界显示为越界项，不跟随）。
  - 窄屏（`< md`）：隐藏左侧父级列与父级筛选，只显示右侧 Contents/编辑器；目录操作栏仍显示在右侧列表上方，层级切换依靠面包屑、HOME 与 Up。
  - 始终保护：`/`、各挂载点、含挂载点的目录不可改名/删除/移动；`/proc`、`/sys`、`/dev` 只读且不参与搜索；正在被 TUI Session、正在删的 worktree、或打开的 Shell Terminal 使用的路径拒绝操作；跨挂载点移动（EXDEV）在 v1 拒绝。
  - 整机范围（allowlist 之外）的编辑不产生 Local history 快照。
- **HOME Terminal**（**Tool view** 底部 dock，界面标题 “Terminal”，按页面级 Side 选择器打开）：在 Side 的 HOME 里起 shell，同机浏览器共享；不是 tmux 持久；不出现在 Session 的 terminal 面板里。打开 Tool view 时工作台卸载，返回后恢复同一个 Side 的 shell 与浏览状态。
- 决策：ADR-0015（整机信任边界）、ADR-0023（Hub attach / Side）、ADR-0020（Tailscale）。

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

## Databases 与多机

- v1 的 Databases 只做 Hub 本机：Machine 发现（Hub 的 Linux/WSL 宿主服务与 Docker）和 Hub 本机已添加 Project 的配置发现；不转发 Side，也不列或操作 Side 上的来源。Tool view 的 Databases 面板只展示 Machine 区，Project 类来源由工作台 Project Databases Pane 展示（ADR-0047）。`databases.list` / `databases.connection` / `databases.forget` 都是 `hub` 路由，即使消息带 `side` 字段也只在 Hub 处理。
- 已认证的 Remote browser 可以列出 Hub 本机 Data source、按需分配 Data endpoint，并在浏览器所在设备跳客户端 `dbx://`（ADR-0037）；Project 配置与已保存映射仍只对当前浏览器允许 roots 内的 Project 可见，越界或未知来源的 `databases.connection` / `databases.forget` 返回 `unknown_source`。
- `fs.openExternal` / `machine.openExternal` 的 Host-local 门禁不变：Open in DBX 永远由浏览器所在设备跳 URI，Remote browser 不能让 Hub/Side 启动 DBX 或任意应用。详见 `docs/architecture/databases.md`、ADR-0036、ADR-0037。

## 失败与恢复

- 附着管道断了：Side 上的 Hub 和你 tmux 里的会话还在；宽限期 30 分钟内可重连（重试间隔 2s/5s/15s/30s）。
- SSH Side 重启 Hub 后重新附着到同一个 Hub（不重新启动会话）。
- Side 版本旧：帧 schema 不重叠 → 提示更新（`side.updateRemote`）或显示不匹配。
- Side 装不上（无 tar/gzip、HOME 不可写、无 node）：Setup 错误码（`AGENT_DECK_SETUP <code>`）给出可读原因。
