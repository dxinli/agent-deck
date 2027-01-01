# Databases 与 Data endpoint

术语以 `CONTEXT.md` 为准：**Data source** 是被发现的数据库/消息服务，**Data endpoint** 是 Daemon 为它分配的稳定 tailnet 入口，**Open in DBX** 是在客户端设备打开 DBX 的 handoff。

## 范围（v1）

- **Machine**：运行该 Daemon 的机器（Hub 或 Side）上的宿主服务与 Docker 容器；**Projects**：该机器上所有已添加的 POSIX Project 配置。Hub 可按目标 Side 请求 `databases.*` 并由 Side 发现其来源（ADR-0048）；Hub 本机行为不变。Tool view 的 Databases 面板只展示 Machine 区，Project 类来源由工作台 Project Databases Pane 展示（ADR-0047）。
- **引擎**：PostgreSQL、MySQL/MariaDB、Redis、MongoDB、RabbitMQ。
- **客户端**：桌面版 DBX；Android/移动端不做配套。
- **不做**：内置 SQL 面板、未发布端口容器的隧道、自动读取系统配置密码、应用框架专属配置解析、compose 多文件合并、Git worktree 单独扫描。

## 发现

### Machine（Hub 本机）

- **宿主服务**：扫描 Linux `/proc/net/tcp{,6}` 监听端口（不查进程、不找安装路径），对有界候选做协议握手确认；只列 TCP 可达服务。
  - PostgreSQL：发 `SSLRequest`，只接受恰好单字节 `S`/`N`（避免把以 `S` 开头的 SSH banner 等误判为 PostgreSQL）。
  - MySQL/MariaDB：看 server greeting。
  - Redis：发 `PING`，看 `+PONG`。
  - MongoDB：发 `hello`/`isMaster`。
  - RabbitMQ：看 `AMQP` 头。
  - 单次超时 300–500ms，并发有上限；只开 Unix socket 的库不列。
  - 运行中的 Docker 容器已发布到宿主机的 loopback 端口不再重复列为宿主服务（宿主探测把 IPv6 通配映射为 `::1`、Docker 使用 `127.0.0.1` 时也按同一服务处理）。
  - 不自动读系统配置里的密码，凭据由用户在 DBX 填；只有恰好一个 Project 配置按同 kind + 同 port 匹配时才提示可从该配置取凭据，多个匹配不猜。
- **Docker**：`docker ps` / `docker inspect` 读取容器、compose labels、环境变量和端口映射。
  - 只读 `docker ps --filter status=running` 列出的运行中容器；单个容器 inspect 失败只记 warning，不中断整个 Machine 扫描。
  - 识别顺序：镜像名、已知 env 名、容器端口与发布端口；仍不明确时，仅对已发布到宿主机的端口做有界协议握手确认。
  - 同容器多端口按服务默认端口选（PostgreSQL 5432、MySQL 3306、Redis 6379、MongoDB 27017、RabbitMQ 5672）；RabbitMQ 忽略 15672 管理口，只发布管理口时标不可达（`unreachable` + `no_published_port`）；未发布端口优先于缺密码状态。
  - 密码只从已知 env 读取：`POSTGRES_*`、`MYSQL_*`、`MONGO_INITDB_*`、`REDIS_PASSWORD`、`RABBITMQ_DEFAULT_*` 等；`*_PASSWORD_FILE` v1 不深入容器读文件，标为缺少密码。
  - `databases.list` 只返回 `hasPassword` 与 `credentialSource`（环境变量名），永不返回值。
  - 没有发布到宿主机的端口显示“未发布端口/不可达”；v1 不建 `docker exec` 隧道或 sidecar 代理（Side 发现同样遵循此规则：端口需在 Side 机器上可达，Hub 只负责从 Hub endpoint 正常转发到该目标 host:port）。
  - `docker` 未安装（ENOENT）、引擎未运行、权限不足或命令失败时，Machine 扫描仍返回宿主服务结果，并通过 `docker` 状态给出原因与下一步。

### Side 上的发现

按目标 Side 请求 `databases.list` 时，Side daemon 用自己机器的宿主探测与 Docker 扫描发现 Machine 来源，并扫描它自己已添加的 Projects（只把落在 Side roots 内的 Project cwd 作为 `projectCwds` 返回）。Side 返回原始来源 / descriptor 与 `projectCwds`，由 Hub 校验（`databases-side.ts`）并叠加 Hub 拥有的 endpoint / Tailscale 状态；Side 不写自己的 endpoint store。规则与 Hub 本机一致：Side 上的容器端口必须发布到 Side 本机可达的 host:port（Hub 的 relay 经 Side 管道连到该目标，不建 docker exec 隧道，也不要求 Side 暴露端口或配置 Tailscale）；Side 上无法访问的容器端口同样显示不可达。

### Projects（Hub 本机已添加的 Project）

- 每个 Project 递归扫描最深 4 层；跳过 `.git`、`node_modules`、`.venv`、`vendor`、`dist`、`build`、`.cache`、`.claude/worktrees`；不跟随符号链接；单 Project 最多 100 个 compose 文件。
- 匹配 `docker-compose*.yml/yaml` 和 `compose*.yml/yaml`；每个文件独立列出，不做多文件合并。
- 变量来源：compose 同目录 `.env`、compose 声明的 `env_file`（相对 compose 文件解析，且不得越出 Project 根），Project 根目录 `.env` 兜底；service 内插值优先级为 `env_file` < compose 同目录 `.env` < 显式 `environment`，`${VAR}` 只用这些文件插值（支持 `:-`/`-` 默认值），不读 Daemon 的 shell 环境、不执行 compose。
- compose 里声明的 service 即使未运行也列出并标未运行；没有发布宿主端口的 service 标 `unreachable` + `no_published_port`；v1 不支持的引擎（如 Kafka、NATS）在名字/镜像可识别时标 `unsupported`（`kind: "other"` + `engine`；未发布端口时同时带 `no_published_port`）；只含普通应用 service 的 compose 不产生 Data source。
- compose 的 project 名取顶层 `name:`（缺省用 compose 文件所在目录名，按 Docker Compose 规则转小写）；与运行中容器合并时按 `/`-relative `composeRel` 归属到 Project，同一 `compose:<project>:<service>` 只保留一条。
- Project 配置只对当前浏览器允许的 roots 内的 Project 可见；超出 roots 的 Project 不出现，其已保存的 endpoint 映射也不出现在 `databases.list`，对它们的 `databases.connection` / `databases.forget` 返回 `unknown_source`。

## Data source 身份

| 来源 | key |
|---|---|
| 无 compose label 的 Docker 容器 | `docker:<container>` |
| 有 compose label 的运行中容器 / 对应 compose service | `compose:<composeProject>:<service>` |
| 只有配置、没有运行容器的 compose service | `project:<cwd>:<composeRel>:<service>` |
| Hub 本机宿主服务 | `host:<kind>:<port>` |

运行中的 compose service 与对应容器共享同一个 Data source / endpoint：Tool view 的 Machine 区显示实时容器，Project Databases Pane 显示当前 Project 的配置来源，两边都可用，但不会产生两条不同端口的连接。

Side 上的来源在 Side daemon 内仍用同一套 source key；Hub 的 endpoint store 用命名空间区分本机与 Side：Hub 本机键保持裸 `sourceKey`（如 `docker:app-postgres-1`），Side 键为 `side:<encodeURIComponent(sideId)>:<sourceKey>`（如 `side:wsl%3AUbuntu:docker:app-postgres-1`）。

## Data endpoint

### 存储

`<configDir>/data-endpoints.json`（0600，Hub 本地，不放进同步的 `settings.json`）：

```json
{
  "version": 1,
  "nextPort": 15433,
  "endpoints": {
    "docker:app-postgres-1": { "port": 15432 },
    "side:wsl%3AUbuntu:docker:app-pg": { "port": 15433 }
  },
  "retired": []
}
```

- 端口范围 `15432–16383`，单调递增分配。
- 只有第一次 Open in DBX / Copy DSN 才分配；不可达来源（未发布端口、compose service 未运行、探测失败）不分配。
- `missing_credentials`（容器端口已发布、只是密码在 `*_PASSWORD_FILE` 里）仍可分配，因为 Copy DSN 默认不带密码；已分配后即使来源暂时停止也保留映射，恢复后 relay 重新可连。
- 分配失败或端口被占用时把 `nextPort` 推进到下一个候选，避免反复撞同一个端口；端口范围耗尽返回 `port_range_exhausted`。
- Forget 只删除 endpoint 映射并把端口放入 `retired`；端口永不复用给别的 source，避免 DBX 保存的连接以后悄悄连到别家。`side.remove` 会清掉该 Side 的全部 Hub endpoint 映射与 relay / watcher，并把它们的端口记入 `retired`。
- Daemon 启动时按已保存映射自动重建 relay 与 watcher（包括 Side 命名空间映射）；除页面操作外不需要重新打开页面。优雅停机释放全部 relay 与 watcher。
- 单个 endpoint 的端口冲突或 watcher 失败只影响该 endpoint（`databases.list` 显示 `error`/`active: false`），其他 endpoint 与 Daemon 继续工作。
- Side 来源的映射按 `{ side, sourceKey }` 解析目标（Side 内部再 `resolveSourceTarget`）；Hub 本机与 Side 的相同 source key 互不冲突，`databases.list { side }` 只显示该目标（本机或 Side）scope 的映射 / 来源状态。

### Relay 与 Tailscale

- 只有 Daemon 以 `--tailscale`（或 Launcher 保存的 Tailscale 开启）运行时，Data endpoint 才可用；未开启时仍可发现来源，但 Open in DBX / Copy DSN 禁用并提示。
- Daemon 在 loopback 监听固定端口；每个新连接时现查该 source 当前实际端口（宿主服务端口或 `docker port` 映射），再双向转发。这样容器重启并更换发布端口后固定入口仍有效，容器端口绑 `0.0.0.0` 还是 `127.0.0.1` 都能连。
- **Side 来源经 Side 管道中继**：Hub 的 loopback listener 收到连接后，按 store key 解析出 `{ side, sourceKey }`，通过该 Side 的 attach 管道发送 `db` 中继帧（`op` open / 双向 data / close）；Side 在每个 open 时重新解析该 `sourceKey` 的实际目标并连 TCP，字节以 64 KiB 原始块（base64 帧）双向传输。Side 在连接建立前对客户端数据有界缓冲（1 MiB），open 超时 10 秒；Side 离线 / 不回复 / 目标不可达时连接关闭，不影响 Hub 本机 endpoint。Docker / WSL / SSH Side 统一走这条路径，不要求 Side 暴露端口或配置 Tailscale。
- 每个 endpoint 由独立的 `tailscale serve --tcp=<port> tcp://127.0.0.1:<port>` watcher 持有；Daemon 停机时全部释放，重启时重建。
- DBX 中填写的是 `<hub-tailnet-hostname>:<固定端口>`。
- Tailscale 开启状态与 hostname 由 `main.ts` 从 CLI `--tailscale` / 已保存的 Launcher Tailscale 选项以及 preflight 结果传入；`--hostname` 单独使用不会开启 Data endpoint。

## 交给 DBX

- `databases.list` 返回发现的 Data source、各 source 在 Hub 上的 `endpoints` 状态（`unallocated` / `allocated` / `unavailable`）与 Hub 的 `tailscale: { enabled, hostname? }`，不包含密码。缺省或 `side: "local"` 查询 Hub 本机；`side: <id>` 转发给该 Side 并在 Hub 合并该目标的 scope 的 endpoint 状态。Project 来源与已保存的 endpoint 映射按当前浏览器允许的 roots（本机）或该 Side 返回的 `projectCwds`（Side）过滤；已保存的映射在 Tailscale 关闭时仍显示为 `allocated`（`active: false`），便于 Forget。离线 Side 返回 `side_not_ready`，未知 Side 返回 `unknown_side`。
- `databases.connection` 对一个 source 按需分配 endpoint，返回结构化 descriptor（sourceKey、kind、host、port、user、database、vhost、endpoint `{host, port, address}` 等）；`endpoint` 始终是 Hub endpoint，`host` / `port` 是目标在所属机器上的地址。`side: <id>` 时 Hub 先取 Side 的原始来源与 descriptor（校验 `databases-side.ts`，密码默认剥离），再在 Hub 分配 endpoint；`includePassword` 默认 false，只有显式 true 才在回复里带密码。错误码区分 `unknown_source`、`source_unreachable`、`tailscale_disabled`、`endpoint_allocation_failed`、`port_range_exhausted`，以及 `side_not_ready` / `unknown_side` / `bad_side_reply`；未知来源或超出当前浏览器 roots / Side `projectCwds` 的 Project 来源都返回 `unknown_source`。
- `databases.forget` 删除 Hub 上的 endpoint 映射、停止该 endpoint 的 relay 与 watcher、把端口记入 `retired`；不碰底层容器、服务或 Project 文件。`side: <id>` 时 Side 只报告来源是否存在与 `projectCwds`，由 Hub 删除命名空间键；未知来源或超出范围返回 `unknown_source`。
- 浏览器用 `@agent-deck/protocol` 的纯函数构造 DSN 和 `dbx://connection/new?...` 深链；query 参数选择集中在单一 adapter（`dbxConnectionLink`），宿主名固定用 descriptor 的 endpoint tailnet 地址，端口固定用 endpoint 端口。默认不带密码、不加 `one_time`，连接保存与凭据归 DBX；只有显式带密码动作才把密码放进该次深链。
- 深链字段采用 DBX 0.6.85 的 field mode：`type`、`host`、`port`，以及有值时的 `user`、`password`、`database`、`name`、`url_params`。MongoDB 的 `root` 用户带 `url_params=authSource=admin`；RabbitMQ 的 vhost 映射到 `database`（缺省为 `/`）。凭据、数据库名、vhost 和 name 都做 RFC 3986 URL 编码，空的可选字段省略。
- DBX 0.6.85 的 `dbx://connection/new` parser 没有 RabbitMQ/AMQP field-mode profile（`type=rabbitmq` 会按未知类型拒绝）；adapter 仍为五种 kind 生成 `type=rabbitmq` 深链，但真实客户端的 RabbitMQ 深链需要等待 DBX 支持；页面提示失败并保留 Copy DSN 作为兜底。

### DSN 映射

| kind | scheme | 说明 |
|---|---|---|
| PostgreSQL | `postgresql://` | user、password、database |
| MySQL/MariaDB | `mysql://` | user、password、database |
| Redis | `redis://` | 可选 user/password、db |
| MongoDB | `mongodb://` | user、password、database；root 用户带 `authSource=admin` |
| RabbitMQ | `amqp://` | user、password，vhost 编码进 path |

凭据字段做标准 URL 编码。Copy DSN 默认不带密码；有密码时另设 Copy DSN with password。DSN builder 位于 `@agent-deck/protocol`（`databaseDsn`），是纯函数，供浏览器与测试共用。

### DBX 深链映射

| 字段 | 规则 |
|---|---|
| `type` | `postgres` / `mysql` / `redis` / `mongodb` / `rabbitmq` |
| `host`、`port` | descriptor 的 `endpoint.host` 与 `endpoint.port`，即 `<hub-tailnet-hostname>:<固定端口>` |
| `user`、`database`、`name` | 有值时传；空值省略 |
| `password` | 仅显式带密码动作传入，默认省略 |
| `url_params` | MongoDB `root` 用户传 `authSource=admin` |
| `one_time` | 永不添加 |

RabbitMQ 的 `vhost` 映射到 `database`，未发现自定义 vhost 时为 `/`。带密码与不带密码的深链都只包含该次动作所需参数；密码不写进页面状态、DOM 或日志，也不落盘。

## 面板行为

- 工作台另有 **Project Databases** Pane（Bottom panel，见 ADR-0043）：只显示当前 **Session** 所属的本机（Hub）或 Side 上当前 Project 的 Project 类 Data source，与这里 Tool view 的 Databases 面板无关；Side 会话显示该 Side 上的 Project 来源，请求显式带该会话的 `side`，结果按 `(side, project)` 分开缓存，连接 / Forget 同样带 side；Local 会话请求不带 side。
- Databases 是统一 **Tool view**（`/tools`）的右侧面板（旧 `/tools/databases` 重定向到 `/tools` 并展开该面板），只显示 **Machine** 区（Docker 容器与宿主服务），不显示 **Projects** 区（ADR-0047）；跟随页面级 **Side selector**：选 Side 时向该 Side 请求并显示它的 Machine 来源（endpoint 仍由 Hub 分配并中继），选 **本机（Hub）** 时只做 Hub 本机且请求不带 `side`；面板默认收起，打开 Tool view 时工作台卸载，返回后恢复。项目菜单的 Databases 跳转与 `databases.open` 命令改为打开工作台的 **Project Databases** Pane，不再跳 `/tools`（ADR-0043）。
- 面板正文顶部有 Refresh；首次展开面板时扫描一次，之后靠 Refresh 重新扫描，不做后台常驻监视。
- Project 类来源只对当前浏览器 roots 覆盖的 Project 可见（由 Project Databases Pane 展示；`databases.list` 的 projects 字段仍按此过滤）。
- Machine 区按 Docker 容器 / 宿主服务分组。
- 每行显示 kind、运行状态、endpoint 分配状态与地址（`<hub-tailnet-hostname>:<固定端口>`）、Open in DBX、Copy DSN；已分配时显示带确认的 Forget。刷新后仍显示同一端口，不重复分配。
- 可连接来源（`reachable` 或 `missing_credentials`）在桌面浏览器显示 Open in DBX；未分配时点击会先按需分配 endpoint，并在提示中说明首次使用会分配固定 endpoint。发现密码（`hasPassword`）时额外显示显式 Open in DBX with password 与 Copy DSN with password；只有点击带密码动作才发送 `databases.connection { includePassword: true }`。
- 浏览器在客户端设备通过隐藏链接跳 `dbx://connection/new?...`，Daemon 不启动 DBX，也不调用 `fs.openExternal` / `machine.openExternal`。Host-local 与 Remote 桌面浏览器都可用；移动端（含 Android/iOS 手机浏览器的 UA）不显示任何 DBX 入口，只保留 Copy DSN（分配 endpoint 时提示会按需分配）。
- 深链跳转无法被浏览器确认成功，点击后会显示兜底提示“若 DBX 未打开，请安装 DBX 或使用 Copy DSN”；若分配/连接失败或跳转抛错，行内显示失败原因并继续保留 Copy DSN。
- 无 Tailscale、端口冲突、Docker 无权限、来源不可达、compose service 未运行、缺少基础凭据、不是 v1 支持的引擎都显示明确状态与下一步，不显示死按钮。Tailscale 关闭时页面顶部与行内都解释原因。

## 安全与多机

- 数据库凭据不存 agent-deck；`databases.list` 永不返回密码，密码只在显式动作中经已认证 WebSocket 下发。
- 已认证的 Remote browser 可以列出目标 Side 的 Machine Data source 和允许 roots 内 Project 的配置、按需分配 endpoint，并在浏览器所在设备跳 `dbx://` 或 Copy DSN；Project 配置与已保存映射仍受当前浏览器 roots 限制。Remote browser 的深链 handoff 不经过 Daemon。
- `databases.list`、`databases.connection`、`databases.forget` 是 `named` 路由（缺省 / `local` 为 Hub 本机，`side: <id>` 转发给该 Side）：Side daemon 扫描自己的 Machine / Project 来源并返回原始来源 / descriptor 与 `projectCwds`；**Data endpoint 仍由 Hub 分配并监听**（Hub loopback / Tailscale），连接字节经 Side 管道转发到 Side 上的目标 source；Docker / WSL / SSH 统一走这条路径，不要求 Side 暴露端口或配置 Tailscale。Hub 的 endpoint store 用 `side:<encodeURIComponent(sideId)>:<sourceKey>` 命名空间键；`side.remove` 清除该 Side 的 Hub 映射 / relay / watcher 并退休端口；Side 的回复按不可信输入校验，失败返回 `bad_side_reply` 且不影响 Hub 本机。
- `fs.openExternal` / `machine.openExternal` 的 Host-local 门禁不变：Remote browser 不能让 Hub/Side 启动 DBX 或任意应用。
- 只有显式 `databases.connection { includePassword: true }` 的已认证 WebSocket 回复携带密码；`databases.list`、普通连接回复、错误信息、Daemon 日志、endpoint 存储与普通 UI 状态都不包含密码或带密码的 DSN。

## v1 之后

更多引擎（如 Kafka/NATS/RocketMQ）、应用框架专属配置、容器网络隧道、macOS/Windows 原生 Machine 扫描、移动端配套都不在 v1（Side 数据库支持由 ADR-0048 纳入）。
