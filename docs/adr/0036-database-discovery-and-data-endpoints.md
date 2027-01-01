# ADR-0036：Databases 发现与 Data endpoint

- 状态：accepted（2026-12-28）
- 关联：修订 [ADR-0020](0020-tailscale-remote-access.md)（`--tailscale` 从只 serve 443 HTTPS 扩展到按需 TCP Data endpoint）；关联 [ADR-0032](0032-open-in-app-browser-side.md)、[ADR-0037](0037-open-in-dbx-client-handoff.md)
- 修订：[ADR-0041](0041-session-only-main-area.md) 把 Databases 页面改为整页 **Tool view**（`/tools/databases`），不再是主区 standalone 标签；[ADR-0042](0042-unified-tool-view.md) 进一步把 Databases 改为统一 **Tool view**（`/tools`）的右侧面板，旧 `/tools/databases` 重定向到 `/tools`，扫描时机改为首次展开面板或 Refresh；下文第 1 条“主区域 standalone 页面 / 每浏览器复用一个标签”的承载方式以这两次修订为准，页面分区与 DBX handoff 规则不变。Tool view 的 Databases 面板分区由 [ADR-0047](0047-tool-view-databases-machine-only.md) 修订为只显示 Machine 区（Projects 类来源由工作台 Project Databases Pane 承载）；`databases.list` 协议与 Daemon 发现仍返回 Machine 与 Projects。[ADR-0048](0048-side-full-support-and-discovery.md) 进一步把 Side 纳入范围：`databases.*` 按 Side 转发、Side 发现自己的来源、Data endpoint 仍由 Hub 分配并中继，Tool view Databases 跟随页面级 Side 选择器显示该 Side 的 Machine 来源；v1 “只做 Hub 本机、不转发 Side”的表述由 ADR-0048 修订。

## 背景

数据库客户端 DBX 装在通过 Tailscale 连接的远程桌面客户端上，用户希望从 agent-deck 发现 WSL 宿主机上的数据库/消息服务、Docker 安装的服务，以及项目里的 compose / `.env` 等连接配置，再交给 DBX 远程连接。这里同时有三条约束：

- Docker 发布到宿主机的端口可能每次启动都变；没有发布端口的容器从 tailnet 不可达。
- 多个数据库和消息服务可能同时存在（PostgreSQL、MySQL、Redis、MongoDB、RabbitMQ 等），一个连接模型不够。
- DBX 在客户端，Daemon 不能在客户端启动它；数据库凭据不应由 agent-deck 持久化。

ADR-0020 的 Tailscale 只 serve 443 HTTPS，没有通用的 TCP 入口。v1 将这一范围扩展到按需分配的 TCP Data endpoint，详见下文。

## 决定

- **只做外部 handoff，不做内置 SQL 面板。** 新增独立的 **Databases 页面**（主区域 standalone 页面，每浏览器复用一个标签），固定分 **Machine** 和 **Projects** 两区；Project 菜单提供跳转到该 Project 区块的入口。页面打开或刷新时扫描，不做后台常驻监视。
- **v1 范围**：Linux / WSL Hub 本机的 Machine 发现（宿主监听端口 + Docker），以及所有 POSIX Hub 本机的 Project 配置发现；v1 不转发 Side，不扫 Side 项目，macOS / Windows 原生 Machine 扫描以后补。v1 支持 PostgreSQL、MySQL/MariaDB、Redis、MongoDB、RabbitMQ。
- **Machine 发现**：
  - 宿主服务：查 Linux 监听端口，做有界并发协议握手确认（PostgreSQL `SSLRequest`、MySQL server greeting、Redis `PING`、MongoDB `hello`/`isMaster`、RabbitMQ `AMQP` 头），单次超时 300–500ms；只列 TCP 可达服务，不自动读系统配置里的密码，凭据由用户在 DBX 填或由唯一匹配的项目配置提示。
  - Docker：`docker ps` / `docker inspect` 读容器、compose labels、环境变量和端口映射；按容器端口映射、镜像名和 env 识别 kind；同容器多端口按服务默认端口选（如 RabbitMQ 选 5672，忽略 15672 管理口），协议不明确时再握手确认。密码只从 `POSTGRES_*`、`MYSQL_*`、`MONGO_INITDB_*`、`REDIS_PASSWORD`、`RABBITMQ_DEFAULT_*` 等已知 env 读取；`*_PASSWORD_FILE` v1 不深入容器读文件，标为缺少密码。没有发布到宿主机的端口标“未发布端口/不可达”；v1 不做 `docker exec` 隧道或 sidecar 代理。
- **Project 发现**：只对 Hub 本机已添加的 Project；对每个 Project 递归扫描最深 4 层，跳过 `.git`、`node_modules`、`.venv`、`vendor`、`dist`、`build`、`.cache`、`.claude/worktrees`，不跟随符号链接，单项目最多 100 个 compose 文件；匹配 `docker-compose*.yml/yaml` 与 `compose*.yml/yaml`，每个文件独立列出、不做多文件合并。读取 compose 同目录 `.env`、compose 声明的 `env_file`（相对 compose 文件解析）以及 Project 根 `.env` 作为兜底；`${VAR}` 只用这些文件插值，不读 Daemon 的 shell 环境、不执行 compose。compose 里声明但未运行的 service 也列出并标未运行；v1 不单独扫 Git worktree。
- **Data source 身份与合并**：`docker:<container>`、`compose:<composeProject>:<service>`、`host:<kind>:<port>`、`project:<cwd>:<composeRel>:<service>`。运行中的 compose service 与对应容器共享同一个 Data source / endpoint，Machine 与 Projects 两区都展示但 DBX 里不产生两条不同端口的连接；宿主服务不自动读系统密码，只有恰好一个 Project 配置按同 kind + 同 port 匹配时才提示可从该配置取凭据，多个匹配不猜。
- **Data endpoint**：只有 `--tailscale`（或 Launcher 保存的 Tailscale 开启）时才可用；未开启时仍可发现来源，但 Open in DBX / Copy DSN 禁用并提示。
  - 映射存 `<configDir>/data-endpoints.json`（0600，Hub 本地，不进同步的 `settings.json`）：`version`、`nextPort`、按 source key 索引的 endpoint 记录和 `retired` 端口列表。
  - 端口范围 `15432–16383`，单调分配；**Forget 后永久退休、绝不复用**，避免 DBX 保存的连接以后连到别家。只在第一次 Open / Copy DSN 时分配；不可达来源不分配。
  - Daemon 在 loopback 监听固定端口，每个新连接时现查该 source 当前实际端口（宿主服务端口或 `docker port` 映射）并双向转发；因此容器重启换端口后固定入口仍有效，容器端口绑 `0.0.0.0` 还是 `127.0.0.1` 都能连。
  - 每个 endpoint 由独立的 `tailscale serve --tcp=<port> tcp://127.0.0.1:<port>` watcher 持有；Daemon 重启后按映射自动重建 relay 与 watcher，停机时释放全部 watcher。DBX 里写的地址是 `<hub-tailnet-hostname>:<固定端口>`。
- **凭据边界**：`databases.list` 从不返回密码；`databases.connection` 默认 `includePassword=false`，只有显式 true 才返回密码；agent-deck 不持久化数据库凭据，连接与密码最终归 DBX。

## 取舍

- 固定 tailnet 入口 + Daemon relay：DBX 里保存的连接跨容器重启有效，也覆盖只绑 `127.0.0.1` 的宿主服务；代价是 Daemon 要管理非 HTTP 的 loopback 端口和多个 `tailscale serve --tcp` watcher，ADR-0020 的适用范围扩大。
- v1 只做五个引擎和 Linux/WSL Hub：先把探测、DSN 和生命周期做稳；其他引擎、macOS/Windows 原生扫描和 Side 转发留后续。
- 不给未发布端口的容器做隧道、不自动抓系统配置密码：减少攻击面和凭据处理边界；代价是部分来源显示不可达/缺密码。
- 端口不复用：需要 `data-endpoints.json` 保留 retired 记录，但避免保存的 DBX 连接指向错误的服务。

## 后果

- 新消息：`databases.list`、`databases.connection`、`databases.forget`，v1 全为 `hub` 路由。
- `tailscale.ts` 增加按 endpoint 管理 `serve --tcp` 的 watcher；新增 `data-endpoints.json` 与 databases 模块/页面。
- 测试需覆盖协议探测、compose 递归与 `.env` 插值、source 合并、端口分配/退休、relay 动态端口解析、Tailscale 未开启与无权限、Remote browser 行为。
- 文档：`docs/architecture/databases.md`、`overview.md`、`protocol.md`、`sides.md`、`docs/reference/ops.md`、`settings.md`。
