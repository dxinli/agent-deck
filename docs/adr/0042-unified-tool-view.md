# ADR-0042：统一的 Tool view：三块区域、单入口、保留 Side 列表

- 状态：accepted（2026-12-30）；已实现
- 关联：修订 [ADR-0041](0041-session-only-main-area.md) 第 4 条（独立路由、头部与“不做三工具切换器”）与第 7 条的入口部分；修订 [ADR-0036](0036-database-discovery-and-data-endpoints.md) 的 Databases 承载方式；沿用 [ADR-0015](0015-whole-machine-filesystem-trust.md)、[ADR-0033](0033-filesystem-parent-column.md) 的 Filesystem / HOME Terminal 权限与界面；[CONTEXT.md](../../CONTEXT.md)
- 修订：[ADR-0043](0043-merge-side-panes-and-project-databases.md) 把工作台左侧栏的 Databases 按钮改为 Bottom panel 里的 **Project Databases** Pane，与这里 `/tools` 的 Databases 面板无关；本 ADR 的 `/tools` 页面、路由、协议与整机 Databases 面板保持不变
- 修订：[ADR-0047](0047-tool-view-databases-machine-only.md) 把 `/tools` 的 Databases 右侧面板改为只显示 Machine 区（Hub 本机 Docker 容器与宿主服务），不再显示 Projects 区或滚到 Project 区块；本 ADR 第 1 条 Databases 区域“沿用现有 Machine / Projects 两区”与第 2、5 条的项目区块定位以此为准，`databases.list` 协议与 Project Databases Pane 不变。[ADR-0048](0048-side-full-support-and-discovery.md) 让页面级 Side 选择器同时作用于 Databases 的 Machine 来源（选 Side 时显示该 Side 的 Machine 来源，选本机（Hub）时仍是 Hub 本机），并让选择器选项为本机（Hub）+ 就绪 Configured Side；“Databases 不受页面级 Side 选择器影响”的表述以 ADR-0048 为准。

## 背景

ADR-0041 把 Filesystem、HOME Terminal、Databases 各自做成独立整页 **Tool view**（`/tools/filesystem`、`/tools/home-terminal`、`/tools/databases`），入口分散在标题栏三个图标、手机抽屉三个图标、命令面板三条命令和左侧栏 Databases 按钮。三者实际是同一组整机 / 项目工具，分页面承载让入口和切换都割裂。用户希望改为一个入口、一个页面，页面内部布局沿用主工作台（主区域 + 底部 dock + 右侧面板），且都发生在 **Tool view** 里，不进入主工作台。

## 决定

1. **单一 `/tools` 路由的统一 Tool view。** 仍是整页路由，不是 tab、不是 **Pane**、也不在 **Main area**；打开时整个工作台卸载（会话继续在 tmux / Daemon 里跑），Back / Close 或浏览器历史返回后恢复先前工作台与 Session 快照（沿用现有机制）。页面内同时包含三块固定区域，仿工作台的 Main area / Bottom panel / Side panel：
   - **Filesystem**：主区域，始终显示；内部布局不变（左右两级目录列表、工具栏、面包屑、页内编辑器标签，见 ADR-0033、ADR-0015）。
   - **HOME Terminal**：可收起的底部 dock，复用工作台 Bottom panel 的尺寸拖拽与展开方式；界面标题为 `Terminal`（去掉旧 `Terminal (HOME)` 后缀）；内部沿用现有 shell 列表、终端视图与新建 shell 行为，仍只列出该 Side 的 `home` 归属 shell，不进入 Session 的 **Shell Terminal** pane。
   - **Databases**：可收起的右侧面板，复用工作台 side panel 的尺寸拖拽方式；内部沿用现有 Machine / Projects 两区、Refresh、Open in DBX、Copy DSN、Forget 与 Tailscale 提示；只针对 Hub 本机，不读页面级 Side 选择器。
2. **三块区域同时存在，不是一次只显示一个的切换器。** Filesystem 主区始终显示；Terminal dock 与 Databases 面板默认收起，页头各有一个开关；开合状态与尺寸按浏览器记忆（与工作台面板一致）。首次展开 Databases 面板时扫描，之后靠 Refresh；项目菜单跳转时自动展开、扫描并滚到对应 Project 区块。已展开过的区域在页面内收起时保持挂载（仅隐藏），保留各自状态（HOME Terminal shell、Filesystem 路径与编辑器标签、Databases 扫描结果）；离开页面时全部卸载。
3. **页头。** 保留 Back / Close 和标题 **Tools**；放一个页面级 **Side** 选择器，同时作用于 Filesystem 和 HOME Terminal（沿用现有 Side 列表与行为：多于一个 Side 时下拉，否则静态标签），Databases 不受影响；其余位置放 Databases 与 Terminal 两个开关。去掉单工具标题与每个区域各自的 Side 选择器。打开 Tool view 时的默认 Side 沿用现有 `machineSide`（当前 Session 的 Side → 草稿项目的 Side → 本机 local）。
4. **工作台入口合并为一个 Tools。** 标题栏一个图标替换原来三个图标；手机抽屉一个图标替换原来三个；命令面板一条 “Open tools” 命令替换原来三条（可绑定命令 `tools.open`，不设默认键）。入口始终可点；Filesystem / HOME Terminal 不可用或权限受限时，由页面内对应区域显示现有的不可用 / 权限提示，不再禁用整个入口。左侧栏（会话列表底部）的 Databases 按钮这次暂保留，后续再调整；项目菜单的 Databases 跳转保留为深链（落到统一页面的 Databases 面板）。
5. **URL 与深链接。** 规范地址只有 `/tools`；旧 `/tools/filesystem`、`/tools/home-terminal`、`/tools/databases` 和 `agent-deck open <file>` 生成的 `/tools/filesystem?side=…&path=…` 全部重定向到 `/tools` 并触发对应区域：Filesystem 定位 `path`、Terminal 展开底部 dock、Databases 展开右侧面板（项目跳转滚到对应区块）。`?side=` 保留，作用于 Filesystem 与 HOME Terminal。区域开合不写入浏览器历史；深链接重定向替换当前历史项，Back / Close 始终返回工作台。
6. **窄屏（`lg` 以下）。** 主区只显示 Filesystem；Terminal 与 Databases 由页头两个开关打开整屏面板 / 抽屉层，关闭回到 Filesystem（与工作台 Pane sheet 行为一致）。
7. **Side / Hub 不变。** Side 列表、Side 选择器的数据源、Hub / Side 概念与多机代码这次都不删，只统一承载与入口；是否简化或移除 Side / Hub 另行决定。

## 被拒绝的方案

- **保留三个独立 Tool view 路由和页面（ADR-0041 原方案）**：三个入口和三套页面头部割裂；用户希望一个入口、一个页面看到三个工具。
- **页内做三标签切换器（一次只显示一个工具）**：用户明确要三块区域同时存在，Filesystem 主区需要随时可用，Terminal 与 Databases 更像可收起的辅助面板。
- **Databases 放进左侧 Sidebar**：会与 Filesystem 自己的父级列表 / 筛选列争左侧空间，改为右侧面板。
- **这次一并删除 Side / Hub**：涉及约 3.8k 行多机代码、协议字段、测试与文档，而当前主要使用本机场景；保留 Side 列表与选择器，后续单独评估。
- **把 Tool view 放回工作台 tab / pane**：违反 ADR-0041 “Main area 只放 Session”的取向。

## 后果

- 文档：`CONTEXT.md` 更新 **Tool view**（单数统一页面）、**HOME Terminal**（底部 dock，界面标题 `Terminal`），新增 **Tools** 入口术语；同步 `docs/architecture/overview.md`、`sides.md`、`databases.md`、`protocol.md`、`docs/reference/settings.md`、`cli.md`、`ops.md`、`shortcuts.md` 与 `README.md`。
- 代码：`packages/web/src/tool-routes.ts` 收敛为 `/tools` 与旧路由重定向；`shell-tool-view.svelte` 改为页头 + 三区域容器，复用工作台 side panel / bottom panel 的尺寸与开合记忆；`app-pane-tab.svelte.ts` 与命令定义合并入口为 `tools.open`（保留 `openDatabases(projectCwd)` 深链语义）；`shell-header-actions.svelte`、`shell-sidebar.svelte` 合并标题栏与手机抽屉入口，右侧面板标题改为 `Terminal`；移除各单工具页面头部与按工具 Side 选择器。
- 测试需覆盖：`/tools` 单路由与旧路径、`agent-deck open <file>`、项目菜单跳转的重定向与区域触发；三区域默认收起、开关、记忆、隐藏保持挂载；页面级 Side 选择器对 Filesystem 与 Terminal 同时生效、Databases 不受影响；Databases 首次展开扫描；窄屏整屏面板；单入口（标题栏、手机抽屉、命令面板）与入口可用性；离开 / Back / 刷新恢复工作台；Side 列表与 Hub / Side 行为回归。
- ADR-0041 第 4、7 条由本 ADR 修订；ADR-0015、ADR-0036 的承载方式表述以本 ADR 为准；Side / Hub 相关 ADR（0020、0023 等）不变。
