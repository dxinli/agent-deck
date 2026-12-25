# ADR-0029：Daemon 生命周期命令（start / stop / restart）

- 状态：accepted（2026-12-24）

## 背景

在此之前，`agent-deck` 只有前台启动和「问运行中 Daemon 一句」的 Client command：后台运行要自己用 `nohup`/`setsid`/tmux，停 Daemon 要 `kill` 或发信号，重启还要自己把原参数重新敲一遍。Daemon 的退出、Tailscale serve、attach 管道、TUI registry 和 tmux 会话之间也没有一条统一的停机链路。systemd 用户则需要明确的边界：服务生命周期由 `systemctl` 管，不能被命令行绕开。

## 决定

**术语与命令分类。** `start`、`stop`、`restart` 是 **Lifecycle command**，与只询问运行中 Daemon 的 **Client command** 并列。Lifecycle 命令本身不创建 token、不做 Side 管理、浏览器打开或更新检查（这些由它启动的 Daemon 按正常启动流程完成）；`isDaemonRun` 把三者都视为非 Daemon 启动。`update` 仍是 Client command。

**`start`：detached Launcher。** `agent-deck start` 用 Node 的 `spawn(process.execPath, [launcher, ...daemonArgs], { detached: true, stdio: ["ignore", logFd, logFd], windowsHide: true })` + `unref()` 在后台启动 **Launcher**（`dist/launcher.js`），不是直接启动 `dist/cli.js`；不依赖 `setsid`/`nohup` 二进制，Linux / macOS / WSL / Windows 都可用。flag > env > Settings › Launcher 的解析与前台启动一致，saved 值不展开到子进程参数，由 Daemon 自己读；默认追加 `--no-open`，不强制 `--tailscale`。`start` 接受与前台启动相同的 Daemon 选项和 `--json`，校验后把原始参数交给 Launcher；不接受 `--force`、`--token-file`、`--now` 等其它命令的选项。Launcher/Daemon 的输出写 `<configDir>/daemon.log`（0600、追加；超过 10 MB 时在启动前轮转为 `daemon.log.1`），等新 `daemon.json` 的 pid 活着且 `GET /auth` 通过（默认 15 秒）才返回；启动进程提前退出时读日志尾部并返回非 0。已运行（live pid + probe 成功）返回 0 并提示 already running；pid 活着但 probe 失败报冲突，不启动第二个 Daemon；pid 已死则清理 stale `daemon.json` 后启动。启动子进程时清掉 `INVOCATION_ID` 与 `AGENT_DECK_STARTED_BY`，因此从 systemd 或 attach 上下文里手动 `start` 仍是一个用户启动的 Daemon。Launcher 给 Daemon 设 `AGENT_DECK_LAUNCHER=1` 与 `AGENT_DECK_LAUNCHER_PATH`；`start` 找不到 Launcher 时报 `launcher_missing`，可用 `AGENT_DECK_LAUNCHER_PATH` 覆盖。

**`stop` 与 `restart`。** 两者都通过已认证 WebSocket 发请求（`{type: "daemon.stop"}` / `{type: "daemon.restart"}`），Daemon 先回 `{}`，再异步进入停机。`stop` 默认等 Daemon 退出最多 10 秒；连接提前关闭但 pid 已退出算成功；超时报错并提示 `--force` 与日志，不自动 SIGKILL；`--force` 直接 `SIGKILL` 后等待退出。`restart` 只在 Launcher 启动且不是 `startedBy: "attach"` 时可用，否则返回 `restart_unavailable`，提示 `stop` 再 `start`；未运行时等同 `start`（按已保存的 Launcher 设置，不传额外 Daemon flags）；正常路径等旧 pid 退出且新 `daemon.json` 的 pid 通过 `/auth`（默认 30 秒）；`restart --force` 直接 `SIGKILL` 旧 Daemon 后重新 `start`。`stop`/`restart` 的 `--port` 覆盖 WebSocket 目标端口（默认读 `daemon.json`），`--token-file` 覆盖 token 文件。退出码：0 成功（含已运行/未运行），1 Daemon/生命周期错误，2 用法错误，3 没在跑或没有 token。

**统一优雅停机。** `daemon.stop`、`daemon.restart`、`SIGINT`/`SIGTERM`/`SIGHUP`、`update.restart` 和 attach-started Hub 的退出都走 `main.ts` 的同一个幂等 `gracefulStop`：

1. 停止接受新连接：`stopAccepting()` 关闭 attach server 与 Hub attach socket 的新连接，`server.close()`；关闭已有 Attach 管道（`attach.close()`）。
2. `server.stopAll()` 关闭所有 Terminal PTY 与 TUI manager（`tui.close()` 保存 registry，**绝不 `kill-session`**，tmux 会话继续活着）。
3. 关闭本机 Side 桥接子进程（`sides.close()`）；不停止远端 Side，attach-started Side 因管道断开进入 Grace period。
4. `server.closeClients()` 关闭所有浏览器 WebSocket。
5. 等待本 Daemon 启动的 `tailscale serve` watcher 子进程退出（有界，默认 5 秒）。
6. 关闭空闲/全部 HTTP 连接，等 `server.close` 回调（上限 2 秒）；`process.exit(code)` 经 exit handler 移除 `daemon.json` 和 attach socket。

它不等待活跃回合结束，不停止远程 Side，不运行 `tailscale serve off`，也不关闭预检发现已存在的持久化 serve 配置。信号退出码为 `128 + signal`，二次信号立即退出。`daemon.restart` 回包后由 `setImmediate` 进入 `shutdown(75)`；`update.restart` 走同一个 `shutdown(75)`，但先广播 `update_state { phase: "restarting" }` 并留 200 ms 让浏览器收到后再关闭连接。

**Tailscale serve 生命周期。** `--tailscale` 启动的 watcher 子进程由 Daemon 持有；`startServe().stop()` 幂等，结束 stdin 后会等 watcher child 退出（有界 5 秒）才 resolve，而不是立刻返回。Daemon 只释放自己启动的 serve；`--hostname` 使用已有反代或预检发现已有 serve 配置时，退出不碰它（ADR-0020）。

**重启走退出码 75。** Daemon `restart` 不维持额外的控制通道：先回包，再统一优雅停机，以 `75`（`RESTART_CODE`，EX_TEMPFAIL）退出。Launcher 看到 Daemon 以 `75` 退出后用原始启动参数重新拉起（并设 `AGENT_DECK_RESTARTED=1`，浏览器重连而不开第二个标签）；Launcher 记录原参数，所以 `restart` 本身不接受 Daemon flags。同一机制也用于 `update.restart`。

**`daemon.json` 与 systemd 边界。** `daemon.json` 记录不带 token 的 `origins?: string[]`（配对顺序的 HTTPS hostname、LAN IP、loopback），让交互式 `start` 不依赖启动参数也能复现前台二维码目标；交互式 TTY 且非 `--json` 的 `start` / `restart` 在就绪/完成重启后用 `origins` + `token` 把配对 URL、手机提示和终端二维码打印到自己的 stdout，`daemon.log` 仍不含 token/QR；非 TTY 与 `--json` 不输出 token/QR。`daemon.json` 增加可选 `launcher?: true` 与 `managedBy?: "systemd"`：前者由 `AGENT_DECK_LAUNCHER=1` 且不是 attach-started 决定（attach `--start` 拉起的 Hub 也清掉 Launcher 环境变量），后者由 `INVOCATION_ID` 存在决定。systemd 管理时，`daemon.stop`/`daemon.restart` 返回 `managed_by_systemd`，命令行 `stop`/`restart` 同样拒绝（`--force` 也不行），提示改用 `systemctl --user stop|restart agent-deck.service`。systemd 拥有服务生命周期，命令行和远端协议都不绕过它；`start` 仍可手动使用，但它会清掉 `INVOCATION_ID`，不起 systemd 单元。

**Side 与 tmux 不变量。** 停止本机 Daemon 只关闭本机 Side 桥接，不停止远端 Side；tmux server 与所有 TUI Session 的进程不受影响，TUI registry 在关停时保存。attach-started Hub 不会停止或重启用户自己启动的 Hub；用户启动 Hub 时它会退休，用户 Hub 不附着后它按 Grace period 退出（ADR-0023）。

## 取舍

- **detached Node `spawn` + Launcher** 而不是 `nohup`/`setsid` 或常驻 supervisor：跨平台，把日志与 `--no-open` 统一放进启动路径；代价是后台进程没有额外保活，`start` 后要靠 `daemon.json` 与 `/auth` 判断就绪。
- **等 `daemon.json` + `/auth` 就绪** 而不是 spawn 成功即返回：退出码可信，启动失败能带日志尾部；代价是 `start` 需要轮询（默认 15 秒超时）。
- **超时不自动 SIGKILL**：`stop` 超时只报错并提示 `--force`，避免命令悄悄硬杀正在收尾的 Daemon；`--force` 是显式选择。
- **重启走退出码 75** 而不是新增 supervisor/IPC 控制面：复用已有的 Launcher、原启动参数和浏览器重连链路；代价是非 Launcher 直接启动的 Daemon 不能 `restart`，只能 `stop` 再 `start`。
- **不等待活跃回合**：停机立即释放进程与本地终端，TUI 进程本身在 tmux 里继续；不承担“排空回合”的复杂度。
- **只释放自己启动的 Tailscale serve**：不运行 `tailscale serve off`，避免破坏用户预检前已有的持久化配置；代价是 watcher 异常时仍依赖其 stdin 关闭或 `SIGKILL` Daemon 的路径清理。
- **`daemon.log` 简单大小轮转**：不引入 logrotate 依赖；代价是只保留一份 `daemon.log.1`，且轮转只在下次 `start` 时检查。
- **非 TTY 不输出 token/QR**：后台启动日志与 systemd journal 不落 token；交互式 `start` / `restart` 的控制台配对输出是唯一例外（仅 TTY 且非 `--json`，不会进入日志）。非交互场景在本机执行 `agent-deck open --print` 获取配对链接。

## 后果

- 新增 Lifecycle command 与协议消息 `daemon.stop` / `daemon.restart`（均为 `hub` 路由）；`server.ts` 暴露 `closeClients()`，`main.ts` 统一 graceful shutdown。
- `daemon.json` 多了 `origins` / `launcher` / `managedBy` 可选字段；Client command、Launcher 与更新器据此区分进程归属，`start` 用 `origins` 生成控制台配对二维码。
- systemd 部署必须用 `systemctl --user stop|restart agent-deck.service`；`agent-deck stop|restart` 会明确拒绝。
- Tailscale watcher 的 `stop()` 从同步变为返回 Promise；Daemon 退出会等它（有界）。
- tmux 会话、TUI registry 与远端 Side 的持久化语义不变（ADR-0002、ADR-0023）。
