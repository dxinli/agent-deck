# ADR-0037：Open in DBX 由客户端发起，Remote browser 可使用 Databases

- 状态：accepted（2026-12-28）
- 关联：修订 [ADR-0032](0032-open-in-app-browser-side.md) 的信任边界（Remote browser 可用 Databases 与客户端 URI，但仍禁止在 Hub/Side 启动应用）；前置 [ADR-0036](0036-database-discovery-and-data-endpoints.md)

## 背景

DBX 0.6.85 是桌面应用，支持 `dbx://connection/new` 等深链（同系列还有 `dbx://open`、`dbx://settings/ai/new`、`dbx://plugins/install`，连接字段包含 `one_time`、`save_password` 等）；它安装在通过 Tailscale 远程连接的桌面客户端上，不是 Hub/Side 机器上。浏览器无法在客户端启动任意进程，只能用 URI scheme 交给 DBX。

ADR-0032 规定只有 Host-local browser 能让 Daemon 在 Hub 机器启动应用，Remote browser 只能打开本机 VS Code / Cursor。数据库连接不是文件路径，但 Remote browser 必须能列出 Hub 本机的 Data source 并跳客户端 DBX，否则这个功能在远程桌面客户端场景不可用。

## 决定

- **永远由浏览器所在设备跳 `dbx://`，Daemon 不启动 DBX。** Host-local browser 也可以跳本机 DBX；客户端 DBX 经 Tailscale 连 Data endpoint（ADR-0036）。v1 只面向桌面 DBX；Android/移动端不做配套，不新增移动端流程。
- **默认 Open in DBX 只传元数据**（kind、host、port、user、database、vhost、name 等），不传密码；不加 `one_time`，连接保存与凭据归 DBX。读到密码时另给显式的 **Open in DBX with password**，只有用户点击才把密码放进当次深链；agent-deck 不落盘。Copy DSN 默认不带密码，另设 **Copy DSN with password**。
- **深链构造集中在单一 adapter**：Daemon 返回结构化 descriptor，浏览器用 `packages/protocol` 的纯函数生成 DSN 和 `dbx://connection/new?...`。精确 query 参数以 DBX 0.6.85 的 smoke test 为准；打不开时提示并保留 Copy DSN 兜底。`one_time` 不默认使用。
- **信任边界**：已认证的 Remote browser 可以列出 Hub 本机 Data source、按需分配 Data endpoint、触发客户端 DBX 打开；Project 配置只对当前浏览器允许的 roots 内的 Project 可见；密码只在显式动作中经已认证 WebSocket 下发。`fs.openExternal` / `machine.openExternal` 的 ADR-0032 门禁不变：Remote browser 仍不能让 Hub/Side 启动 DBX 或任意应用。
- **失败与空状态**：无 Tailscale 时禁用 Open/Copy 并提示；端口冲突、Docker 无权限、来源不可达、compose service 未运行、缺少密码、不支持的引擎都有明确状态和下一步；Forget 需确认且只删除 endpoint 映射。

## 取舍

- 客户端 URI 而不是 Daemon 启动：适配 Remote browser 与 Tailscale 客户端场景，不依赖 Hub 有桌面；代价是客户端必须安装 DBX，且深链兼容性由 DBX 版本决定。
- 默认不带密码、显式按次下发：避免密码进入常规 UI / URL 流程；代价是多一步操作。
- 不在本功能中内置 SQL 客户端：与 ADR-0032 的哲学一致，SQL 工作交给 DBX。

## 后果

- `databases.list` 不返回密码；`databases.connection` 增加 `includePassword`（默认 false）；前端新增 Databases 页面与 Open in DBX 动作。
- 新增 DBX 深链 adapter 和 DSN builder 的契约测试；在真实 DBX 0.6.85 上做 smoke test。
- 不改变 `fs.openExternal` / `machine.openExternal` 的 `not_local` 行为；新增 Remote browser 使用 `databases.*` 的测试。
- 文档与 `CONTEXT.md` 的 `Open in DBX` 术语同步。
