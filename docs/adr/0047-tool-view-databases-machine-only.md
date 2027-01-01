# ADR-0047：Tool view 的 Databases 面板只显示 Machine 区

- 状态：accepted（2027-01-01）；已实现
- 修订：[ADR-0036](0036-database-discovery-and-data-endpoints.md) 第 1 条中 Machine / Projects 两区的页面表达；[ADR-0042](0042-unified-tool-view.md) 第 1 条 Databases 区域“沿用现有 Machine / Projects 两区”与第 2、5 条的项目区块定位；[ADR-0043](0043-merge-side-panes-and-project-databases.md) 中“`/tools` 的 Databases 面板保持不动 / 整机 Tool view 保持现状”的表述
- 关联：[CONTEXT.md](../../CONTEXT.md)、`docs/architecture/databases.md`、`docs/architecture/overview.md`
- 修订：[ADR-0048](0048-side-full-support-and-discovery.md) 在保留 Databases 面板只显示 Machine 区的前提下，让页面级 Side 选择器作用于 Databases（选 Side 时显示该 Side 的 Machine 来源，选本机（Hub）时仍是 Hub 本机）；Project 类来源仍只由工作台 Project Databases Pane 承载，Tool view 仍不列 Projects。

## 背景

工作台的 **Project Databases** Pane（ADR-0043）已经承载当前 Project 的 Project 类 Data source；但 Tool view 的 Databases 右侧面板仍按 ADR-0036 / ADR-0042 同时显示 **Machine** 与 **Projects** 两区，并与 `/tools` 的 Project 深链接定位绑定。Tool view 的 Databases 面板是 Hub 本机的整机工具，Project 类来源应只在工作台的 Project Databases Pane 出现，避免同一批 Project 配置在两个入口重复展示，也避免把与当前 Project 无关的整机工具和项目级视图混在一起。

## 决定

1. **Tool view 的 Databases 面板只显示 Machine 区。** 保留 Machine 扫描、Refresh、Open in DBX、Copy DSN、Forget、Tailscale 提示与 Docker 容器 / 宿主服务分组；不渲染 `databases.list` 的 projects 字段，也不再按 Project 分组或提供 Project 区块定位。面板仍默认收起，首次展开扫描，之后靠 Refresh；只针对 Hub 本机，不读页面级 Side 选择器。
2. **`databases.list` 协议与 Daemon 发现不变。** 仍返回 Machine 与 Projects 供工作台 Project Databases Pane 使用；Project 类来源继续受当前浏览器 roots 限制。Tool view 只是不展示 `projects`。
3. **入口与旧深链接。** 项目菜单的 Databases 跳转与 `databases.open` 继续打开工作台 Project Databases Pane（ADR-0043）。旧 `/tools/databases?project=…` 仍重定向到 `/tools` 并展开 Databases 面板，但不再滚动或聚焦 Project 区块；`?project=` 作为兼容输入保留在路由解析中。

## 被拒绝的方案

- **同时在 Tool view 与 Project Databases 展示 Project 类来源**：重复展示且职责不清；Project 来源已有项目级入口。
- **移除 `databases.list` 的 projects 字段或 Daemon 的 Project 发现**：Project Databases Pane 依赖它。
- **让 Tool view Databases 跟随页面级 Side 选择器或按当前 Project 过滤**：超出本次范围；Side 支持由独立 ADR 处理。

## 后果

- 代码：`packages/web-svelte/src/databases/databases-panel.svelte` 只渲染 Machine 区，移除 Projects 区块、Project 分组、目标定位与 `projectTarget`；`packages/web-svelte/src/shell/shell-tool-view.svelte` 不再传递 `projectTarget`，旧 project 深链接只触发展开与重扫。
- 文档：更新 `CONTEXT.md`、`docs/architecture/databases.md`、`docs/architecture/overview.md`、`docs/architecture/sides.md`、`docs/reference/ops.md`、`docs/reference/settings.md` 以及 ADR-0036 / 0042 / 0043 的修订说明。
- 测试：覆盖 Tool view Databases 只显示 Machine 且隐藏 `databases.list` 的 Project 来源；旧 project 深链接仍展开并重扫 Databases 面板；Project Databases Pane 只显示当前 Project 的回归不变。
