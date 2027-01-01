# ADR-0023：每台机器一个 Hub；Hub 把另一台机器的 Hub 当 Side 附着

- 状态：accepted（2026-12-24 重记为中文；前身是上游 ADR-0009 与 0007）
- 修订：[ADR-0048](0048-side-full-support-and-discovery.md) 扩展 Side 的能力（TUI Session、Side panel、Bottom panel、Tool view、Databases 全功能对等）、增加 Settings 握手发现 / Self 过滤、按 Side 隔离与按需拉取，并把 Side 帧 schema 升到 `[2,2]`；本 ADR 的每台机器一个 Hub、attach socket 与 Grace period 决策不变。

一台 Side 机器（SSH 主机、WSL 发行版、Docker 容器）上可能已经跑着用户的 Hub。不再另起一个 `--side` 进程（它会写同一份配置、恢复同一个会话，造成两个进程往同一份 transcript 里写）：`agent-deck side --attach` 读那里的 `daemon.json`，把 stdio 桥到那个 Hub 的 attach socket（0600）。没有 Hub 就装一份当前版本、以 `--no-open --port 0` 分离启动一个（`AGENT_DECK_STARTED_BY=attach`）。

- 用户自己启动的 Hub 不会被附着的 Hub 停掉、重启或改配置；它的策略（允许的根目录等）是附着会话的天花板。
- 被附着启动的 Hub 监听 127.0.0.1，在宽限期（30 分钟）内没有 Hub 附着、没有浏览器、没有回合在跑时退出；用户自己起的不退。用户在本机启动 Hub 时，被附着启动的那个会退休。
- 帧 schema 范围不重叠就不附着也不退化起进程：那一行显示版本和 Update 按钮（`agent-deck update`）。
- SSH 管道断了 Side 仍在（宽限期），Hub 重连时重新附着；WSL / Docker 的管道不会断。
- 心跳 15 秒双向，配合 ssh `ServerAliveInterval` 约 45 秒发现死管道；宽限期只在空闲时计数。
