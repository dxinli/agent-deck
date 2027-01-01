# CLI 参考

`agent-deck` 的主要用法分三类：不带子命令（或带 daemon 参数）在前台启动 Daemon；**Lifecycle command**（`start` / `stop` / `restart`）管理本机 Daemon 进程；**Client command**（`status` / `open` / `sessions` / `projects` / `addon dev` / `update`）在终端里问运行中的 Daemon 一句就退出（`update` 在没有 Daemon 时也能直接安装到版本目录）。参数优先于环境变量，环境变量优先于 Settings › Launcher 里存的值（对前台启动和 `start` 生效）。

## 启动 daemon（前台）

```text
agent-deck [options]
```

| 选项 | 环境变量 | 说明 |
|---|---|---|
| `--port <n>` | `PORT` | 监听端口（默认 4280） |
| `--roots <paths>` | `AGENT_DECK_ROOTS` | 允许的目录（用 PATH 的分隔符分隔；默认 home） |
| `--hostname <name>` | `AGENT_DECK_HOSTNAME` | 已有 HTTPS 反代（如 tailscale serve）的域名 |
| `--tailscale` | `AGENT_DECK_TAILSCALE=1` | 用 `tailscale serve --https=443` 提供 HTTPS 并打印链接；Databases 按需另开 TCP Data endpoint（ADR-0036） |
| `--lan` | `AGENT_DECK_LAN=1` | 同时监听 `0.0.0.0`（明文 HTTP；token 在网上可读；禁用 push / 安装应用） |
| `--no-update-check` | `AGENT_DECK_UPDATE_CHECK=0` | 不查 GitHub Releases 更新清单 |
| `--no-os-notify` | `AGENT_DECK_OS_NOTIFY=0` | 没有浏览器订阅 push 时不发桌面通知 |
| `--no-open` | `AGENT_DECK_OPEN=0` | 启动时不自动打开浏览器 |
| `-v`, `--version` | — | 打印版本 |
| `-h`, `--help` | — | 打印帮助 |

`agent-deck` 的 bin 是单一的 Launcher（`dist/launcher.js`）：它在前台启动最新的 Daemon（自己的包或 `<configDir>/versions/` 里更新的版本）。Daemon 以 `75` 退出时 Launcher 用原参数重新拉起；启动后 10 秒内以非 0、非 2（用法错误）、非 75、非信号退出码退出的已安装版本会被标记 `failed-start` 并回退到上一个版本。

## Lifecycle 命令

```text
agent-deck start [daemon options] [--json]      # 后台启动 Daemon 并等待 ready
agent-deck stop [--port <n>] [--token-file <path>] [--json] [--force]
agent-deck restart [--port <n>] [--token-file <path>] [--json] [--force]
```

Lifecycle 命令本身不创建 token、不做 Side 管理、浏览器打开或更新检查（这些由它启动的 Daemon 按正常启动流程完成）。它们与 Client 命令共用退出码：`0` 成功（`start` 已运行、`stop` 未运行也是 0），`1` Daemon/生命周期错误，`2` 用法错误，`3` Client 命令找不到 Daemon，或 `stop`/`restart` 没有 token/连不上（`start` 的端口/认证冲突属于 `1`）。`stop`/`restart` 的 `--json` 成功输出为 `{ state: "stopped" | "not_running" | "restarted" | "started" | "already_running", pid?, port?, version?, log? }`，错误输出为 `{ error: { code, message } }`。

### start

`start` 接受上面“启动 daemon”的 Daemon 选项和 `--json`，不接受 `--force`、`--token-file`、`--now` 等其它命令的选项。它用 detached Launcher 启动后台进程（不是直接跑 `dist/cli.js`），默认追加 `--no-open`，不强制 `--tailscale`；flag > env > Settings › Launcher 的解析与前台启动一致（saved 值不展开到子进程参数，由 Daemon 自己读）。命令等新 `daemon.json` 的 pid 活着且 `GET /auth` 通过才返回（默认 15 秒），并输出 PID、端口、版本和日志路径（`--json` 用 `state` 加 `pid`、`port`、`version`，新启动时还带 `log`）。

- 日志写 `<configDir>/daemon.log`（权限 0600，追加；超过 10 MB 时在启动前轮转为 `daemon.log.1`）。Daemon 的 stdout 不是 TTY，因此日志里不打印带 token 的 pairing URL/QR，只打印摘要和 `agent-deck open --print` 提示；日志里不会出现 token。交互式终端（TTY 且非 `--json`）下，`start` / `restart` 在就绪/完成重启后从 `daemon.json` 的 `origins` + token 生成配对 URL、手机提示和二维码，打印到命令自己的 stdout（`--tailscale` 指向 `https://<hostname>`；已运行/重启完成时同样打印）；非 TTY 或 `--json` 不输出 token/QR。
- 已运行（live pid + `/auth` 通过）返回 0 并提示 already running；`daemon.json` 里的 pid 还活着但 `/auth` 不通时报冲突（`conflict`），不另起第二个 Daemon；pid 已死则清掉 stale `daemon.json` 后启动。
- 启动进程提前退出时打印 `daemon.log` 尾部并返回非 0；15 秒内没有 ready 则超时报错并指向 `daemon.log`。
- 从 systemd 或 attach 上下文里执行 `start` 时，会清掉 `INVOCATION_ID` 与 `AGENT_DECK_STARTED_BY`，仍算用户启动的 Daemon。

### stop

`stop` 通过已认证 WebSocket 发 `daemon.stop`，等 Daemon 优雅停机，最多 10 秒；连接提前关闭但 pid 已退出算成功。未运行（没有 live pid）返回 0 并提示 not running。超时报错并提示 `--force` 和日志，不会自动 SIGKILL。`--force` 直接 `SIGKILL` 后等待退出。`--port` 覆盖 WebSocket 目标端口（默认 `daemon.json` 的端口），`--token-file` 覆盖 token 文件。

优雅停机不等待活跃回合，只关闭本机终端与 TUI manager（保存 registry，tmux 会话照常活着）、本机 Side 桥接、浏览器连接和本 Daemon 启动的 `tailscale serve`；不停止远端 Side，不运行 `tailscale serve off`，也不碰预检发现已有的持久化 serve 配置。

### restart

`restart` 运行中且由 Launcher 启动时发 `daemon.restart`：Daemon 优雅停机后以退出码 `75` 退出，由 Launcher 用原始启动参数重新拉起（浏览器自动重连，不再开新标签）。等待旧 pid 退出、新 `daemon.json` 的 pid 通过 `/auth`（默认 30 秒）；交互式终端（TTY 且非 `--json`）重启完成后同样打印配对 URL、手机提示和二维码。未运行时等同 `start`（按已保存的 Launcher 设置，不传额外 Daemon 参数）。非 Launcher 启动或 attach-started 的 Daemon 拒绝（`restart_unavailable`），提示 `stop` 再 `start`。对 Launcher 管理的运行中 Daemon，`--force` 直接 `SIGKILL` 旧 Daemon，等它退出再 `start`。`restart` 本身不接受 Daemon flags。

`daemon.json` 记录 `origins`（配对顺序的 base URL，不含 token）、`launcher: true`（Launcher 启动）和 `managedBy: "systemd"`（`INVOCATION_ID` 存在）。systemd 管理时 `stop` 和 `restart` 都拒绝（`managed_by_systemd`，`--force` 也一样），提示改用 `systemctl --user stop|restart agent-deck.service`。

## Client 命令

```text
agent-deck status                           # daemon 是否在跑、版本、端口、会话计数
agent-deck open [sessionId|path] [--print]  # 打开应用/某个会话/在 Tool view 的 Filesystem 定位文件/把目录加成 Project；--print 打印链接
agent-deck sessions [--project <dir>] [--state <state>]
agent-deck projects
agent-deck addon dev <path>                 # 本地 addon 开发模式
agent-deck update [--now]                   # 从 GitHub Releases 安装最新版本（--now：立即重启）
agent-deck bootstrap install|status|uninstall [--json]   # Windows + WSL 全栈自启动（见下）
```

通用选项：`--json`（机器输出）、`--port <n>`（默认读运行中 daemon 的 `daemon.json`）、`--token-file <path>`（默认 `AGENT_DECK_TOKEN_FILE`，否则 `<configDir>/token`）。

Client command 不启动 Daemon，也不创建 token；通过 `<configDir>/daemon.json` 找 Daemon。`update` 是例外：没有运行中的 Daemon 时它直接安装到 `<configDir>/versions/`，下次启动生效。

`agent-deck open <file>` 打开统一 Tool view（`/tools`）并在 Filesystem 区域定位该文件（`?side=…&path=…`；旧 `/tools/filesystem` 重定向到 `/tools`），不创建顶级文件 tab；`agent-deck open <folder>` 仍走加入 Project / 新会话流程。

### update

更新源是 GitHub Releases 的 `latest.json`（默认 `https://github.com/dxinli/agent-deck/releases/latest/download/latest.json`，`AGENT_DECK_UPDATE_URL` 可覆盖）。清单给出版本、tarball 与 SHA-256；下载 `agent-deck-<version>.tgz` 校验后，用 `npm install --prefix` 装到 `<configDir>/versions/<version>`，不覆盖全局安装、不需要 sudo。`agent-deck update` 只接受 `--now`（立即重启，不等活跃回合空闲）。

- 有运行中的 Hub：发 `update.install` 再发 `update.restart`。空闲或 `--now` 时，等旧 Daemon 退出、新 Daemon 通过 `/auth`，并校验新版本等于刚安装的版本；若 Launcher 因启动失败回滚到旧版本，返回非 0。
- 有活跃回合且未 `--now`：打印等待的会话数后立即返回 0；只有打开的终端时提示关闭或 `--now`，也立即返回 0。
- systemd 管理（`managedBy: "systemd"`）：安装成功但不自行重启，打印 `systemctl --user restart agent-deck.service` 并返回 0。
- 非 Launcher 直接启动：只安装并提示手动 `agent-deck stop && agent-deck start`。
- attach-started Hub：不安装到自己的 versions；等没有运行中的回合后以 0 退出（retire），下一次 attach 启动附着 Hub 的当前构建。
- 源码 checkout（`version === "dev"`）：拒绝自更新，提示 `git pull`，返回 1。
- 没有运行中的 Hub（或 Hub 的更新器被 `--no-update-check` 关闭）：直接安装到 `versions/`；若检测到运行中的 Daemon 则提示手动重启，否则提示下次启动生效。

每日自动检查和 UI 更新提示仍然保留，但不会静默自动安装；UI 的 Update 按钮走同一套 `update.check` / `update.install` / `update.restart` 消息。详见 `docs/reference/ops.md`。

### bootstrap

**Bootstrap command** 管理本机的启动链（ADR-0043），不创建 token、不启动 daemon、不做更新检查；在 WSL（或带 systemd 的 Linux）里运行，Windows 原生与非 systemd 环境报不支持。

```sh
agent-deck bootstrap install [--json]     # 按 bootstrap.json reconcile：systemd 单元、系统服务启停、linger、Windows 登录脚本与计划任务
agent-deck bootstrap status [--json]      # 即时探活：逐项 ok/FAIL/warn/skip；--json 输出 { ok, checks }
agent-deck bootstrap uninstall [--json]   # 只移除 bootstrap 创建的东西
```

- 配置 `<configDir>/bootstrap.json`（0600）：`version: 1`、`components`（`wsl`/`dockerDesktop`/`tailscale`/`sshd`/`agentDeck`，缺省全开）、`dockerAutoStart`（缺省 `false`）、可选的 `windows: { distro, wslUser, user }` 覆盖；缺省随文件缺失取默认值，首次 `install` 写入探测到的机器值（WSL distro 取 `windows.distro`、`WSL_DISTRO_NAME`，缺失时用 `wslpath -w /`）。矛盾配置退出码 2。
- `install` / `uninstall` 需要停掉或重启 daemon，必须从 agent-deck 之外的终端（Windows Terminal 的 WSL 或 SSH）运行；在 agent-deck 自己的终端里会被提前拒绝（否则停 daemon 会连当前终端和命令一起杀掉）。
- `install` 先接管手工启动的 daemon（`daemon.stop` 优雅停，不杀 tmux；接管时单元沿用该 daemon 实际生效的 argv/env 启动参数并叠加 Settings › Launcher 缺省值，已由 systemd 管理或未运行时按 Settings › Launcher），写 `~/.config/systemd/user/agent-deck.service`（参数固定加 `--no-open`，`--tailscale` 时带 `tailscaled.service` 依赖和 120 秒有界等待）、启用 `tailscaled.service` / `ssh.service` 与 linger、生成 Windows 登录脚本并注册计划任务 `AgentDeckBootstrap`、按 `dockerAutoStart` 调整 Docker Desktop 设置，然后对必启项做有界等待（30 秒，Docker 放宽到 60 秒）；不健康退出码 1。
- `status` 检查 `systemd`、`linger`、`tailscale`、`sshd`、`docker`、`agentDeck`、`windows.task`、`windows.autologin`（仅 warning）；必启项失败退出码 1，warning 不影响退出码。
- `uninstall` 不移除 Windows 自动登录、Docker AutoStart、`tailscaled`/`ssh` 状态、`bootstrap.json`、日志、会话与 tmux。
- 完整前提（手动开启 Windows 自动登录）、日志位置与排障见 `docs/reference/ops.md` 的“全栈自启动（Windows + WSL）”。

## 环境变量（一览）

用户常设的：

| 变量 | 做什么 |
|---|---|
| `AGENT_DECK_ROOTS` | 允许的目录 |
| `AGENT_DECK_HOSTNAME` | HTTPS 反代域名 |
| `AGENT_DECK_TAILSCALE=1` | 同 `--tailscale` |
| `AGENT_DECK_LAN=1` | 同 `--lan` |
| `AGENT_DECK_UPDATE_CHECK=0` | 同 `--no-update-check` |
| `AGENT_DECK_OS_NOTIFY=0` | 同 `--no-os-notify` |
| `AGENT_DECK_OPEN=0` | 同 `--no-open` |
| `AGENT_DECK_TOKEN_FILE` | token 文件路径 |
| `AGENT_DECK_CLAUDE_BIN` | Claude CLI 的路径（默认从 PATH 找 `claude`） |
| `AGENT_DECK_SSH_CONFIG` | ssh config 路径（默认 `~/.ssh/config`） |
| `AGENT_DECK_UPDATE_URL` | 更新清单 `latest.json` 的 URL（默认 GitHub Releases latest；https，或 loopback 的 http） |
| `AGENT_DECK_VAPID_SUBJECT` | Web Push 的 VAPID subject |
| `AGENT_DECK_WEB_ROOT` | 用别的 web 构建目录 |
| `AGENT_DECK_SHORTCUT_DIR` | 快捷方式目录（测试/自定义） |
| `AGENT_DECK_OPEN_LOG` | `open` 的日志文件（调试） |

内部/协议用（由 agent-deck 自己设置，一般不要动）：`AGENT_DECK_CHECK`、`AGENT_DECK_SETUP`、`AGENT_DECK_PHASE`、`AGENT_DECK_STARTED_BY`、`AGENT_DECK_LAUNCHER`、`AGENT_DECK_LAUNCHER_PATH`（Launcher 脚本路径，`start` 找不到 `../dist/launcher.js` 或源码 checkout 的 `packages/agent-deck/dist/launcher.js` 时可用它覆盖）、`AGENT_DECK_RESTARTED`、`AGENT_DECK_ATTACH_SOCK`、`AGENT_DECK_TEST_SCHEMA`。

CLI 自己的环境（会透传给会话）：`CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`PI_CODING_AGENT_DIR`、`PI_CODING_AGENT_SESSION_DIR`。
