# ADR-0020：远程访问走 Tailscale serve

- 状态：accepted（2026-12-24 重记为中文；前身是上游 ADR-0004）

`--tailscale` 检查 Tailscale 后以子进程方式运行 `tailscale serve --https=443 http://127.0.0.1:<port>`，serve 配置只在子进程活着时存在，不持久化。不用 Funnel（公网）；节点 443 上已有 Funnel 或前台 serve 时拒绝启动。`--hostname` 留给别的 HTTPS 反代，`--lan` 保留（明文 HTTP，需显式开启）。
