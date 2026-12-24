# 架构概览

**agent-deck** 是一个在你自己机器（们）上运行终端 coding agent 会话的浏览器工作台。核心取向是 **terminal-first**：会话区就是真实终端，语义（状态、标题、Transcript、权限卡）来自 CLI 自己的文件和 hooks，不从屏幕反推。

术语以 `CONTEXT.md` 为准。下面说“怎么工作”。

## 组件

```
┌────────────── 浏览器（Svelte 5 + xterm.js，PWA） ──────────────┐
│  main area（标签/分屏）  dock（side / bottom panel）  通知       │
└──────────────┬───────────────────────────────────────────────┘
               │ HTTP + WebSocket（token，subprotocol `agent-deck`）
┌──────────────▼────────────── Hub（本机 Daemon）───────────────┐
│  路由 side-routes.ts → 本地处理 或 转给拥有它的 Side            │
│  ├─ 会话管理（tui-session/）：tmux 会话 + Attach PTY + 缓冲     │
│  ├─ CLI adapter（claude / codex / pi）：启动、hooks、transcript │
│  ├─ 文件 / git / 终端 / Local history / settings / addons      │
│  └─ Side 管理：WSL / Docker / SSH 上的同款 Daemon（attach 管道） │
└──────────────┬───────────────────────────────────────────────┘
               │ tmux socket（<configDir>/tmux.sock）
        tmux server ── 每个 TUI Session 一个窗口（真实 CLI 进程）
               │
   CLI 自己的文件：Transcript（JSONL）+ hook 回调 → 只读旁路
```

- **Daemon** 一个进程做完一切：静态资源、WebSocket、settings、会话、git、终端。没有单独的数据库。
- **Hub / Side**：浏览器连的是 Hub；Side 是另一台机器（或 WSL / 容器）上的同款 Daemon，由 Hub 通过 attach 管道挂上。每台机器只有一个 Hub。
- **持久化**：TUI Session 的宿主是 tmux server（不是 Daemon 进程）；对话历史是 CLI 自己的 Transcript；Daemon 在 config 目录里只存自己的状态（设置、会话登记表、本地历史、缓存等）。
- **语义**：Transcript（只读）+ Hook Event（尽力而为）→ Part / Activity / 权限卡 / 标题。**不抓屏**。

## 包（packages/）

| 包 | 做什么 |
|---|---|
| `daemon` (`@agent-deck/daemon`) | 上面的一切服务端逻辑与测试；`tsx src/main.ts` 启动 |
| `protocol` (`@agent-deck/protocol`) | `ClientMessage`/`ServerMessage`、Parts、`CliName`/能力表、addon 类型、git/文件辅助 |
| `web-svelte` (`@agent-deck/web-svelte`) | 唯一 Web 应用（Svelte 5 + Vite + Tailwind + xterm + CodeMirror） |
| `web` (`@agent-deck/web`) | 纯 TS 逻辑包：i18n、tabs/layout/workspace 状态、theme、shortcuts、public 资产、Vite 插件。**不是应用** |
| `addon-sdk` (`@agent-deck/addon-sdk`) | addon 浏览器侧桥（`agent-deck-addon.js` + `.d.ts`，无构建） |
| `agent-deck` | 可安装的 CLI 包：`bin/agent-deck` → `dist/launcher.js`；构建把 daemon、web、side bundle 打进 `dist/` |
| `e2e` (`@agent-deck/e2e`) | Playwright + playwright-bdd（真 daemon + 真 Claude CLI，不进 CI） |

## 内联可视化（visualize）

回复里的 ```` ```visualize ```` 代码块由 web-svelte 的 `VisualizeFence` 渲染：代码块里是自包含的 HTML 片段（或一个 `.html` 文件的绝对路径，经 `fs.read` 读取，必须在允许的根内），画在 `sandbox="allow-scripts"` 的 iframe 里——iframe 的页面是 Daemon 的 `/visualize` shell（严格 CSP：内联脚本 + 常见图表 CDN，`connect-src 'none'`，只能被自家页面 frame）。shell 收到宿主发来的 `render` 消息后，把文档替换成 fence 的 HTML，加上主题变量和内置组件套件（`packages/protocol/src/visualize-kit.ts`），并回报高度与主题变化。宿主侧开关是 `VisualizeContext`（app-root 设为开），读取文件是 `VisualizeReadContext`。skill 由 `plugins/visualize` 插件提供（Claude Code 插件市场安装）。

## 一次浏览器请求怎么走

1. 浏览器连到 Hub 的 WebSocket（`/`，带 token；见 `docs/architecture/protocol.md`）。
2. 每条客户端消息按它的 **Routing class**（`packages/daemon/src/side-routes.ts`）找到目标：`hub`（Hub 自己）、`session`（拥有该 Session ID 的 daemon）、`sessionOrPath`、`path`（按路径归属的 Side）、`terminal`、`named`（按 `side` 字段）、`explicit`（必须显式给 `side`：Filesystem 页与 HOME Terminal）、`request`（发起请求的那个 Side）或 `fanOut`（所有 ready 的 Side，回包合并）。
3. 目标是本机就在 Hub 内处理；是 Side 就经 attach 管道的帧（`ready`/`hb`/`running`/`push`/`message`/`git`）转发。

## 访问方式

- 默认只监听 `127.0.0.1`（loopback）。
- `--lan`：绑 `0.0.0.0`，明文 HTTP；token 在网络上可读；禁用 push 与应用安装，可用系统桌面通知。
- `--tailscale`：预检 Tailscale，`tailscale serve --https=443` 反代到 loopback，打印 HTTPS hostname。
- `--hostname`：用已有的 HTTPS 反向代理域名。
- Origin / Host 白名单 = loopback + 配置的 hostnames。

## 不变量（违反了就是 bug）

1. **会话区是真实 TUI 终端**：只渲染 PTY 字节流；不得用时间线/composer/聊天卡片当主视图。
2. **禁止抓屏生成语义**：消息、工具调用、权限卡、Activity 只来自 Transcript 与 Hooks。
3. **PTY + tmux 是唯一的输入与持久化路径**：一个 TUI Session 一个 Attach PTY；tmux 是宿主；Daemon 退出不杀 tmux。
4. **终端尺寸只有一个来源**：Attach PTY 的尺寸；多客户端时最新一次 Resize 胜出；不直接 `resize-window`。
5. **Transcript 只读**：不改写、不删除、不迁移、不重命名 CLI 的 JSONL；外部会话行同样只读。
6. **Hooks 不阻塞 TUI**：有超时；失败/超时/未授权只降级侧栏状态。
7. **有界缓冲与背压**：RingBuffer、输出帧、输入队列都有上限；慢客户端丢分块、靠 Replay 恢复。
8. **终端兼容性**：`TERM=xterm-256color`；CJK/emoji、Nerd Font、鼠标、bracketed paste、alternate screen、scrollback、focus events 都要对。
9. **安全**：token、Origin/Host 校验、hook 仅 loopback 且每会话 token（0600）、路径白名单、参数正确引用、日志脱敏、CSP。
10. **测试边界**：自动化测试不启动真实 CLI；用 fake PTY/tmux 与录制 fixture（E2E 例外）。
11. **平台**：tmux 可用的 Linux / WSL；Windows 原生不支持；macOS 可用。
12. **TUI 是唯一的 Session 形态**：没有 Session kind、SDK 会话、Engine、composer、handoff。
13. **一个 CLI 一种适配器**：UI 和管理层不按 CLI 名字分叉，一律走 `CliAdapter` + 能力表。

对应决策记录在 `docs/adr/`（尤其 0001–0016）。
