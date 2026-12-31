# ADR-0046：Side 全功能支持、按 Side 隔离与握手发现

- 状态：accepted（2026-12-31，已实现）
- 关联：修订 [ADR-0002](0002-tmux-persistence.md)（TUI Session 的 cwd 与执行只限 Hub 本机的限制）、[ADR-0023](0023-hub-attach-and-sides.md)（Side 的能力范围、发现与协议兼容）、[ADR-0036](0036-database-discovery-and-data-endpoints.md)（Databases 只做 Hub 本机与 Data endpoint 归属）、[ADR-0042](0042-unified-tool-view.md)（Tool view 的 Databases 不受页面级 Side 选择器影响）；沿用 [ADR-0015](0015-whole-machine-filesystem-trust.md) 的信任边界、[ADR-0011](0011-tui-only-remove-sdk.md) 的 TUI-only 会话模型、[ADR-0032](0032-open-in-app-browser-side.md) 的 Open in app 规则；[CONTEXT.md](../../CONTEXT.md)

## 背景

Side 的原始设计是把同款 Daemon 跑在另一台机器（WSL 发行版、Docker 容器、SSH 主机）上，Hub 通过 attach 管道与它通信，并把浏览器请求按会话 / 终端 / 路径转发给拥有它的 Side；`session.list` 过去向所有 ready Side fanOut 合并，旧 SDK 会话的 `session.*` 消息也大量走 `session` / `sessionOrPath` 路由类。

TUI Session 引入时，首版把 cwd allowlist 限定在 Hub 本机，`tui.*` 从一开始就标为 `hub` 路由；随后“TUI 是唯一会话形态”的重构删除了整套 SDK 会话消息，`SESSION` / `SESSION_OR_PATH` 路由类与 `sessionSide`、`claimSession`、`lookUp` 等归属基础设施留在代码里，却没有任何客户端消息再使用。结果是：

- Hub 不能在 Side 上创建、attach、恢复或操作 TUI Session；Side 的会话虽然会被合入列表，却无法打开；
- 附着在会话上的右侧栏、Bottom panel、Tool view 对 Side 会话只有按路径前缀猜归属的零散支持，Databases / Addons 完全是 Hub-only；
- 发现阶段把运行中的 Linux 容器和 ssh config 里所有 Host 都当作 Side 展示（默认 off），不做握手、不判断可达性，也不过滤 Hub 自己（包括 ssh config 中指向本机 / 本机 Tailscale IP 的别名）；Tool view 的 Side 选择器里 Hub 自己以 OS 名（如 `Linux`）出现，容易和 Side 混淆；
- 文档与代码不一致：`docs/architecture/sides.md` 说 Side 上有自己的会话与 tmux，实际 TUI 会话只在 Hub 本机。

用户要求补齐 Side 的功能缺口：会话、Side panel、Bottom panel、Tool view 中所有会用到 Side 的能力都要完整可用；Side 发现要改为握手通过才显示并过滤自己；同时会话与界面按 Side 清晰隔离，不能影响 Hub 本机会话和现有数据。

## 决定

### 1. Side 会话与 Hub 完全对等

1. **TUI Session 可以由 Side daemon 拥有。** Hub 按路由把 TUI 相关请求转发给拥有会话 / cwd 的 Side：`tui.create` 走 `path`；按 `sessionId` 的 `tui.attach`、`tui.detach`、`tui.restart`、`tui.close`、`tui.rename`、`tui.delete`、`tui.imagePaste` 等走 `session`；`tui.transcript`、`tui.transcriptPrompts`、`tui.context`、`tui.image`、`tui.transcriptMedia` 等按 `sessionId` 或外部会话的 `cwd` 走 `sessionOrPath`。Side 上的能力与 Hub 对等：TUI / Transcript 两种模式、外部会话 Resume / Continue、Missing-cwd 换目录 Resume、worktree、hooks 状态、推送、图片预览/粘贴与 transcript 媒体。
2. **TUI 终端的归属按 `(side, sessionId)` 解析。** 浏览器仍发送 `tui:<sessionId>` 的 `terminalId` / `tui.attach.result`，Hub 用 `sessionSide` / `session.ids` 懒查询把该 terminal 归到拥有它的 Side；`terminal.input`、`terminal.resize` 等对 `tui:` id 按会话归属转发，不依赖全局 `terminalSide` 是否恰好登记。`tui.attach.result` 视为已转发请求的特殊回复（校验、清理 pending、claim 归属），`terminal.output` / `terminal.geometry` / `tui.state` 等流式事件带来源 Side 透传。
3. **Side 侧运行 TUI Session 的前提是 tmux 与至少一个受支持的 CLI。** `side.check` 额外检查 `tmux` 以及 `claude` / `codex` / `pi` 的存在与版本。缺少 `tmux` 或一个受支持的 CLI 都没有的机器在 Settings 中标记为 blocked，**不能添加 / 启动为 Configured Side**；只缺某个 CLI 时只阻止用该 CLI 新建或恢复会话。不自动安装 tmux 或 CLI。
4. **凭据与设置归属。** Side 会话使用 Side 自己的 CLI 登录 / 环境与 Side daemon 的 settings；Hub 的 Claude / Codex 账号等秘密不自动复制到 Side。非秘密段沿用现有 `SETTINGS_SCOPE` / `sideSettings` 规则同步（只对附着启动的 Side，`attached` / `startedBy: "attach"`）：`notifications`、`power`、`performance`、`history`、`sessions`（含 `defaultCli`）、`jira`、`git`、`projects`、`labels`、`app`；`claude`、`codex`、`launcher`、`editor` 留在 Hub。`projects.overrides` 只把该 Side 自己的条目作为 `local` 发给它，并去掉 `account`；Project 覆盖（CLI 等）与默认 CLI 在 Side 项目上的解析与 Hub 一致。Hub 只发送本次会话的参数（cwd、name、选择的 CLI）。
5. **会话真实身份是 `(side, sessionId)`，但用户可见的 Session ID 不变。** 保留现有 `claimSession` / `claimListed` / contested 冲突处理：本地 ID 优先、多 Side 声称同一未认领 ID 记为冲突。终端与事件路由用 `(side, sessionId)` 防止串台，不修改已有 TUI 记录、UUID 或 transcript。
6. **媒体代理。** `tui.image` / `tui.transcriptMedia` 在 Side 上生成的媒体 URL 由 Hub 重新签发并代理字节（与 `fs.media` 的 Side 代理同一模式）：Hub 签发自己的 `/media/<nonce>/...`，每个 GET 经 Side `media.read { nonce }` 读取；`media.read` 的 `nonce` 变体只接受 Hub 转发（浏览器直读被拒绝）。浏览器只访问 Hub 的 `/media/...`。

### 2. 按 Side 隔离与按需拉取

1. **`session.list` 按节点拉取，不再 fanOut 合并。** `session.list` 增加可选 `side`，路由类为 `named`：缺省或 `"local"` 返回 Hub 本机列表，行为、结构、排序与 delta / version 与原来一致；`side: <sideId>` 经路由转发给该 Side（`since` 一并转发），只返回该节点的会话、项目、worktree、recent、origins。Hub 收到某 Side 的列表回复后把其中的 Session ID 登记到 `sessionSide`（本地 ID 优先，contested 冲突按现有规则过滤），并学习该 Side 的 cwd 供旧请求兜底；`ListResult` 不再携带全量发现字段（`sides` / `docker` / `ssh`）。未知 `side` 返回 `unknown_side`，已配置但离线的 Side 返回 `side_not_ready`。
2. **新增轻量的 Side 管理消息。** `side.list`（`hub` 路由）返回已配置 Side 的状态列表（`SideListResult { sides }`，本机 `local` 行在首并带 `hostname`；`SideInfo` 包含 `state`、`machine?`、`blocked? { reason, message }`、`mismatch?`、`update`、`updatePending`、`missing` 等）供侧栏 Side 选择器和 Settings 使用。`side.discover`（`hub` 路由，仅 Settings 触发）做只读握手并返回 `SideDiscoveryResult { candidates }`（含 `fingerprint`、`platform`、`hostname`、`aliases[]`、`agentDeck? { version, schema?, compatible }`）；`side.remove`（`hub` 路由）移除 Configured Side；`side.check` 报告 `SideCheckFacts`（含 `tmux?` 与 `clis?`）、`tmux_missing` / `cli_missing` 等原因。不在正常工作流里后台探测未安装候选，也不把候选放进 `ListResult`。
3. **移除 daemon 侧的 Side 列表缓存合并。** `side-lists.json` 不再保存 / 合并其他节点的会话列表（daemon 不再读取或写入它）；Side 离线时正常界面不展示缓存项目与会话。浏览器 workspace 为每个已打开的 Session tab 在白名单 `agent-deck.tab-meta` 中保存其 `side` 与标题快照（`agent-deck.tabs` 仍是 `string[]`）：Side 离线时 tab 仍保留并显示“Side 离线 / 重试 / 更新”遮罩（`tab-offline`），不出现假的可操作会话；Side 恢复后重新拉取行与标题并重新 attach。
4. **界面隔离。** 侧栏顶部新增 **Side 选择器**：选项为 **本机（Hub）** 与就绪的 **Configured Side**，本机显示为“本机（Hub）”（tooltip / 副标题带 hostname）；默认进入“本机（Hub）”，按浏览器以独立键 `agent-deck.sidebarSide` 记住上次选择（不影响 Open Project 的 `agent-deck.side`）。切换后，侧栏的项目、会话列表、搜索、Needs attention、Clean up、新建 worktree、项目设置、移除项目等全部只作用于当前选中的节点。Hub 本机的会话只出现在“本机（Hub）”视图，不与 Side 会话混排；不再做跨 Side 的项目 / 会话合并（移除合并组与 `multiSide`；每个节点列表里的 `origins` 只是该节点自己的仓库来源信息）。
5. **多节点标签共存。** Hub 与多个 Side 的 Session tab 可以同时打开；每个 tab 记住自己的 side（Side tab 显示 Side badge 与工具提示里的 Side），Side panel / Bottom panel / Pane sheet / Tool view 跟随当前 active tab 的所属侧。从通知、侧栏或深链打开 Side 会话时，Side 选择器自动切到对应 Side。推送载荷 `PushPayload.side` 与 Service Worker 通知点击（`?side=` / `postMessage { type: "open", sessionId, side }`）把通知定位到对应 Side 与会话。
6. **新建会话与目标选择器。** New session 草稿按节点隔离（prompt 草稿键本机保持 `new`，每个 Side 为 `new:<side>`；项目 cwd / 标题草稿也按节点保存）；项目选择器只列出当前节点的 Project / Worktree；项目菜单的 New session 自动切到该 Project 所在节点。Open Project、Tool view、跨 Side 复制等目标选择器只提供 **本机（Hub）** 与就绪的 Configured Side，并提供“管理 Side…”入口跳转 Settings；未安装候选不在这些选择器里出现。
7. **显式 side 优先。** 所有会话 / 工作台作用域请求（Files、Changes / Git、Work、Shell Terminal、Addons pane 上下文、Databases、worktree 等）携带当前会话所属的 `side`；forwardable 路由类优先使用显式 `side`，未知显式 `side` 返回 `unknown_side`（不回退到路径或 Hub），已知但离线返回 `side_not_ready`；`cwdSides` / `pathSide` 仅作为旧请求兼容兜底。同一路径被多个 Side 声称且未显式指定时返回 `side_conflict`；仓库根目录位于 session cwd 之外时按唯一的所属 Side 推断。`fs.watch` 的显式 `side` 只发给该节点。
8. **离线 Side 行为。** Configured Side 连接掉线时从 Side 选择器 / Open Project / Tool view / 跨 Side 复制选择器中移除，只在 Settings 显示离线状态与 Retry / Update；已经打开的该 Side 会话 tab 保留并显示离线 / 重连遮罩，Side 回来后自动重连；离线期间不显示缓存会话列表或假的可操作行。

### 3. Side 发现、握手、Self 过滤与生命周期

1. **正常界面只显示可用 Side。** 只有用户在 Settings 中安装 / 添加并保存过、且当前连接就绪的 **Configured Side** 才出现在侧栏 Side 选择器、Open Project、Tool view、跨 Side 复制对话框等正常界面（`usableSides`：本机 + `state === "ready"` 且未 blocked / missing）。未安装的 **Side candidate** 只在 Settings 的“添加 Side”里出现；已保存但离线 / 被 blocked / missing 的 Side 只在 Settings 显示状态、原因与 Retry / Update。
2. **Settings 的“添加 Side”是唯一的发现入口。** 打开面板时调用 `side.discover` 发现候选：WSL 发行版（仅 Windows Hub）、运行中的 Linux Docker 容器、ssh config 的 Host（含 `Include`），并提供现有 `ssh.add` 手动添加 SSH Host 的入口；面板提供手动 Refresh，不在后台周期性探测未安装候选。
3. **Side handshake。** 对每个候选执行只读握手（SSH BatchMode / `docker exec` / `wsl` 上的 `HANDSHAKE_SCRIPT`）：读取平台、hostname 与稳定机器标识（Linux `/etc/machine-id`、macOS IOPlatformUUID、Windows MachineGuid），在该机器上做 SHA-256 摘要得到机器指纹；探测是否已有 agent-deck（`HUB_PROBE` 读 `daemon.json`）并返回版本 / schema 兼容信息；握手不安装、不启动、不写入任何东西。握手失败的候选不显示。
4. **Self 过滤按机器身份。** 握手返回的机器指纹只含不可逆摘要，与 Hub 自身指纹比较；相同则视为 **Self**。Self 永不出现在候选、Settings 或正常 Side 选择器里；已有 saved / attached 记录若被识别为 Self 一并清除。同一机器指纹对应多个 SSH 别名 / 容器候选时在 Settings 候选列表里合并为一项（保留可切换的别名，`SideCandidate.aliases[]`）。
5. **已保存 Side 的生命周期。** 升级后现有 `saved`（含旧 `sides.json` 数组格式）/ `attached` 记录保留为 Configured Side，保留自定义名称、标签与项目 overrides；未保存的自动发现候选不再进入正常界面，需要时在 Settings 重新添加。已保存 Side 保留现有的自动启动 / 附着、心跳、宽限期重连，以及已保存 Docker Side 的容器重新运行轮询；这些只作用于已保存 Side。已经保存但当前 `side.check` 缺少 tmux / 没有受支持 CLI 的 Side 留在 Settings 显示 blocked（`SideInfo.blocked`）+ 原因，不进入正常界面、不自动启动，补齐依赖后可 Retry 恢复；只缺某个 CLI 不阻止添加 Side，只让该 CLI 的会话创建 / 恢复失败。Settings 的 Add Side 对候选执行 `side.check`，通过后 `side.prefs { start: true }` 保存并 `side.start` 安装 / 启动 / 附着；失败显示原因并可 Retry。
6. **Remove Side。** Settings 提供移除 Side（`side.remove`）：从 Hub 的 saved / attached / configured / 运行时连接与缓存中移除，只关闭 Hub 侧的桥接进程；同时清除该 Side 在 Hub 上的 Data endpoint 映射与 relay / watcher（端口记入 `retired`，永不复用），不停止、不删除远端机器上的 daemon、会话、项目或数据。Hub 上的标签与项目 overrides 保留，重新添加后可恢复。
7. **Hub 本机不是 Side。** `local` 在协议中保持不变，但 UI 统一显示为 **本机**（需要时显示“本机（Hub）”，tooltip / 副标题显示 hostname）；它不计入 Side 数量、不出现在 Settings 的 Side 列表或 Side 发现里。Tool view 的选择器仍保留本机作为 Filesystem / HOME Terminal / Databases 的目标，但与 Side 分组区分。
8. **协议兼容。** Side frame schema 升到 `[2,2]`，不兼容旧 Side（不做 `[1,2]` 之类的旧 Side 降级分支）；旧 Side 在 Settings 显示需要更新，沿用现有 `side.updateRemote` / 更新流程后再附着。

### 4. Pane、Dock、Tool、Addons 与 Databases

1. **Side panel 与 Bottom panel 全功能对等。** Files、Changes / Git、Work（Spec / Tickets / Artifacts）、Shell Terminal 对 Side 会话完整可用：编辑器、文件操作、跨 Side 复制/下载、Open in app、历史、媒体与 HTML 预览、git 操作与 worktree、tracker 操作、终端输入输出与重连均按显式 `side` 路由；Side 必须 ready，离线或 `side_not_ready` 时给出明确错误。
2. **Addons。** Addon 仍由 Hub 安装、批准并在浏览器 iframe 中运行；addon pane 的桥接 `init` 上下文补充当前会话的 `side` 与 `cwd`（band / render 帧为空字符串）。v1 的桥只有 `session.read` / `prompt.insert` / `ui.*` / `log` / `net:`，没有 addon 发起的 daemon 文件 / git / 会话请求类型；addon 只安装在 Hub，不在 Side 上单独安装或列出。
3. **Databases。** `databases.*` 按目标 Side 路由（`named`：缺省 / `local` 为 Hub，`side: <id>` 转发给该 Side）：Side daemon 负责发现自己的 Machine 与 Project Data source 并返回原始来源 / descriptor 与 Project roots 范围，Hub 校验后仍由 **Hub** 分配和监听 Data endpoint（Hub loopback / Tailscale），连接字节经 Side 管道的 `db` 中继帧转发到 Side 上的目标 source（Docker / WSL / SSH 统一走这条路径，不要求 Side 暴露端口或配置 Tailscale）。Hub 的 `data-endpoints.json` 对本机来源保留裸 source key，对 Side 来源使用命名空间键 `side:<encodeURIComponent(sideId)>:<sourceKey>`（例如 `side:wsl%3AUbuntu:docker:app-pg`）；descriptor 的 `endpoint` 始终是 Hub endpoint，descriptor 的 `host` / `port` 是该 source 在拥有节点上的目标。Project Databases 只显示当前会话所属 Side 的当前 Project 来源；Tool view 的 Databases 面板跟随页面级 Side 选择器（选 Side 时显示该 Side 的 Machine 与 Project 来源，选本机时保持 Hub 本机行为）；浏览器仍连接 Hub 的 endpoint 地址，Host-local / Remote browser 的权限与 Deep link 规则不变；Hub 本机数据库行为不变。
4. **Tool view。** 页面级 Side 选择器提供本机（Hub）+ 就绪 Configured Side，Filesystem / HOME Terminal / Databases 都跟随选择器；本机显示为“本机（Hub）”，不与 Side 混淆。

### 5. 验收与迁移

1. **Hub 本机零回归**：`session.list { side: "local" }` 与缺省 `session.list` 的结构、排序、version / delta 行为与改动前一致；Hub 本机的 Session 生命周期、Side panel、Bottom panel、Tool view（含本机 Databases）、Open Project、设置、标签、项目 overrides 均保持现有行为；现有测试不删不弱化；升级不丢已有 TUI 记录、tmux 会话、项目与设置（含 labels 与 project overrides）；Side 的失败 / 离线 / 协议不匹配不影响 Hub 本机。
2. **Side 会话与隔离**：Side 上完整生命周期、Transcript、外部会话 Resume、Missing-cwd Resume、图片与媒体代理、hooks / push / 状态、Shell Terminal 与 Terminal 输入 / 尺寸、worktree 与数据库中继均通过测试；Side 离线不显示假会话、tabs 保留遮罩并能重连；Remove Side 不删远端数据并清掉 Hub 侧 endpoint 映射 / relay。
3. **发现与握手**：候选握手、Self 过滤（SSH 别名指向自己、自己所在容器、同机不同入口）、候选去重、不可达隐藏、缺 tmux / 无受支持 CLI blocked、单 CLI 缺失不阻塞添加、schema 不匹配提示更新、Settings 手动 Refresh 与 Install / Retry / Remove 流程均覆盖。
4. **迁移**：现有 `saved` / `attached` Side 记录（含旧数组格式）保留为 Configured Side；未保存的自动发现候选从正常界面移除；`side-lists.json` 合并缓存移除（不再读写）；浏览器为打开的 Session tab 在 `agent-deck.tab-meta` 保存 side + 标题快照，并保留 `agent-deck.tabs` 的 `string[]` 格式与旧 tabs 兼容。

## 被拒绝的方案

- **正常界面继续展示所有发现候选与离线 Side**：用户看到一堆不可用的 Side 却无法安装，且每次使用都要被无关机器干扰；改为 Settings 管理添加与离线。
- **“握手通”要求 agent-deck 必须已经在运行**：会导致无法首次发现和安装新机器；改为 Settings 内连通性 + 可选 agent-deck 探测，用户触发安装。
- **Side 本地分配 Data endpoint**：Docker 容器不发布端口就不可达，SSH / WSL Side 也未必有 Tailscale；统一由 Hub 分配 endpoint 并中继。
- **保持 `session.list` fanOut 合并，只在浏览器过滤**：隔离不彻底且仍向全部 Side 拉取；直接做单节点拉取，Hub 本机作为回归基准。
- **保留 `[1,2]` 兼容分支支持旧 Side**：维护成本高，旧 Side 走现有更新流程即可。
- **缺单个 CLI 就禁止添加 Side / 自动安装 tmux 与 CLI**：前者过度限制，后者改动系统环境；改为 tmux + 至少一个 CLI 才可添加，缺单个 CLI 只阻止对应会话，缺失依赖只提示错误。
- **Side 上单独安装 Addons、Side 自行分配数据库 endpoint、继续跨 Side 合并项目 / 会话**：与隔离、可达性与实现复杂度冲突。
- **Hub 继续以 OS 名（`Linux` / `Windows`）作为 Side 选择器第一项**：容易与真实 Side 混淆；UI 明确显示“本机（Hub）”。

## 后果

- **协议**：`session.list` 变为按 `side` 拉取的 `named` 路由；新增 `side.list`、`side.discover`、`side.remove` 与 `SideInfo.hostname` / `blocked`、`SideCheckFacts.tmux` / `clis`、`SideCheckReason.tmux_missing` / `cli_missing`；`push` 载荷带 `side`，Side 转发帧与事件带来源 Side；`tui.*` 接入 `path` / `session` / `sessionOrPath` 路由；`terminal.*` 接受显式 `side`，转发的 `TerminalInfo` 带 `side`；`media.read` 增加 Hub 专用 `nonce` 变体；Side frame schema 为 `[2,2]` 并新增 `db` 中继帧；`side-lists.json` 缓存移除；`tui.image` / `tui.transcriptMedia` 经 Hub 重签并由 `media.read { nonce }` 代理；`databases.*` 按 `named` 路由并带命名空间 endpoint 键。
- **daemon**：`side-routes.ts` 重新使用 `SESSION` / `SESSION_OR_PATH`；`sides.ts` 处理 `tui.attach.result`、`tui:` terminal 解析、Side 事件过滤与推送 side、握手探测与指纹、候选管理、数据库中继；`side.check` 增加 tmux / CLI 检查；Settings 管理保存 / 移除 / blocked 状态。
- **web / web-svelte**：侧栏新增 Side 选择器（`agent-deck.sidebarSide`）并移除跨 Side 合并；会话列表按节点拉取与隔离；New session 草稿按节点（`new:<side>`）；Open Project / Tool view / 跨 Side 复制只列本机 + 就绪 Configured Side；本机标签改为“本机（Hub）”；Settings 增加 Add Side / 候选握手 / `side.check` / Remove / offline Retry / Update；Side tab 在 `agent-deck.tab-meta` 保存 side 与标题快照并有离线 / 重试遮罩与恢复；Side session 的完整工作台 pane / dock / Tool view 支持；Side tab 显示 Side badge。
- **文档**：`CONTEXT.md` 新增 本机（Hub）、Configured Side、Side candidate、Side handshake、Self、Side selector 等术语并更新 Side / TUI Session / Project Databases / Tool view / Data source / Data endpoint / Addon 等定义；同步 `docs/architecture/sides.md`、`sessions.md`、`overview.md`、`protocol.md`、`databases.md`、`docs/reference/settings.md`、`docs/testing.md`。
- **实现状态**：以上五部分已落地并通过 `npm run typecheck`、路由 / 协议 contract 测试、daemon / web / web-svelte 回归测试与 Side E2E 关键旅程；测试与迁移门禁见 `docs/testing.md`。
