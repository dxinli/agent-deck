# 运维与部署

## 隔离与信任边界（先读）

- Daemon 默认只监听 `127.0.0.1`；`--lan` 是明文 HTTP（token 可被网段内读到），只在信得过的网络用。
- `--tailscale` 用 `tailscale serve --https=443` 反代到 loopback，给手机等设备 HTTPS；启用 Databases 时还会按需启动 `tailscale serve --tcp=<port>` 的 Data endpoint（ADR-0036）。`--hostname` 用你已有的 HTTPS 反代。
- 允许的目录（`--roots`，默认 home）就是权限边界；Host-local browser 的 **Tool view** 里的 Filesystem 与 **HOME Terminal** 可以越过它（ADR-0015），Remote browser 不能。
- 文件权限：`token`、`daemon-id`、`data-endpoints.json` 0600；attach socket 0600；tmux socket 0600；config 目录 0700。数据库凭据不写 config：agent-deck 只发现来源，密码由 DBX 保存。

## 文件与权限

`<configDir>` = `~/.config/agent-deck`（`$XDG_CONFIG_HOME/agent-deck`；Windows `%APPDATA%\agent-deck`）。完整文件清单见 `docs/architecture/protocol.md#配置目录与文件`。

- 备份：拷整个 config 目录即可（token、settings、projects、tui-sessions、history、addons、data-endpoints…）；会话的对话正文在 CLI 自己的目录里（`~/.claude`、`$CODEX_HOME`、Pi agent 目录）。`data-endpoints.json` 只含端口映射、不带数据库凭据；还原后 Daemon 按映射重建 relay。
- 日志：`agent-deck start` 启动的 Daemon 把 stdout/stderr 追加到 `<configDir>/daemon.log`（0600；超过 10 MB 时在下次 `start` 前轮转为 `daemon.log.1`）。日志不含 token、配对 URL 或二维码；交互式终端（TTY 且非 `--json`）下 `start` / `restart` 会把配对 URL 和二维码打印到控制台，非 TTY/脚本场景在本机执行 `agent-deck open --print`。attach 日志在 `<configDir>/attach-hub.log`。
- systemd 单元运行时，Daemon 输出进 journald（`journalctl --user -u agent-deck -f`）。

## 启停与重启

直接启动（没有 systemd 单元）时用 Lifecycle command；前台 `agent-deck` 也由 Launcher 管理，同样可用这些命令：

```sh
agent-deck start [daemon options]   # detached Launcher 启动；日志 daemon.log；等 ready 才返回
agent-deck stop                     # 已认证 WebSocket 发 daemon.stop，等优雅停机（最多 10 s）
agent-deck stop --force             # 直接 SIGKILL
agent-deck restart                  # daemon.restart → 退出 75 → Launcher 用原参数重拉（最多 30 s）
agent-deck restart --force          # SIGKILL 旧 Daemon 后重新 start
```

- `start` 幂等：已运行（live pid + `/auth` 通过）返回 0；`daemon.json` 的 pid 活着但 `/auth` 不通报冲突，不会起第二个 Daemon；pid 已死会清掉 stale `daemon.json`。它默认加 `--no-open`，不打开浏览器；flag > env > Settings › Launcher 的规则与前台 `agent-deck` 相同。启动日志写 `daemon.log`，等 `daemon.json` 与 `/auth` 就绪（默认 15 秒）才返回；交互式终端（非 `--json`）还会在返回前打印配对 URL 与二维码（`--tailscale` 时指向 `https://<hostname>`），已运行且交互式时同样打印。
- `stop` 幂等：没在跑返回 0。优雅停机不等待活跃回合；关闭本机终端和 TUI manager（保存 registry，**绝不 `kill-session`**），关闭本机 Side 桥接、Data endpoint relay 与浏览器连接，等待本 Daemon 启动的 `tailscale serve` watcher（443 与 TCP Data endpoint）退出（有界 5 秒）；tmux 会话和远端 Side 继续活着。
- `restart` 只在 Launcher 启动且不是 attach-started 时可用；未运行时等同 `start`（按保存的 Launcher 设置）。交互式终端（非 `--json`）重启完成后会打印配对 URL 与二维码；非 Launcher 直接启动（例如 `node dist/cli.js` 或源码 `tsx`）报 `restart_unavailable`，提示 `agent-deck stop && agent-deck start`。
- 从 systemd 或 attach 上下文手动执行 `start` 时清掉 `INVOCATION_ID` 与 `AGENT_DECK_STARTED_BY`，仍算用户启动的 Daemon。

`daemon.json` 记录 `origins`（配对顺序的 base URL，不含 token）、`launcher: true`（Launcher 启动）和 `managedBy: "systemd"`（systemd 单元的 `INVOCATION_ID` 存在）。systemd 管理时 `agent-deck stop|restart`（包括 `--force`）都会拒绝，必须用 `systemctl`（见下）。

## systemd 用户单元（Linux / WSL）

```ini
# ~/.config/systemd/user/agent-deck.service
[Unit]
Description=agent-deck daemon
After=network.target

[Service]
Type=simple
ExecStart=/usr/bin/env agent-deck --no-open
Restart=on-failure
# 只给 daemon 发信号：tmux server 是分离的，必须比 stop/restart 活得久。
# daemon 退出时自己会关掉 Attach PTY；不要用 control-group/kill-mode 把 tmux 一起杀掉。

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now agent-deck.service
loginctl enable-linger "$USER"     # 开机即起（WSL 里先在 /etc/wsl.conf 打开 systemd）
journalctl --user -u agent-deck -f
```

`ExecStart` 建议写 `which agent-deck` 的绝对路径（systemd 的 PATH 可能很小）。`--no-open` 不在主机上开浏览器；Daemon 的 stdout 是 journald（非 TTY），不打印带 token 的 pairing URL/QR，只打印摘要和 `agent-deck open --print` 提示。在本机另一个终端执行 `agent-deck open --print` 取配对链接。

systemd 拥有服务生命周期：`agent-deck stop|restart` 与 `daemon.stop`/`daemon.restart` 都会拒绝（`managed_by_systemd`），提示改用 `systemctl --user stop|restart agent-deck.service`；`agent-deck update` 安装后也只打印这个 `systemctl` 命令，不自行重启。

```sh
systemctl --user restart agent-deck.service   # 只重启 daemon，tmux 会话照活
systemctl --user stop agent-deck.service      # 优雅停 daemon，tmux 会话照活
```

不要 `kill` tmux server，除非你真的想结束所有会话。

## 全栈自启动（Windows + WSL）

`agent-deck bootstrap` 把启动链声明成期望状态并 reconcile（ADR-0043）：WSL 发行版里的 systemd 单元，加上一个 Windows 登录时触发的计划任务。它不保存 Windows 密码、不弹窗、不阻塞登录，也不做会话恢复（重启 WSL 会杀掉 tmux server 与会话）。

```sh
agent-deck bootstrap status            # 逐项探活（--json 机器输出）；必启项不健康则退出码 1
agent-deck bootstrap install           # 应用 bootstrap.json：写单元/脚本、注册计划任务、接管手工 daemon
agent-deck bootstrap uninstall         # 只撤销 bootstrap 自己创建的东西
```

**要在 agent-deck 之外的终端里执行。** `install` 接管手工 daemon、或 `uninstall` 停用 systemd 单元时，会先停掉正在运行的 daemon；agent-deck 自己的 HOME Terminal / Session Terminal 归 daemon 所有，daemon 一停，那条终端和正在执行的命令会被一起关掉。在 daemon 自己的终端里运行 `install` / `uninstall` 会被提前拒绝并保持现状；请打开 Windows Terminal 的 WSL shell 或 SSH 会话再运行。

**前提：Windows 自动登录（一次性手工步骤）。** Windows 更新重启后会停在登录界面，Docker Desktop 与 Windows 计划任务都依赖用户会话。bootstrap 不碰密码，也不会自动开启自动登录：`agent-deck bootstrap status` 会把未开启的 `AutoAdminLogon` 报成 `[warn]`，`install` 也会提示。用 `netplwiz`（取消“要使用本计算机，用户必须输入用户名和密码”）或 Sysinternals Autologon 为 Windows 账户开启一次即可。

**配置 `<configDir>/bootstrap.json`（0600，随 config 备份）。** 缺省全部组件开启；字段只有组件开关、Docker AutoStart 与可选的机器值覆盖（未写时自动探测：`WSL_DISTRO_NAME`，缺失时回退 `wslpath -w /`；当前 WSL 用户、Windows `$env:USERNAME`）：

```json
{
  "version": 1,
  "components": { "wsl": true, "dockerDesktop": true, "tailscale": true, "sshd": true, "agentDeck": true },
  "dockerAutoStart": false,
  "windows": { "distro": "Ubuntu-24.04", "wslUser": "your-wsl-user", "user": "your-windows-user" }
}
```

- 矛盾配置在动手前以退出码 2 拒绝：daemon 用 `--tailscale`（Settings › Launcher）却关掉 `tailscale`，或打开 `dockerAutoStart` 却关掉 `dockerDesktop`。
- 这是期望状态：`install` 按配置启用/停用组件（当前缺省全开，所以会 `sudo systemctl enable --now tailscaled.service ssh.service` 并确保 `loginctl enable-linger`；关掉 `sshd` 会 `disable --now ssh.service`）。
- `agent-deck.service` 的参数固定加 `--no-open`。接管手工 daemon 时按该进程实际生效的启动参数（argv / env，叠加 Settings › Launcher 缺省值）生成，避免手工启动的 `--tailscale` 等参数被丢掉；已由 systemd 管理或没有运行中的 daemon 时按 Settings › Launcher（端口、roots、`--tailscale`、`--lan`、`--no-update-check`、`--no-os-notify`）。`ExecStart` 使用安装时的绝对 `node` 与 launcher 路径（`AGENT_DECK_LAUNCHER_PATH`），单元带 `Environment=PATH=…` 与 `KillMode=process`。已有但不是 bootstrap 生成的 `~/.config/systemd/user/agent-deck.service` 会报 `unit_conflict`，请先移走或删除。
- daemon 用 `--tailscale` 时单元带 `After/Wants=tailscaled.service`、`TimeoutStartSec=150` 与 `ExecStartPre=<configDir>/bootstrap/wait-tailscale.sh`（最多等 120 秒 Tailscale 变成 `Running`，超时也退出 0，之后由 `Restart=on-failure`、`RestartSec=5` 重试；daemon 在 tailscale 预检失败时会 exit 2）。
- 首次 `install` 会把当前手工拉起的 daemon 无缝交给 systemd：发 `daemon.stop` 优雅停掉（最多 10 秒，不 `kill-session`，tmux 会话保留），再 `systemctl --user enable` + `start`；停不掉则中止且不改任何配置或 systemd 状态。重复 `install` 幂等，单元内容未变且活跃时不重启。
- Windows 侧只生成 `%LOCALAPPDATA%\agent-deck\bootstrap-logon.ps1` 并注册当前用户的登录任务 `AgentDeckBootstrap`：脚本用 `wsl.exe -d <distro> -u <wslUser> -- /bin/true` 拉起发行版（3 次、间隔 10 秒重试）并幂等启动 `Docker Desktop.exe`。日志在 `%LOCALAPPDATA%\agent-deck\bootstrap.log`（超过 1 MiB 转 `.1`）。`dockerAutoStart: true` 时还会把 `%APPDATA%\Docker\settings-store.json` 的 `AutoStart` 设为 `true`；缺省 `false` 时由登录任务负责启动 Docker。Windows 上的 Tailscale 客户端不纳入（只托管 WSL 里的 `tailscaled`）。

**`status` 的检查项。** `systemd`（`running` 或 `degraded`）、`linger`、`tailscale`（`BackendState=Running` 且 `tailscale serve status --json` 可读）、`sshd`（`ssh.service` active 且 22 端口监听）、`docker`（Windows `desktop status` 为 running 且 WSL 内 `docker info` 成功）、`agentDeck`（单元 active、`daemon.json` 的 `managedBy: "systemd"`、`/auth` 可达）、`windows.task`（任务已注册且启用，脚本存在）、`windows.autologin`（仅 warning）。关掉或不适用的项显示 `[skip]`。`install` 应用后跑同一套检查并对必启项有界等待（常规 30 秒，仅剩 Docker 时放宽到 60 秒），仍失败则退出码 1 并指出项和下一步。

**卸载与手工残留。** `bootstrap uninstall` 注销计划任务、删除生成的 Windows 脚本、停用并删除带 bootstrap 标记的 systemd 单元与等待脚本；**不**回滚 Windows 自动登录、Docker AutoStart、`tailscaled`/`ssh` 的启停状态、`bootstrap.json`、日志、会话与 tmux。要在卸载后继续用 agent-deck，按上面的 systemd 用户单元章节手工管理。

**平台范围。** WSL 完整支持；普通 Linux + systemd 降级支持（跳过 Windows 与 Docker Desktop 项）；非 systemd 主机和 Windows 原生运行 `bootstrap` 报不支持。升级 `agent-deck` 后不需要重新 `install`（Launcher 会自动选 `versions/` 最新版）；需要重新对齐时重跑 `agent-deck bootstrap install` 即可。

## 升级

不发布 npm 包（不向 npm registry 发布 `agent-deck`）；发布物是 GitHub Releases 里的 `agent-deck-<version>.tgz` 与 `latest.json`。

### 用 agent-deck update（GitHub Releases）

`agent-deck update` 读默认清单 `https://github.com/dxinli/agent-deck/releases/latest/download/latest.json`（`AGENT_DECK_UPDATE_URL` 可指向镜像；https，或 loopback 的 http），下载 tarball、校验清单里的 SHA-256，再用 `npm install --prefix <configDir>/versions/<version>.partial --omit=dev --no-save --no-fund --no-audit <tarball>` 安装，确认包版本与 `dist/cli.js` 后原子 rename 到 `<configDir>/versions/<version>`。它不覆盖全局安装、不需要 sudo；全局只保留一个 `agent-deck` Launcher，启动时选择 `versions/` 里最新的版本。每次启动后只保留当前与上一个版本；新版本启动失败（`failed-start`）时回退。

- 空闲或 `agent-deck update --now`：安装后 Launcher 用新版本重启；`update` 等新 Daemon 通过 `/auth` 并确认版本，启动失败回滚时返回非 0。
- 有活跃回合且未 `--now`：Daemon 等所有回合空闲并再过 5 秒才重启；`agent-deck update` 打印等待的会话数后返回 0。
- systemd：只安装并打印 `systemctl --user restart agent-deck.service`。
- 非 Launcher 直接启动：只安装并提示 `agent-deck stop && agent-deck start`。
- attach-started Hub：由附着 Hub 驱动 retire，不自行安装。
- 源码 checkout（`version === "dev"`）：拒绝自更新并提示 `git pull`。

每日自动检查与 UI 更新提示仍然有效，但不会静默自动安装。`--no-update-check`（或 Settings › Launcher 的 `updateCheck`）关闭自动检查；运行中的 Hub 没有更新器时，`agent-deck update` 仍会安装到 `versions/` 并提示手动重启。`npm list -g` 可能仍显示旧的全局版本（实际运行的是 `versions/` 里的最新版）。

### 源码升级（本机）

```sh
git pull
npm install
node scripts/release-local.mjs --no-bump   # 构建、打包并全局安装
```

然后重启 Daemon：直接启动用 `agent-deck restart`，systemd 用 `systemctl --user restart agent-deck.service`。

### Side

被附着的 Side 不会自己轮询更新；由 Hub 发 `side.updateRemote` 驱动（版本不匹配或 attach-started 时提示）：Hub 把当前构建装到 Side，再在 Side 上运行 `agent-deck update`；attach-started Hub 会退休，由 Hub 重新拉起自己的构建。Side 的安装/更新流程中下载 `node-pty` 仍使用 npm registry，与 agent-deck 自身从 GitHub Releases 更新无关。

### 发布（维护者）

推送 `vX.Y.Z` tag 触发 `.github/workflows/release.yml`：校验 tag 与 `packages/agent-deck/package.json` 的 version 一致，跑 typecheck、测试与构建，`npm pack` 出 tarball，用 `scripts/release-manifest.mjs` 生成并校验 `latest.json`，再创建非 prerelease 的 GitHub Release。

## CLI 版本

```sh
claude --version            # Claude Code CLI
codex --version             # Codex CLI
pi --version                # Pi CLI
```

- Claude CLI 路径可用 `AGENT_DECK_CLAUDE_BIN` 覆盖（默认 PATH 里的 `claude`）。
- Codex / Pi 的 CLI 路径和家目录通过它们自己的环境变量（`CODEX_HOME`、`PI_CODING_AGENT_DIR`、`PI_CODING_AGENT_SESSION_DIR`）配置。
- 缺某个 CLI 只影响该 CLI 的会话创建；其它 CLI 照常。

## 前端配置

- Transcript 默认保留 5,000 个已加载 `Part`，可通过构建/开发期环境变量 `VITE_MAX_LOADED_TRANSCRIPT_PARTS`（正整数）覆盖；不新增 Settings 字段。

## Databases 与 Data endpoint

- Databases 是统一 **Tool view**（`/tools`；旧 `/tools/databases` 重定向到 `/tools` 并展开该面板）的右侧面板，只显示 **Machine** 区（Linux/WSL 宿主服务 + Docker 容器），不显示 **Projects** 区；Project 类来源由工作台 **Project Databases** Pane 展示。首次展开面板或 Refresh 时扫描，不做后台常驻监视。详细发现规则、身份合并和 DSN 映射见 `docs/architecture/databases.md`。
- Data endpoint 只在 Daemon 以 `--tailscale`（或 Launcher 保存的 Tailscale 开启）运行时可用；未开启仍可发现来源，但 Open in DBX / Copy DSN 禁用。Daemon 在 loopback 监听固定端口，每个新连接时现查来源当前实际端口并双向转发，再由 `tailscale serve --tcp=<port> tcp://127.0.0.1:<port>` 暴露到 tailnet。
- 端口范围 `15432–16383`，按需分配并写入 `<configDir>/data-endpoints.json`（0600，Hub 本地，不同步到 Side）。Forget 只删除映射并把端口放进 `retired`，端口永不复用；因此已保存的 DBX 连接不会悄悄指向另一个服务。
- 数据库凭据不由 agent-deck 持久化：`databases.list` 从不返回密码，`databases.connection` 默认 `includePassword=false`，只有用户显式点击 Open in DBX with password / Copy DSN with password 时才把密码放进当次深链或剪贴板。日志与错误不包含密码或带密码的 DSN。
- Open in DBX 由浏览器所在设备直接跳 `dbx://connection/new?...`（Daemon 不启动 DBX，也不经 `fs.openExternal` / `machine.openExternal`）；Host-local 与 Remote 桌面浏览器都可用，移动端不显示 DBX 入口。默认深链不带密码、不加 `one_time`；有密码时需显式点击 Open in DBX with password / Copy DSN with password。未分配 endpoint 的首次 Open / Copy 会按需分配。无 Tailscale、端口冲突、Docker 无权限、来源不可达、compose service 未运行、缺少凭据或引擎不支持时，页面显示明确状态，不显示死按钮；深链打不开或无法确认时提示并保留 Copy DSN 兜底。
- DBX 0.6.85 的 `dbx://connection/new` 没有 RabbitMQ/AMQP field-mode profile；RabbitMQ 行仍生成 `type=rabbitmq` 深链，若客户端不识别，使用 Copy DSN 兜底。

## 排障

### `port is already in use`

换 `--port`，或看 `<configDir>/daemon.json` 里的 pid/port 是不是另一个还在跑的 daemon。`agent-deck start` 发现 pid 活着但 `/auth` 不通会报冲突，不会另起一个；确认那个进程是什么再处理。

### `agent-deck start` 起不来 / `agent-deck stop` 超时

看 `<configDir>/daemon.log` 的尾部（`start` 失败会直接打印日志尾部，最多最近 4,000 字符）。`stop` 超过 10 秒只报错并提示 `--force`，不会自动 SIGKILL；确认可以硬杀后再用 `agent-deck stop --force`。systemd 管理时改用 `systemctl --user status agent-deck` 与 `journalctl --user -u agent-deck`，`stop`/`restart` 命令会拒绝并提示 `systemctl`。

### `tmux_missing`

装 tmux（3.2+），并确保在 PATH 里。Linux 上也可能是 `PATH` 被 systemd 最小化了（在单元里设 `Environment=PATH=…`）。

### Databases 无法 Open in DBX / Data endpoint 不可用

确认 Daemon 以 `--tailscale` 启动（或用 `agent-deck start --tailscale`），`tailscale status` 正常，且 `tailscale serve` 能绑定 `15432–16383` 中的端口。未发布端口的 Docker 容器、未运行的 compose service 和只监听 Unix socket 的数据库不会生成可用 endpoint。若页面显示 Docker 无权限，确认运行 Daemon 的用户能执行 `docker ps`；若单个 endpoint 冲突，可在页面 Forget 后重新分配（旧端口不会复用）。若桌面 DBX 没有被浏览器唤起，确认客户端已安装 DBX 0.6.85+ 并注册了 `dbx://` protocol handler；也可直接使用 Copy DSN。

### `claude_missing` / `codex_missing` / `pi_missing`

把对应 CLI 装好并登录；或设 `AGENT_DECK_CLAUDE_BIN`。

### FIFO 丢失 / Attach PTY 死亡

daemon 会重建 Attach PTY/FIFO；会话本身在 tmux 里没丢。还不行就重启 daemon（直接启动用 `agent-deck restart`，systemd 用 `systemctl --user restart agent-deck.service`），tmux 会话会被重新认领。

### Hook 状态显示 "degraded"

hook 回调失败/超时（只要降级，不阻塞 TUI）。看 daemon 日志里 `agent-deck:` 开头的行；Codex 的 hook 需要先信任（agent-deck 不会替你批准信任）；Pi 的钩子是每会话的 extension。

### 升级到 7.0.0 后旧会话不见了

7.0.0 的改名是靠一次性迁移脚本完成的（脚本已从代码库删除，需要时在 7.0.0 的 git 历史里找）：config 目录要搬到 `~/.config/agent-deck`，在跑的 tmux 会话名要从 `ccui_<id>` 改成 `adeck_<id>`（reconcile 只认 `adeck_*`）。检查：

```sh
tmux -S ~/.config/agent-deck/tmux.sock ls | grep adeck_
ls ~/.config/agent-deck/tui-sessions.json
```

## 备份 / 还原

- 备份 config 目录 + CLI 自己的目录（`~/.claude`、`~/.codex`、Pi agent 目录）。
- 还原：停 daemon → 放回目录 → 起 daemon。
- `data-endpoints.json` 随 config 备份；DBX 自己的连接与凭据保存在客户端，不在 agent-deck 的备份里。

## 性能

性能预算与回归门禁见 ADR-0009 与 ADR-0050；本地入口 `npm run test:perf`（TUI 预算脚本 `packages/e2e/perf/tui-budgets.ts`，另有工作台综合脚本 `reconnect-burst.ts`；需真浏览器与 tmux，不进 CI），报告默认写到 `.vitest/perf/`，可用 `--baseline <file>` 对比基线（p95 退化 >10% 时非零退出）。
