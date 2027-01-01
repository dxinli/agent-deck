# ADR-0043：全栈自启动（Windows + WSL 的 bootstrap）

- 状态：accepted（2026-12-30）；已实现
- 关联：沿用 [ADR-0020](0020-tailscale-remote-access.md)（WSL 里的 `tailscaled` 与 `tailscale serve`）、[ADR-0023](0023-hub-attach-and-sides.md)（Hub / Side）、[ADR-0029](0029-daemon-lifecycle-commands.md)（Lifecycle command 与 `managedBy: "systemd"`）

## 背景

Hub 常驻在一台 Windows 小主机的 WSL 发行版里（systemd 开启、Docker Desktop 绑定了该 distro），工作电脑通过 Tailscale 连它。Windows 更新自动重启后，WSL 发行版不会自己启动，Docker Desktop 的登录自启是关的，`agent-deck` 是手工 detached 拉起的，`sshd` 也没有开机启用——离家时整套工作环境不可达。`docs/reference/ops.md` 只有手写 systemd 单元的说明，Windows 侧和 WSL 发行版启动没有任何托管。

## 决定

**命令与配置。** 新增 **Bootstrap command**：`agent-deck bootstrap install | status | uninstall [--json]`。它不创建 token、不启动 daemon、不做更新检查；`isDaemonRun` 把它当作非 Daemon 启动。机器相关的期望状态放在 `<configDir>/bootstrap.json`（0600，随 config 备份）：`version: 1`、五个组件开关（`wsl`、`dockerDesktop`、`tailscale`、`sshd`、`agentDeck`，缺省全开）、`dockerAutoStart`（缺省 `false`）和可选的 `windows: { distro, wslUser, user }` 覆盖。第一次 `install` 把自动探测到的值写进配置；其余超时、日志路径、探活命令都是代码常量。配置是**期望状态**：`install` 做 reconcile，矛盾配置（daemon 用 `--tailscale` 却关闭 `tailscale`，或打开 `dockerAutoStart` 却关闭 `dockerDesktop`）在动手前以退出码 2 拒绝。平台边界：WSL 完整支持；普通 Linux + systemd 降级支持（跳过 Windows 与 Docker Desktop 项）；非 systemd 主机和 Windows 原生运行 `bootstrap` 报不支持并指引到 WSL。

**启动链（Windows 侧）。** Windows Update 重启后停在登录界面，Docker Desktop 又依赖用户会话，所以前提是一次性开启 Windows 自动登录（`netplwiz` 或 Sysinternals Autologon）。bootstrap **不保存 Windows 密码**，不自动开启自动登录：`install` / `status` 检测 `AutoAdminLogon`，未开启时给出指引（`status` 里是 warning，不使退出码失败）。`install` 通过 `/mnt/c/...` 的 interop 调 `powershell.exe`，在 `%LOCALAPPDATA%\agent-deck\bootstrap-logon.ps1` 生成登录脚本，并注册当前用户的登录时计划任务 `AgentDeckBootstrap`（`Register-ScheduledTask -AtLogOn`，不需要管理员）。脚本只做两件事：`wsl.exe -d <distro> -u <wslUser> -- /bin/true` 拉起发行版（3 次、间隔 10 秒的有界重试），以及幂等启动 `Docker Desktop.exe`（未在运行时才启动）；日志写 `%LOCALAPPDATA%\agent-deck\bootstrap.log`（超过 1 MiB 轮转为 `.1`），不弹窗、不阻塞登录、不另加保活进程。WSL 发行版里的 systemd（`/etc/wsl.conf` 的 `systemd=true`）加 linger 会接着启动 enabled 的单元。

**托管组件与 WSL 内 systemd。** 五个组件各自可开关、各自探活：

1. **wsl**：systemd 运行（`running` 或 `degraded`）且当前用户的 linger 开启；安装时确保 `loginctl enable-linger`。
2. **dockerDesktop**：登录脚本拉起 Docker Desktop；`dockerAutoStart` 为 `true` 时把 `%APPDATA%\Docker\settings-store.json` 的 `AutoStart` 设为 `true`（文件缺失或 JSON 非法时跳过并报告）。daemon 与 Docker 并行启动，不等 Docker（Databases 面板本来就在展开时扫描）。探活要求 Windows 侧 `docker desktop status` 为 running，且 WSL 内 `docker info` 成功（证明 distro 集成生效）。
3. **tailscale**：只托管 WSL 里的 `tailscaled`（Windows 上的 Tailscale 客户端不纳入）。`--tailscale` 与 Data endpoint 都依赖 WSL 的 `tailscale` CLI。探活要求 `BackendState=Running` 且 `tailscale serve status --json` 可读（当前用户是 operator）。
4. **sshd**：`ssh.service` active 且 22 端口监听（默认启用，可在配置里关闭）。启用/停用系统级服务走 `sudo systemctl enable --now` / `disable --now`（先试 `sudo -n`，需要时回退到交互式 sudo）；已启用且 active 时不调用 sudo。
5. **agentDeck**：生成并启用 `~/.config/systemd/user/agent-deck.service`，`ExecStart` 用绝对 `node` + 绝对 launcher 路径（`AGENT_DECK_LAUNCHER_PATH` 或 `resolveLauncherPath`，稳定路径让 `agent-deck update` 后 Launcher 自动选 `versions/` 最新版，升级无需重新 install），参数由 **Settings › Launcher** 派生（端口、roots、`--tailscale`、`--lan`、`--no-update-check`、`--no-os-notify`）并固定加 `--no-open`；接管手工 daemon 时以该进程实际生效的 argv/env（叠加 Settings › Launcher）为准，避免手工启动的 `--tailscale` 等参数被丢掉；单元带 `Environment=PATH=…`（安装时的 PATH，保证 nvm 的 node、`~/.local/bin/claude`、tmux 在 systemd 环境里找得到）和 `KillMode=process`（只给 daemon 发信号，tmux server 与 SESSION 不受影响）。daemon 用 `--tailscale` 时单元加 `After=network.target tailscaled.service`、`Wants=tailscaled.service`、`TimeoutStartSec=150` 和 `ExecStartPre` 调 `<configDir>/bootstrap/wait-tailscale.sh`：最多等 120 秒让 `BackendState` 变 `Running`，超时也退出 0，由 `Restart=on-failure`、`RestartSec=5` 继续重试（daemon 在 tailscale 预检失败时 exit 2）。已有但不是 bootstrap 生成的 `agent-deck.service` 报 `unit_conflict` 拒绝覆盖。探活要求单元 active、`daemon.json` 的 `managedBy: "systemd"`、`/auth` 可达。

**接管与生命周期。** 首次 `install` 遇到非 systemd 管理的运行中 daemon 时自动无缝接管：经已认证 WebSocket 发 `daemon.stop`（最多等 10 秒退出，不 `kill-session`，tmux 会话保留），停不掉则报 `takeover_failed` 中止，且不改配置、systemd 或 Windows 状态；成功后 `systemctl --user enable/start` 新单元。重复 `install` 幂等：单元内容未变且已在跑不重启；内容变了才 `restart`。`agent-deck update` 行为不变（systemd 管理下只打印 `systemctl --user restart agent-deck.service`）。`uninstall` 只撤销 bootstrap 创建的东西：注销 Windows 计划任务、删生成脚本、停用并删除带标记的单元、删等待脚本；**不**回滚 Windows 自动登录、Docker AutoStart、`tailscaled`/`ssh` 的启停状态、`bootstrap.json`、日志、会话与 tmux，并打印这些未动项。

**探活、失败与验收。** `status` 是即时快照，逐项输出 `[ok]`/`[FAIL]`/`[warn]`/`[skip]`（`--json` 给 `{ ok, checks }`）；任何必启项失败则退出码 1，warning 不影响退出码；无效配置退出码 2。`install` 应用后跑同一套检查并对必启项做有界等待：常规 30 秒，仅剩 Docker 失败时放宽到 60 秒；仍失败则退出码 1 并指出项与下一步。各组件互相独立（Docker 失败不影响 daemon；tailscaled 失败时 daemon 按单元重试），不向 Windows 弹窗、不阻塞登录；v1 不做重启后的后台主动自检或通知。“启动成功”的验收标准是**服务层可达**（WSL、tailscale、sshd、daemon 就绪，远端浏览器能打开工作台）；重启 WSL 会杀掉 tmux server 与会话，会话恢复不在本决定范围。

**文档与测试。** 本 ADR、`docs/reference/ops.md` 的操作章节、`docs/reference/cli.md` 的命令参考；测试用注入的 `Exec` 假实现和临时目录断言生成的单元/脚本内容、配置校验、探活判定、reconcile 与接管流程，CI 不触碰真实 Windows 调度器或 systemd。

## 取舍

- **由 WSL 里的 CLI 通过 interop 管理 Windows 侧，而不是 Windows 侧独立安装包**：一个入口、一份配置、一次 `install` 即可；代价是必须开启 Windows interop，且 PowerShell/任务注册失败只能靠错误信息和日志排障。
- **自动登录交给用户手动开启，bootstrap 只检测**：不在 agent-deck 里保存 Windows 密码（注册表明文或 LSA secret 都不该由它持有）；代价是全新机器上多一个一次性手工步骤，未做时 `status` 只给 warning 而不阻止其他组件自启。
- **systemd 拥有 daemon 生命周期**：沿用既有 `managed_by_systemd` 边界与 journald 日志，单元由 bootstrap 生成与校验；代价是 `agent-deck stop/restart` 在 systemd 下不可用，需用 `systemctl --user`。
- **Windows 登录脚本只拉起发行版与 Docker Desktop**：其余全部交给 WSL 内 systemd 单元，依赖关系（tailscale → daemon）和重试都在 unit 里表达；代价是 Windows 侧无法看到 WSL 服务是否最终健康，需要 `agent-deck bootstrap status` 主动检查。
- **默认由 bootstrap 任务拉起 Docker Desktop（`dockerAutoStart: false`）**：避免任务与 Docker 自身登录自启两套机制竞争；需要原生 AutoStart 的用户可在配置里打开。
