# ADR-0048：Side 全功能支持、按 Side 隔离与握手发现

- 状态：accepted（2026-12-31）
- 关联：修订 [ADR-0002](0002-tmux-persistence.md)（TUI Session 的 cwd 与执行只限 Hub 本机）、[ADR-0023](0023-hub-attach-and-sides.md)（Side 的能力范围、发现与协议兼容）、[ADR-0036](0036-database-discovery-and-data-endpoints.md)（Databases 只做 Hub 本机与 Data endpoint 归属）、[ADR-0042](0042-unified-tool-view.md)（Tool view）、[ADR-0047](0047-tool-view-databases-machine-only.md)（Tool view Databases 只显示 Machine 区）；沿用 [ADR-0015](0015-whole-machine-filesystem-trust.md)、[ADR-0011](0011-tui-only-remove-sdk.md)、[ADR-0032](0032-open-in-app-browser-side.md)；[CONTEXT.md](../../CONTEXT.md)

## 背景

Side 原设计把同款 Daemon 跑在另一台机器（WSL 发行版、Docker 容器或 SSH 主机）上，Hub 按会话 / 终端 / 路径转发请求，并让 `session.list` 汇总所有 Side。TUI Session 迁移后 cwd 被限制在 Hub 本机，`tui.*` 全走 `hub`，Side 的会话无法打开；Side panel、Bottom panel、Tool view、Databases 与 Addons 只有零散或 Hub-only 支持。发现阶段把所有 Docker 容器与 ssh Host 都当 Side 展示，不做握手也不过滤 Self；文档与代码不一致。用户要求补齐 Side 能力，按 Side 清晰隔离且不影响 Hub 本机。

## 决定

- **Side 与 Hub 对等。** TUI Session 可由 Side daemon 拥有，Hub 按 `path` / `session` / `sessionOrPath` 转发 `tui.*`，终端归属按 `(side, sessionId)` 解析，媒体经 Hub 重新签发并代理；Side 上运行会话需要 tmux 与至少一个受支持的 CLI，`side.check` 报告 `facts.tmux` / `facts.clis`，缺 tmux 或无 CLI 的候选 / Side blocked，只缺单个 CLI 只阻止该 CLI 的会话；CLI 登录与账号凭据留在各自机器，非秘密设置按 `SETTINGS_SCOPE` 同步。
- **按 Side 拉取与隔离。** `session.list` 变为按可选 `side` 拉取的 `named` 消息（缺省 / `local` 为 Hub 本机），移除 daemon 侧列表缓存与跨 Side 合并；新增 `side.list`、`side.discover`、`side.remove`、`side.check` 与 `SideInfo.hostname` / `blocked`。侧栏顶部新增 **Side selector**，只显示 **本机（Hub）** 与就绪的 **Configured Side**；项目、会话、搜索与所有侧栏操作按所选目标隔离；本机与多个 Side 的 Session tab 可共存并记住所属 Side，离线 Side 保留 tab 遮罩；会话 / 工作台请求显式携带 `side`，`cwdSides` / 路径前缀仅作旧请求兜底。
- **发现、握手与生命周期。** Settings › Sides 是唯一发现与管理入口：`side.discover` 做只读握手（SSH / Docker / WSL + 不可逆机器指纹），失败与 Self 过滤、同指纹别名合并；Self 清除已有记录与该 Side 的 Hub Data endpoint；未安装候选只在 Add Side 出现；Configured Side 离线 / blocked 时只在 Settings 显示状态与 Retry / Update；Remove Side 只清 Hub 记录与 endpoint，不删除 Side 上的数据，保留标签与项目 overrides；升级保留现有 saved / attached 记录为 Configured Side，未保存候选隐藏。
- **Side panel / Bottom panel / Tool view / Addons / Databases。** Files、Git、Work、Shell Terminal、Project Databases 对 Side 会话显式路由；Addon 仍只安装在 Hub，init 上下文补当前会话的 `side` / `cwd`；Tool view 的页面级 Side selector 统一作用于 Filesystem、HOME Terminal 与 Databases（Databases 仍只显示 Machine 区，ADR-0047；Project 类来源归工作台 Project Databases Pane）；Side 的 Data source 由 Side 发现，Data endpoint 仍由 Hub 分配并监听、经 Side 管道中继字节，endpoint 存储按 Side 命名空间隔离。

实现细节见 `docs/architecture/` 的 [sides.md](../architecture/sides.md)、[protocol.md](../architecture/protocol.md)、[sessions.md](../architecture/sessions.md)、[databases.md](../architecture/databases.md)、[addons.md](../architecture/addons.md)、[overview.md](../architecture/overview.md) 与 [settings.md](../reference/settings.md)；测试门禁见 [docs/testing.md](../testing.md)。

## 被拒绝的方案

- **正常界面继续展示所有发现候选与离线 Side**：用户看到不可用机器却无法安装，且每次都被干扰；改为 Settings 管理添加与离线。
- **“握手通”要求 agent-deck 已运行**：无法发现与安装新机器；改为只读连通性 + 可选 agent-deck 探测，由用户触发安装。
- **Side 本地分配 Data endpoint**：Docker 不发布端口时不可达，SSH / WSL 也未必有 Tailscale；统一由 Hub 分配并中继。
- **保持 `session.list` fanOut 合并只在浏览器过滤**：隔离不彻底且仍向全部 Side 拉取；改为按目标拉取。
- **保留 `[1,2]` 旧 Side 兼容分支**：维护成本高；旧 Side 走现有更新流程。
- **缺单个 CLI 就禁止添加 Side / 自动安装 tmux 与 CLI**：前者过度限制，后者改动系统环境；改为 tmux + 至少一个 CLI 才可添加，缺单个 CLI 只阻止对应会话。
- **Side 上单独安装 Addons、继续跨 Side 合并项目 / 会话、Hub 继续以 OS 名作为选择器第一项**：与隔离、可达性与清晰区分冲突。

## 后果

- 协议：`session.list` 变 `named` 按目标拉取；新增 Side 管理消息及 `SideInfo.hostname` / `blocked`、`SideCheckFacts.tmux` / `clis`、`SideCheckReason.tmux_missing` / `cli_missing`、`PushPayload.side`、`media.read { nonce }`、`db` 中继帧、`TerminalInfo.side` 与 Side 命名空间 endpoint 键；Side frame schema 为 `[2,2]`，不做旧 Side 降级分支。
- daemon / web：`side-routes.ts`、`sides.ts`、Side 发现与生命周期、Side 会话与工作台 pane / dock / Tool view / Databases、Settings 与侧栏 Side selector 按上述实现；Hub 本机行为零回归，Side 故障不影响 Hub 本机。
- 文档：`CONTEXT.md` 新增 **Configured Side**、**Side candidate**、**Side handshake**、**Self**、**本机（Hub）**、**Side selector** 并更新相关术语；同步 `docs/architecture/*`、`docs/reference/settings.md`、`docs/testing.md`。
