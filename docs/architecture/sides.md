# Side 与多机

> 相关 ADR：[ADR-0050](../adr/0050-runtime-performance-budgets.md)（accepted，运行时性能优化）。

## 概念

- **Hub**：浏览器连着的那个 Daemon。
- **Side**：另一台机器（WSL 发行版、Docker 容器、SSH 主机）上的同款 Daemon，由 Hub 附着后替它干活，拥有那台机器上的项目、文件、git、终端、TUI Session 与数据库来源。
- **本机（Hub）**：Hub 所在机器及其 Daemon，协议字段值是 `local`。UI 在 Side 列表中统一显示为“Hub”（tooltip 显示 hostname），不是 Side，不计入 Side 数量、不进入 Settings 的 Side 管理或 Side 发现。
- **Configured Side**：用户在 Settings 中安装 / 添加并保存过的 Side；只有它连接就绪时才出现在侧栏 Side 选择器、Tool view 页头等正常界面（Open Project 使用侧栏当前选择的 Side）。
- **Side candidate**：Settings 的“添加 Side”中发现并通过握手的机器，尚未安装 / 保存，只出现在 Settings。
- **Self**：与 Hub 同一机器身份（机器指纹）的候选或 Side 记录；永远是本机，不作为 Side 展示。
- **Side 种类**（`packages/daemon/src/side-kinds.ts`）：
  - **WSL**：Windows 上用 `wsl.exe -l -q` 发现发行版；
  - **Docker**：用 `docker ps` 发现运行中的 Linux 容器；
  - **SSH**：列用户 ssh config 里的 `Host`（`AGENT_DECK_SSH_CONFIG` 可覆盖，解析 `Include`；同配置的 `Host` 也可经 `ssh.add` 手动加入）。
- 协议里本机固定是 `local`；只有 Configured Side 且 `state === "ready"` 才进入正常工作台。

## 发现、握手与 Self 过滤

- **正常界面只显示 Configured Side 且连接就绪的 Side**：`usableSides` 只保留本机（Hub）与 `state === "ready"` 且未 `blocked` / `missing` 的 Configured Side。未安装的候选只在 Settings › Sides 的“添加 Side”里出现；离线 / blocked / missing 的 Configured Side 只在 Settings 显示状态与 Retry / Update。未保存的旧自动发现候选升级后从正常界面消失。
- **Settings 是唯一的发现入口**：
  - `side.discover` 只在打开“添加 Side”面板或点 Refresh 时运行一次：发现 WSL 发行版（仅 Windows Hub）、运行中的 Linux Docker 容器、ssh config 的 Host（解析 `Include`），并提供 `ssh.add` 手动添加 SSH Host 的入口；**不在后台周期性探测未安装候选**；
  - 对每个候选执行只读 **Side handshake**（`HANDSHAKE_SCRIPT` + `HUB_PROBE`）：走 SSH BatchMode / `docker exec` / `wsl`，读取平台、hostname 与稳定机器标识（Linux `/etc/machine-id`、macOS IOPlatformUUID、Windows MachineGuid），在该机器上算 SHA-256 指纹（传输的只有摘要），并探测该机器是否已有运行中的 agent-deck（`daemon.json` 的 version / schema 等）给出 `agentDeck { version, schema?, compatible }`；握手不安装、不启动、不写入任何东西；握手失败的候选不显示；
  - `side.discover` 回复 `SideDiscoveryResult { candidates }`：`SideCandidate` 含 `id`、`kind`、`aliases[]`、`fingerprint`、`platform`、`hostname`、可选 `agentDeck`。
- **Self 按机器身份判定**：机器指纹只含不可逆摘要，与 Hub 自身指纹比较；相同即 Self。Self 不出现在候选、Settings 或正常 Side 选择器里；已有 saved / attached / configured / 运行时记录若被识别为 Self 一并清除，同时清掉该 Self 在 Hub 上的 Data endpoint 映射、relay / watcher 并退休端口（Hub 本机映射、标签与项目 overrides 保留）。
- **候选去重**：握手得到相同机器指纹的多个 SSH 别名 / 容器候选在 Settings 里合并为一项，保留可切换的 `aliases[]`。
- **添加/移除**：
  - 打开“添加 Side”或 Refresh 时，对每个候选当前 alias 运行只读 `side.check`（不安装 / 启动）：报告 Node.js、构建工具、已安装 build、`facts.tmux`（版本行或缺失）与 `facts.clis`（`claude` / `codex` / `pi` 的存在与版本，缺失的 CLI 不出现）。候选行展示 tmux 与各 CLI 的版本 / 未安装以及 blocked 原因；**缺少 tmux（`tmux_missing`）或没有任何受支持的 CLI（`cli_missing`）时 blocked，Add 禁用，不能添加 / 启动 / 自动启动**；只缺某个 CLI 不阻止添加，用该 CLI 新建或恢复 Side 会话会由该 Side 的 CLI adapter 返回缺失错误，其它 CLI 仍可用。不自动安装 tmux 或 CLI；blocked / 检查失败后可 Check again，切换 alias 时检查该 alias。
  - 点击 Add Side（检查已通过）调用 `side.prefs { side, start: true }` 保存，再 `side.start { setup }` 安装 / 启动 / 附着（`side.check` 的 verdict 为 `install` / `update` 时 `setup: "needed"`，已安装可运行或已有兼容 Hub 时 `setup: "never"`）；失败显示原因与 Retry；已添加的候选从重新发现结果中消失。
  - Settings 可以 **Remove Side**（`side.remove`）：清除 Hub 的 saved / attached / configured / 运行时连接、会话 / 终端归属与缓存，只结束 Hub 侧桥接进程；同时清除该 Side 在 Hub 上的 Data endpoint 映射、relay / watcher 并把这些端口记入 `retired`。不停止、不删除该 Side 上的 daemon、会话、项目或数据；Hub 上的标签与项目 overrides 保留，重新添加后恢复。
- 现有 `saved`（含旧 `sides.json` 数组格式）/ `attached` 记录升级后保留为 Configured Side；现有 Configured Side 缺 tmux / 无受支持 CLI 时留在 Settings 显示 blocked + 原因（`SideInfo.blocked`），不进入正常界面、不自动启动，补齐依赖后 Retry 恢复。

## 附着的建立

1. Settings 的握手 / 启动流程用 `wsl.exe` / `docker exec` / `ssh` 在该机器上跑只读探活脚本（`hub-probe.ts` / `side-handshake.ts`）：读 Side 上的 `<configDir>/daemon.json`，确认 pid 活着、attach socket 存在；输出 `AGENT_DECK_CHECK hub=<daemon.json 的 base64>`。`side.check` 再跑只读 `checkScript` 检查 Node.js、构建工具、tar / gzip、tmux 与 CLI。
2. **已经有 Hub**：用 `agent-deck side --attach` 把 stdio 桥到那个 Hub 的 attach socket（`side-attach.ts`）。
3. **没有 Hub**：装一份当前版本到 Side（bundle 或 npm tarball，取决于目标 / 可用工具），然后以 `--no-open --port 0` 分离启动（`AGENT_DECK_STARTED_BY=attach`）。
4. 连上后先交换帧：`ready`（`{schema, version, build, startedBy, machine}`）、`hb` 心跳、`running`、`push`、`message`、`git`、`db`（Data endpoint 中继帧）。帧 schema 是 `[2,2]`，不兼容旧 Side（旧 Side 在 Settings 提示需要更新，沿用 `side.updateRemote` / 更新流程后重新附着）；不重叠即版本不匹配（`remoteOlder` → 可 `side.updateRemote` 让 Side 更新；本侧更新则提示另一侧更新），不做 `[1,x]` 降级分支。
5. **Configured Side 的生命周期**：Hub 启动时按 `sides.json`（`start !== false` 或 `update: false` 等）与 `side-attached.json` 自动启动并附着；关掉 “Start with Agent Deck”（`start: false`）的 Side 只保留配置，Hub 启动时仅对上次 attached 的 Side 做 attach-only（`setup: "never"`），不启动新 Hub；手动 Retry（Settings › Sides）可再次启动。心跳、断线重连（2s / 5s / 15s / 30s）、宽限期与 Configured Docker Side 的容器重新运行轮询照旧；这些只作用于 Configured Side。

## attach socket 与信任

- 每台 POSIX Hub 都在 `<configDir>/attach.sock` 接受同用户的附着的 Hub（拿不到 `<configDir>` 时退到 `$XDG_RUNTIME_DIR/agent-deck-attach.sock` 或 `/tmp/agent-deck-<uid>/attach.sock`）；socket 权限 0600。
- attach 管道上的每台 Side 是**不可信输入**：帧逐行校验（`side-frame.ts`，含 `db` 中继帧与 `data` 长度 / base64 校验），未知帧丢弃并记日志。
- Side 的安装位置：`$HOME/.local/share/agent-deck/side`；bundle 缓存 `$XDG_CACHE_HOME/agent-deck/side`。Docker 的 Node 二进制在用户电脑上下载并按 checksum 校验后拷进容器（见 `THIRD_PARTY_NOTICES.md`）；装不上 bundle 时退回 npm tarball。
- 被附着启动的 Hub 在没 Hub 附着、没浏览器连接、没回合在跑时 30 分钟后退出（**Grace period**，`SIDE_GRACE_MINUTES`）；用户自己启动的 Hub 不会。用户在本机自己启动一个 Hub 时，先前被附着启动的那个会**退休**（`ctl/retire.ts`）。

## 请求路由与按 Side 拉取

- **`session.list` 按 Side 拉取，不再 fanOut 合并**：`session.list` 路由类是 `named`。`side` 缺省或 `"local"` 只返回 Hub 本机列表（结构、排序、delta / version 与原行为一致；`since` 不传或由浏览器按目标维护）；`side: <sideId>` 经 Hub 转发给该 Side（`since` 一并转发），只返回该 Side 的会话、项目、worktree、recent、origins 等。Hub 收到 Side 的列表回复后把 Session ID 登记到 `sessionSide`（本地 ID 优先；多 Side 声称同一未认领 ID 记为 contested，沿用 claim / clash 规则并过滤掉 Side 不拥有的行），同时学习该 Side 的 cwd 供旧请求兜底。`ListResult` 不再携带全量 `sides` / `docker` / `ssh` 发现字段，也不再使用 `side-lists.json` 缓存；离线的 Configured Side 请求返回 `side_not_ready`，未知 / 未配置 ID 返回 `unknown_side`，正常界面不显示缓存会话。
- **Side 管理消息（全部 `hub` 路由）**：

| 消息 | 回复 / 行为 |
|---|---|
| `side.list` | `SideListResult { sides }`，本机 `local` 行在首（带 `hostname`），其后是 Configured Side 的 `SideInfo`（state、machine?、blocked? { reason, message }、mismatch?、update / updatePending、missing 等）；未配置候选与 Self 不出现在这里 |
| `side.discover` | Settings 专用只读发现 + 握手：`SideDiscoveryResult { candidates }`（已过滤失败与 Self，按机器指纹合并别名，含 `agentDeck` 探测结果）；不安装 / 启动 / 写入 |
| `side.check` | 只读检查：`SideCheck { verdict, reason?, message?, key, facts }`；`facts.tmux` / `facts.clis` 报告 tmux 与受支持 CLI；`tmux_missing` / `cli_missing` 为 blocked |
| `side.start` | 先 `side.check`，tmux / CLI blocked 拒绝（`side_failed`）；`setup` 取 `never` / `needed` / `force`；保存 / 启动 / 附着，ready 时回复 `{}`，失败回复 `side_failed` |
| `side.prefs` | 设置 `start`（Start with Agent Deck；保存 / 取消保存，`false` 仍保留 Configured）与 `update`（自动更新） |
| `side.updateRemote` | 对旧 schema / 旧 build 的 Side 运行更新后重新附着 |
| `side.remove` | 移除 Configured Side 并清 Hub 记录、runtime、Data endpoint 映射 / relay / watcher；未知 Side 返回 `unknown_side` |
| `ssh.add` | 往 `AGENT_DECK_SSH_CONFIG`（或默认 ssh config）写 Host 块，返回 `{ side: "ssh:<alias>" }`；新主机成为 Settings 候选 |

- **显式 `side` 优先**：可转发类（`session` / `sessionOrPath` / `path` / `terminal` / `named`）优先使用显式 `side`；未知 `side` 返回 `unknown_side`（不回退路径或 Hub），已知但离线返回 `side_not_ready`；未显式指定且同一路径被多个 Side 声称返回 `side_conflict`；仓库根目录在 session cwd 之上时按唯一所属 Side 推断。`machine.*`（`explicit` 类）必须显式给 `side` 且 ready。`fs.copy` 与 `settings.get` 是 `named`；`fs.watch` / `push.focus` 是 `fanOut`（`fs.watch` 带显式 `side` 时只发给该 Side；`push.focus` 按归属过滤 `sessionId` / `covered`）。会话真实身份是 `(side, sessionId)`，用户可见 UUID 不变。
- **TUI 会话路由**：`tui.create` → `path`；按 sessionId 的 `tui.attach` / `tui.detach` / `tui.restart` / `tui.close` / `tui.rename` / `tui.delete` / `tui.imagePaste` → `session`；`tui.transcript` / `tui.transcriptPrompts` / `tui.context` → `sessionOrPath`（外部会话可用 cwd 寻址）；`tui.image` / `tui.transcriptMedia` → `sessionOrPath` + Hub 媒体代理 hook。`tui.attach.result` 是已转发 `tui.attach` 的特殊回复：校验 reqId / 请求类型 / sessionId / 形状，清理 pending 并 claim `(side, sessionId)`，再带 `side` 发给浏览器。`tui:<sessionId>` 的 `terminal.input` / `terminal.resize` 按会话归属解析到 Side，不依赖全局 `terminalSide` 预登记。Side Shell Terminal 的 `terminal.*` 接受显式 `side`；转发的 `terminal.create` / `terminal.list` 回复里每个 `TerminalInfo` 带 `side`，Hub 本机回复不带。
- **事件与推送**：Side 转发的 `reply`、`error`、`fs.changed`、`sessions.changed`、`sessions.search.result`、`project.clone.progress`、`terminal.output/exit/geometry`、`tui.attach.result`、`tui.state`、`permission` / `permission.resolved`、`transcript.changed`、`settings_changed` 带来源 `side`；属于其他 Side 或 contested 的事件被丢弃，`sessions.changed { deleted }` 只保留属于该 Side 的删除，否则退化为普通刷新。Side `push` 帧经 Hub 转发时带来源 `side`（覆盖嵌套值；会话已归属其他 Side 则丢弃）；`PushPayload.side` 随通知进入 Service Worker 点击：已有标签页收 `postMessage { type: "open", sessionId, side }`，否则打开 `/?side=<side>#<sessionId>`，应用切到对应 Side 并保留离线 Side 的 tab 身份。未知 Session ID 仍用 `session.ids` 懒查找（只向 Side 问 ID，不暴露其他 ID）并把归属缓存。
- **媒体代理**：`tui.image` / `tui.transcriptMedia` 在 Side 上生成的媒体 URL 由 Hub 重新签发并代理字节（与 `fs.media` 的 Side 代理一致）：Hub 校验 Side URL / mime / size / head，签发自己的 `/media/<nonce>/...`，每个 GET 经 Side `media.read { nonce }` 读取分片；`media.read` 的 `nonce` 变体是 Hub 转发专用，浏览器直读被拒绝。浏览器只访问 Hub 的 `/media/...`。`fs.upload` 走 `sessionOrPath`，Side 会话的图片上传落到该 Side 自己的 `uploads/`，本机上传保持本地。
- **兼容兜底**：旧请求仍可按 `cwdSides` / `pathSide` 推断归属（已认领 cwd、仓库父目录唯一归属）；会话作用域的新请求携带显式 `side`，不再依赖它。

## 会话与工作台隔离

- 侧栏顶部有 **Side selector**：选项为扁平的 **本机（Hub）** 与就绪的 **Configured Side**，本机显示为“Hub”（tooltip / 副标题带 hostname），只是普通第一项、不单独分组；默认本机，按浏览器以独立键 `agent-deck.sidebarSide` 记住上次选择。Open Project 使用侧栏当前选择的 Side，不再单独选择。切换后侧栏的项目、会话列表、搜索、Needs attention、Clean up、新建 worktree、项目设置、移除项目等全部只作用于当前选中的 **本机（Hub）** 或 **Side**。
- **Hub 本机的会话只在“本机（Hub）”视图出现**，不与 Side 会话混排；不再做跨 Side 的项目 / 会话合并（没有合并组与 `multiSide`；列表里的 `origins` 只是该列表所属目标自己的仓库来源信息）。
- 本机与多个 Side 的 Session tab 可以同时打开；每个 tab 在 `agent-deck.tab-meta` 保存所属 `side` 与标题快照（`agent-deck.tabs` 仍是旧格式的 `string[]`）。Side tab 显示 Side badge 与工具提示里的 Side；Side panel / Bottom panel / Pane sheet / Tool view 跟随 active tab 的所属侧；从通知、侧栏或深链打开 Side 会话会自动把 Side selector 切到对应 Side。
- New session 草稿按所属目标隔离：本机 prompt 草稿键为 `new`，每个 Side 为 `new:<side>`；项目 cwd / 标题草稿也随当前选中的本机（Hub）或 Side 保存。项目选择器只列当前所选目标的 Project / Worktree；Open Project 跟随侧栏当前选择的 Side，不提供单独的 Side 选择器；跨 Side 复制目标选择器与侧栏、Tool view 页头共用同一个扁平的 Side 列表组件，只提供本机（Hub）与就绪的 Configured Side，本机显示为“Hub”（tooltip 带 hostname），不单独分组，不提供 Manage Sides 入口；管理统一走 Settings › Sides。
- **离线行为**：Configured Side 掉线 / blocked / removed 后从正常选择器移除，只在 Settings 显示状态、原因与 Retry / Update；已打开的该 Side 会话 tab 保留身份与标题（来自 `agent-deck.tab-meta` / 缓存行），显示 `tab-offline` 遮罩与状态 / 可用的 Retry / Update 按钮，不渲染假的可操作会话；Side 回来后重新拉取该 Side 的行与标题并重新 attach。不显示缓存会话列表；daemon 不再使用 `side-lists.json` 缓存或合并其他 Side 的列表。

## 能力对等

- **Side 上的 TUI Session**：与 Hub 对等（TUI / Transcript 两种模式、外部会话 Resume / Continue、Missing-cwd 换目录 Resume、worktree、hooks 状态、推送、图片粘贴 / 预览、transcript 媒体代理、Shell Terminal 各 pane）。Side 必须有 tmux 与对应 CLI；`side.check` 报告 tmux 与各 CLI 是否存在 / 版本；只缺某个 CLI 时该 CLI 的创建 / 恢复返回缺失错误，不影响其它 CLI。`tui.*` 路由、`tui.attach.result`、`tui:<sessionId>` terminal 归属、媒体代理 `media.read { nonce }` 与事件过滤见上。
- **右侧栏与 Bottom panel**：Files、Changes / Git、Work、Shell Terminal、Project Databases、Addon pane 对 Side 会话可用；请求显式携带当前会话所属 `side`（`withSide`），Side 必须 ready，否则返回 `side_not_ready` / `unknown_side` 等明确错误。Files / Git / Work / Shell Terminal / Project Databases 的组件把结果按 `(side, cwd)` / `(side, project)` 分开缓存，不混用本机与 Side；Shell Terminal `TerminalInfo.side` 标识所属 Side，重连后按所属 Side 重新 list / attach 并显示 Retry。
- **Addons**：仍由 Hub 安装、批准并在浏览器 iframe 中运行；addon pane 的桥接 `init` 上下文补充当前会话的 `side` 与 `cwd`（band / render 帧为空字符串）；v1 桥只有 `session.read` / `prompt.insert` / `ui.*` / `log` / `net:`，没有 addon 发起的 daemon 文件 / git / 会话请求类型；addon 不在 Side 上单独安装或列出。
- **Databases**：`databases.*` 是 `named` 路由；Side daemon 用自己机器与 Project 发现 Machine / Project Data source，返回原始来源、连接 descriptor（默认不含密码）与允许的 `projectCwds`；**Data endpoint 仍由 Hub 分配和监听**（Hub loopback / Tailscale），连接字节经 Side 管道的 `db` 中继帧转发到 Side 上的目标 source——Docker / WSL / SSH 统一走这条路径，不要求 Side 暴露端口或配置 Tailscale。Hub 的 endpoint store 用 `side:<encodeURIComponent(sideId)>:<sourceKey>` 命名空间键；descriptor 的 `endpoint` 始终是 Hub endpoint，`host` / `port` 是目标在所属 Side 上的地址；`includePassword` 仅在显式 `true` 时由 Side 返回密码。Side 的 Project 来源与已保存映射按 Side roots（`projectCwds`）过滤；离线 Side 返回 `side_not_ready`，非法 Side 回复返回 `bad_side_reply` 且不影响 Hub 本机。Remove Side 会清掉该 Side 的 Hub 映射、relay / watcher 并退休端口。Project Databases 只显示当前会话所属 Side 的当前 Project 来源；Tool view 的 Databases 面板跟随页面级 Side 选择器（选 Side 时显示该 Side 的 Machine 来源，选本机时保持 Hub 本机行为；只显示 Machine 区，Project 来源归工作台 Project Databases Pane，ADR-0047）；浏览器只访问 Hub 的 endpoint 地址，Host-local / Remote browser 门禁与 Deep link 规则不变。
- **凭据与设置**：Side 会话使用 Side 自己的 CLI 登录 / 环境与 Side daemon 的 settings；Hub 的 Claude / Codex 账号等秘密不复制到 Side。非秘密段沿用现有 `SETTINGS_SCOPE` / `sideSettings` 同步规则（只对被附着启动的 Side）：同步 `notifications` / `power` / `performance` / `history` / `sessions`（含 `defaultCli`）/ `workflow` / `jira` / `git` / `projects` / `labels` / `app`，`claude` / `codex` / `launcher` / `editor` 留在 Hub；`projects.overrides` 只把该 Side 自己的条目作为 `local` 发给它并去掉 `account`。Project 覆盖（CLI 等；Side 项目不提供 Workflow action CLI 覆盖）与默认 CLI 在 Side 项目上的解析与 Hub 一致；`settings.set` / `settings.project` 后重新同步到已附着启动的 Side。

## 设置与数据

- 设置里标为同步的段（`SETTINGS_SCOPE`）只推给**被附着启动的** Hub（`startedBy: "attach"`）；用户自己启动的 Hub 不接收（`sides.ts`）。
- 每个 Side 有自己的一份 config 目录与 tmux socket：会话、终端、历史、数据库来源等都在那台机器上；Hub 只存 Side 配置（`sides.json` / `side-attached.json`）、Agent-deck 标签、项目 overrides 与状态。
- 数据库凭据不落盘；Data endpoint 映射与 relay 在 Hub 的 `data-endpoints.json`（本机裸 key，Side 为 `side:<encoded sideId>:<sourceKey>` 命名空间）；Side 侧只提供来源与连接 descriptor，不写自己的 endpoint store；Remove Side 会清掉该 Side 的 Hub 映射并停止 relay / watcher、退休端口。

## 浏览器信任边界

- **Host-local browser**（在 Hub 本机、经 loopback 连上来）：Hub 从真实连接判定，并把这个信任带给 Side。只有它拿到 **Tool view** 里整机的 Filesystem 和 **HOME Terminal**。
- **Remote browser**（Tailscale、LAN、另一台机器）：只能看每个 Side 允许的根目录（allowlist）。
- **Filesystem 区域**（**Tool view** 主区域，按页面级 Side 选择器打开，`machine-fs/`、`machine-policy.ts`）：无论 Host-local 整机还是 Remote allowlist 策略，顶部栏与面包屑外观保持一致——不显示 “Whole machine / Allowed folders” 这类范围徽标，路径统一按完整路径分段显示（`home / sakura / ...`）；策略差异只体现在可访问范围、越界保护与操作能力上。
  - Host-local：以 `/` 为根，从该 Side 的 HOME 开始；界面不单列 `/` 根层（面包屑从第一层目录起算）；顶部路径（面包屑）承载层级，右侧 Contents 是当前目录列表，左侧是当前目录的上一级目录列表（例如路径为 `/home/me/code` 时，左侧是 `/home/me` 的目录列表，右侧是 `/home/me/code` 的目录列表）；切换目录时左侧父级列表随之更新，并高亮、滚动到当前目录所在行；左侧顶部是带搜索图标的筛选输入框（按名称筛选当前父级列表，不显示挂载点/只读/受保护徽标）；左侧列表和 Contents 里目录排在文件前，目录只用文件夹图标，文件类型图标只用于文件；符号链接目标路径在悬浮提示里显示，不在列表里另起一行；Contents 行右侧只显示文件大小与挂载点 / 只读 / 受保护 / 越界 / 循环 / 特殊徽标，修改时间放在行悬浮提示里（`YYYY-MM-DD HH:mm` 24 小时制），文件操作（Duplicate、Copy、Cut、Copy to、Move、Rename、Delete）与 Open in app 一起收在右键菜单里，不在行内常显按钮；顶部边界（整机 `/`、Remote 多 root 的 Roots 列表）没有上一级列表；除 Project 专属功能（Git pane、Work pane、git 标记、Timeline）外与 Files 一样。
  - Remote：只看 allowlist 根；多个根显示成合成 Roots 列表，进入某个 root 后左侧列 Roots 列表（上一级）并高亮当前 root；单 root 直接进入 root，顶部左侧显示合成 root 行（与 Host-local 父级列表外观一致，不读取根外目录）；面包屑与 Host-local 一样按完整路径分段显示（`home / sakura / ...`），位于 root 之上的祖先段仅展示、不可点击；Up 止于 root；HOME 快捷只在 HOME 位于根内时出现；不探不报根外任何东西（符号链接越界显示为越界项，不跟随）。
  - 窄屏（`< md`）：隐藏左侧父级列与父级筛选，只显示右侧 Contents/编辑器；目录操作栏仍显示在右侧列表上方，层级切换依靠面包屑、HOME 与 Up。
  - 始终保护：`/`、各挂载点、含挂载点的目录不可改名/删除/移动；`/proc`、`/sys`、`/dev` 只读且不参与搜索；正在被 TUI Session、正在删的 worktree、或打开的 Shell Terminal 使用的路径拒绝操作；跨挂载点移动（EXDEV）在 v1 拒绝。
  - 整机范围（allowlist 之外）的编辑不产生 Local history 快照。
- **HOME Terminal**（**Tool view** 底部 dock，界面标题 “Terminal”，按页面级 Side 选择器打开）：在 Side 的 HOME 里起 shell，同机浏览器共享；不是 tmux 持久；不出现在 Session 的 terminal 面板里。打开 Tool view 时工作台卸载，返回后恢复同一个 Side 的 shell 与浏览状态。
- 决策：ADR-0015（整机信任边界）、ADR-0023（Hub attach / Side）、ADR-0020（Tailscale）、ADR-0048（Side 全功能与发现）。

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

- 附着管道断了：Side 上的 Hub 和你 tmux 里的会话还在；状态显示 `reconnecting`，宽限期 30 分钟内可重连（重试间隔 2s/5s/15s/30s）。
- 离线 / blocked / 不可达的 Configured Side：从正常选择器移除，只在 Settings 显示状态、原因与 Retry / Update；打开过的 Side 会话 tab 保留 `tab-offline` 遮罩与标题快照（有可用动作时显示 Retry / Update），Side 回来后自动重连并重新拉取 / attach；不显示缓存会话列表。
- Remove Side 只清 Hub 的 saved / attached / configured / 运行时连接 / 缓存与该 Side 的 Hub Data endpoint 映射 / relay（端口退休），不停止、不删除该 Side 上的 daemon 与会话；Hub 标签与项目 overrides 保留，重新添加后可恢复看到该 Side 上的数据。
- SSH Side 重启 Hub 后重新附着到同一个 Hub（不重新启动会话）；`side-attached.json` 保留附着记录。
- Side 版本旧：帧 schema 不重叠（当前要求 `[2,2]`）→ 提示更新（`side.updateRemote`）或显示不匹配，不做 `[1,x]` 旧 Side 降级分支。
- Side 装不上（无 tar/gzip、HOME 不可写、无 Node.js）或缺少 tmux / 受支持 CLI：Setup 错误码（`AGENT_DECK_SETUP <code>`）给出可读原因；缺 tmux / 无受支持 CLI 的候选或 Configured Side blocked（`SideInfo.blocked`），不进入正常界面、不自动启动。
