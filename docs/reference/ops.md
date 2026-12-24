# 运维与部署

## 隔离与信任边界（先读）

- Daemon 默认只监听 `127.0.0.1`；`--lan` 是明文 HTTP（token 可被网段内读到），只在信得过的网络用。
- `--tailscale` 用 `tailscale serve --https=443` 反代到 loopback，给手机等设备 HTTPS；`--hostname` 用你已有的 HTTPS 反代。
- 允许的目录（`--roots`，默认 home）就是权限边界；Host-local browser 的 Filesystem tab 与 HOME Terminal 可以越过它（ADR-0015），Remote browser 不能。
- 文件权限：`token`、`daemon-id` 0600；attach socket 0600；tmux socket 0600；config 目录 0700。

## 文件与权限

`<configDir>` = `~/.config/agent-deck`（`$XDG_CONFIG_HOME/agent-deck`；Windows `%APPDATA%\agent-deck`）。完整文件清单见 `docs/architecture/protocol.md#配置目录与文件`。

- 备份：拷整个 config 目录即可（token、settings、projects、tui-sessions、history、addons…）；会话的对话正文在 CLI 自己的目录里（`~/.claude`、`$CODEX_HOME`、Pi agent 目录）。
- 日志：daemon 输出 `agent-deck:` 前缀的行；attach 日志 `<configDir>/attach-hub.log`。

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
# 只给 daemon 发信号：tmux server 是分离的，必须比 stop/restart 活得久（C3）。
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

`--no-open`：不在主机上开浏览器；配对链接打在日志里（用 `which agent-deck` 的绝对路径）。

停止 / 重启：

```sh
systemctl --user restart agent-deck.service   # 只重启 daemon，tmux 会话照活
```

不要 `kill` tmux server，除非你真的想结束所有会话。

## 升级

不发布 npm 包，按下面两种方式之一：

- 源码升级（本机）：`git pull` → `npm install` → `node scripts/release-local.mjs --no-bump`（构建、打包、全局安装）→ 重启 daemon。
- `agent-deck update`：查 npm `agent-deck/latest` 装到 `<configDir>/versions/`，下次启动由 launcher 跑最新版（本项目不发布 npm，所以通常是无更新）。

被附着启动的 Side 不会自己装更新；Hub 可以发 `side.updateRemote` 让 Side 更新（版本不匹配时提示）。

## CLI 版本

```sh
claude --version            # Claude Code CLI
codex --version             # Codex CLI
pi --version                # Pi CLI
```

- Claude CLI 路径可用 `AGENT_DECK_CLAUDE_BIN` 覆盖（默认 PATH 里的 `claude`）。
- Codex / Pi 的 CLI 路径和家目录通过它们自己的环境变量（`CODEX_HOME`、`PI_CODING_AGENT_DIR`、`PI_CODING_AGENT_SESSION_DIR`）配置。
- 缺某个 CLI 只影响该 CLI 的会话创建；其它 CLI 照常。

## 排障

### `port is already in use`

换 `--port`，或看 `<configDir>/daemon.json` 里的 pid/port 是不是另一个还在跑的 daemon。

### `tmux_missing`

装 tmux（3.2+），并确保在 PATH 里。Linux 上也可能是 `PATH` 被 systemd 最小化了（在单元里设 `Environment=PATH=…`）。

### `claude_missing` / `codex_missing` / `pi_missing`

把对应 CLI 装好并登录；或设 `AGENT_DECK_CLAUDE_BIN`。

### FIFO 丢失 / Attach PTY 死亡

daemon 会重建 Attach PTY/FIFO；会话本身在 tmux 里没丢。还不行就重启 daemon（`systemctl --user restart agent-deck`），tmux 会话会被重新认领。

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

## 性能

性能预算与回归门禁见 ADR-0009；测量脚本在 `packages/e2e/perf/`（`tui-budgets.ts`、`reconnect-burst.ts`，需真浏览器/真 CLI，不进 CI）。
