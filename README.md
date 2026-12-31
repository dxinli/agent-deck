# agent-deck

在你自己机器（们）上运行**终端 coding agent 会话**的浏览器工作台。

真实跑一个终端里的 `claude`（Claude Code CLI）、`codex`（Codex CLI）或 `pi`（Pi CLI）：会话在 tmux + PTY 里，浏览器用 xterm 渲染真实终端——不抓屏、不把 TUI 解析成聊天。旁边配上文件、git、终端、Spec/Tickets/Artifacts 和 addons。一个 Hub 还可以把 WSL、Docker、SSH 主机上的 Side 挂在自己下面。

> 当前版本 **7.1.4**（7.0.0 从 `claude-code-ui` 改名，见 `CHANGELOG.md` 和 `docs/adr/0017-…`）。

## 你需要什么

- Node.js 22+
- tmux 3.2+（`tmux -V` 能看到）
- 至少一个 CLI：`claude`、`codex` 或 `pi`（按需装，各自登录好）
- Linux / macOS / Windows（Windows 上通过 WSL）

## 安装与启动

这个项目不发布 npm 包，从源码构建并本机安装；装好后 `agent-deck update` 从 GitHub Releases 安装新版本到 `<configDir>/versions/`（不改全局安装，也不需要 sudo）：

```sh
git clone https://github.com/dxinli/agent-deck.git
cd agent-deck
npm install
npm run build
node scripts/release-local.mjs --no-bump   # 打包并全局安装 agent-deck 命令
```

前台运行（打印配对链接和二维码，打开链接即用）：

```sh
agent-deck
```

也可以后台运行（日志在 `<configDir>/daemon.log`，等 Daemon ready 后返回，不打开浏览器；交互式终端的 `start` / `restart` 会打印配对链接和二维码，`--tailscale` 时二维码指向 Tailscale HTTPS 地址）：

```sh
agent-deck start --tailscale    # Daemon 参数与前台启动相同
agent-deck open --print         # 非交互/--json 场景在另一终端打印配对链接（daemon.log 不含 token）
```

常用参数（前台与 `start` 相同）：

```sh
--port 4280          # 指定端口（默认 4280）
--roots ~/code       # 允许的项目根目录（默认 home）
--tailscale          # 通过 Tailscale Serve 给手机等设备 HTTPS 访问
--lan                # 0.0.0.0 明文 HTTP（局域网；会提示风险）
--hostname app.lan   # 用已有的 HTTPS 反向代理域名
--no-open            # 不自动打开浏览器
--version / --help
```

不想装全局，也可以在仓库里直接跑：`npm start`（先 `npm run build`）。

## 你会得到什么

- **TUI Session**：一个会话 = 一个 CLI 在一个目录里的真实终端。会话在 tmux 里，关掉浏览器或重启 daemon 都还在；Daemon 重启后自动认领。
- **会话列表与标签**：按 Project 分组；支持多个 CLI（Claude Code / Codex / Pi），默认 CLI 可在 Settings 和 Project settings 改。终端里自己开的 CLI 会话也会以只读的 External terminal conversation 出现，可以 "Continue in TUI" 收编。
- **语义旁路**：只读 Transcript 面板（对话、工具卡、subagent run）、Permission Card、标题与状态（running / needs input / idle / exited）；hooks 尽力而为，不阻塞 TUI。
- **文件与 Git**：Files 列表 + 文件弹窗编辑器（CodeMirror）+ 图片/媒体查看、find/replace、Local history 与 Timeline；Git Pane（Current changes 的 diff、commit、rollback、冲突条 + 提交历史）、分支切换与 worktree（Created branch 会随 worktree 一起删）、pull request 入口。
- **Tool view（Filesystem / Terminal / Databases）**：Host-local browser 可以看整机文件和 Side 的 HOME 终端，并查看 Databases；Remote browser 只看允许的根。
- **多机（Hub + Side）**：把 WSL 发行版、Docker 容器、SSH 主机当 Side 挂上来；Hub 把会话、终端和路径请求路由过去，SSH Side 的会话在管道断开后仍然活着。
- **Work（Spec / Tickets / Artifacts）**：`.scratch/<slug>/spec.md`、`issues/NN-slug.md` 或 GitHub Issues（按 Project 的 issue tracker）、`.scratch/**/*.html` 预览，合并在一个 Pane 里按父子关系浏览。
- **Addons**：主题、面板、slash command、消息/代码块渲染器，从 git 或本地目录安装，按能力授权，在 sandbox iframe 里运行。
- **PWA 与通知**：手机可安装、Web Push 通知；无 push 时用系统桌面通知。
- **键盘**：命令面板、quick open、可重绑的快捷键与 prefix 键。

## 启停与更新

```sh
agent-deck start [daemon options]   # 后台启动（detached Launcher）；等 ready 才返回
agent-deck stop                     # 优雅停机（tmux 会话继续活着）
agent-deck stop --force             # 直接 SIGKILL
agent-deck restart                  # 让 Launcher 用原参数重启
agent-deck update                   # 从 GitHub Releases 安装最新版本，空闲后重启
agent-deck update --now             # 安装后立即重启（不等活跃回合结束）
```

- `start` 接受与前台启动相同的 Daemon 参数，默认 `--no-open`，日志追加到 `<configDir>/daemon.log`（超过 10 MB 启动前轮转为 `daemon.log.1`）。交互式终端（非 `--json`）下 `start` / `restart` 在就绪/完成重启后会打印配对 URL 和二维码，`daemon.log` 不含 token。已运行返回 0，不会起第二个 Daemon。
- `stop` / `restart` 通过运行中 Daemon 的 WebSocket 工作；`stop` 不杀 tmux 会话，`restart` 复用退出码 `75` 由 Launcher 用原参数重新拉起（未运行时等同 `start`）。
- systemd 管理时（`daemon.json` 的 `managedBy: "systemd"`），`agent-deck stop|restart` 会拒绝，请用 `systemctl --user stop|restart agent-deck.service`；`agent-deck update` 也只安装并打印这条命令。
- 更新读 GitHub Releases 的 `latest.json`，校验 tarball 的 SHA-256 后装到 `<configDir>/versions/`；每日检查和 UI 更新提示会提示新版本，但不会静默安装。`AGENT_DECK_UPDATE_URL` 可改用镜像清单。

## 终端里的 client 命令

在 daemon 运行时，另一个终端可以问它：

```sh
agent-deck status                  # 状态（--json 给脚本用）
agent-deck open                    # 打开应用（--print 打印配对链接）
agent-deck open <file|folder>      # 在应用里打开文件，或要求把目录加成 Project
agent-deck sessions                # 会话列表（--project、--state）
agent-deck projects                # Project 列表
agent-deck addon dev <path>        # 本地 addon 开发模式
agent-deck update [--now]          # 从 GitHub Releases 安装最新版（--now：立即重启）
```

Client command 从不启动 daemon，也不创建 token；它通过 config 目录里的 `daemon.json` 找到运行中的 daemon（`update` 在没有 Daemon 时直接安装到 `<configDir>/versions/`，下次启动生效）。

## 配置与数据

- config 目录：`$XDG_CONFIG_HOME/agent-deck`（默认 `~/.config/agent-deck`）；Windows 上 `%APPDATA%\agent-deck`。
- 里面有：`token`、`daemon.json`、`daemon.log`、`settings.json`、`projects.json`、`sides.json`、`tui-sessions.json`、`tmux.sock`、`history/`、`addons/`、`versions/`、`uploads/` 等。
- 会话的对话历史不在这里：Claude 在 `~/.claude/projects/…`，Codex 在 `$CODEX_HOME/sessions/…`，Pi 在 Pi 的 agent 目录里——agent-deck 只读它们。
- 环境变量（如 `AGENT_DECK_ROOTS`、`AGENT_DECK_HOSTNAME`、`AGENT_DECK_TAILSCALE`）与完整的 CLI 参数表见 `docs/reference/cli.md`。

## 从 6.x（claude-code-ui）升级

7.0.0 把产品名从 `claude-code-ui` 改成了 `agent-deck`：config 目录（`~/.config/agent-deck`）、环境变量（`AGENT_DECK_*`）、tmux 前缀（`adeck_<id>`）、addon SDK/manifest 字段等全部换成新名，不保留旧名兼容。

7.0.0 发布时带的一次性迁移脚本 `scripts/migrate-from-claude-ui.mjs` 只跑了一次，**已从代码库删除**（需要时在 7.0.0 的 git 历史里找）：停旧 daemon → 脚本搬 config 目录、把 tmux 会话 `ccui_<id>` 改名 `adeck_<id>`、改已装 addon 的 `addon.json` 和仓库里的 git config 标记 → 装 `agent-deck` 启动。网页端当时的一次性 localStorage 拷贝片段（`claude-ui.*` → `agent-deck.*`）也已删除；shell / systemd 里的 `CLAUDE_UI_*` 手动改成 `AGENT_DECK_*`。

## 文档

| 文档 | 内容 |
|---|---|
| `AGENTS.md` | 给 coding agent 的项目说明（也是给新同事的入口） |
| `CONTEXT.md` | 术语表 |
| `docs/architecture/` | 系统设计：overview / sessions / sides / protocol / addons |
| `docs/reference/` | CLI、settings、快捷键、运维 |
| `docs/adr/` | 决策记录 |
| `docs/testing.md` | 测试策略与关键旅程 |
| `docs/agents/` | issue tracker、triage 标签、domain docs 约定 |

## License

MIT
