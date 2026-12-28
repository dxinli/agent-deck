# ADR-0020：远程访问走 Tailscale serve

- 状态：accepted（2026-12-24 重记为中文；前身是上游 ADR-0004）；由 [ADR-0035](0035-database-discovery-and-data-endpoints.md) 修订（扩展按需 TCP Data endpoint）

`--tailscale` 检查 Tailscale 后以子进程方式运行 `tailscale serve --https=443 http://127.0.0.1:<port>`，serve 配置只在子进程活着时存在，不持久化。不用 Funnel（公网）；节点 443 上已有 Funnel 或前台 serve 时拒绝启动。`--hostname` 留给别的 HTTPS 反代，`--lan` 保留（明文 HTTP，需显式开启）。

> 修订（ADR-0035）：`--tailscale` 仍提供 443 HTTPS；当 Databases 页面为 Data source 分配 Data endpoint 时，另外为每个 endpoint 启动独立的 `tailscale serve --tcp=<port> tcp://127.0.0.1:<port>` watcher，映射存 `<configDir>/data-endpoints.json`（0600）。这些 TCP watcher 同样只在 Daemon 活着时存在，Daemon 停机即释放；443 上已有的 Funnel/serve 检查与 `--lan` / `--hostname` 的边界不变。
