# CLI 参考

`agent-deck` 一个命令：不带参数启动 daemon；带子命令是 **Client command**（问运行中的 daemon 一句就退出）。参数优先于环境变量，环境变量优先于 Settings › Launcher 里存的值。

## 启动 daemon

```text
agent-deck [options]
```

| 选项 | 环境变量 | 说明 |
|---|---|---|
| `--port <n>` | `PORT` | 监听端口（默认 4280） |
| `--roots <paths>` | `AGENT_DECK_ROOTS` | 允许的目录（用 PATH 的分隔符分隔；默认 home） |
| `--hostname <name>` | `AGENT_DECK_HOSTNAME` | 已有 HTTPS 反代（如 tailscale serve）的域名 |
| `--tailscale` | `AGENT_DECK_TAILSCALE=1` | 用 `tailscale serve --https=443` 提供 HTTPS 并打印链接 |
| `--lan` | `AGENT_DECK_LAN=1` | 同时监听 `0.0.0.0`（明文 HTTP；token 在网上可读；禁用 push / 安装应用） |
| `--no-update-check` | `AGENT_DECK_UPDATE_CHECK=0` | 不查 npm 新版本 |
| `--no-os-notify` | `AGENT_DECK_OS_NOTIFY=0` | 没有浏览器订阅 push 时不发桌面通知 |
| `--no-open` | `AGENT_DECK_OPEN=0` | 启动时不自动打开浏览器 |
| `-v`, `--version` | — | 打印版本 |
| `-h`, `--help` | — | 打印帮助 |


## Client 命令

```text
agent-deck status                           # daemon 是否在跑、版本、端口、会话计数
agent-deck open [sessionId|path] [--print]  # 打开应用/某个会话/文件/把目录加成 Project；--print 打印链接
agent-deck sessions [--project <dir>] [--state <state>] [--archived]
agent-deck projects
agent-deck workers                          # 保留命令（恒为空）
agent-deck addon dev <path>                 # 本地 addon 开发模式
agent-deck update                           # 安装最新版本，下次启动生效
```

通用选项：`--json`（机器输出）、`--port <n>`（默认读运行中 daemon 的 `daemon.json`）、`--token-file <path>`（默认 `AGENT_DECK_TOKEN_FILE`，否则 `<configDir>/token`）。

退出码：`0` 成功，`1` daemon 返回错误，`2` 用法错误，`3` daemon 没在跑或没有 token。

Client command 从不启动 daemon，也不创建 token；通过 `<configDir>/daemon.json` 找 daemon。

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
| `AGENT_DECK_UPDATE_REGISTRY` | 更新检查的 npm registry（https，或 loopback 的 http） |
| `AGENT_DECK_VAPID_SUBJECT` | Web Push 的 VAPID subject |
| `AGENT_DECK_WEB_ROOT` | 用别的 web 构建目录 |
| `AGENT_DECK_SHORTCUT_DIR` | 快捷方式目录（测试/自定义） |
| `AGENT_DECK_OPEN_LOG` | `open` 的日志文件（调试） |
| `AGENT_DECK_IDLE_CLOSE_MINUTES` / `_IDLE_RELEASE_MINUTES` | 保留（当前未使用） |

内部/协议用（由 agent-deck 自己设置，一般不要动）：`AGENT_DECK_CHECK`、`AGENT_DECK_SETUP`、`AGENT_DECK_PHASE`、`AGENT_DECK_STARTED_BY`、`AGENT_DECK_LAUNCHER`、`AGENT_DECK_RESTARTED`、`AGENT_DECK_ATTACH_SOCK`、`AGENT_DECK_TEST_SCHEMA`。

CLI 自己的环境（会透传给会话）：`CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`PI_CODING_AGENT_DIR`、`PI_CODING_AGENT_SESSION_DIR`。
