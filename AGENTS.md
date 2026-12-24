# AGENTS.md

本仓库的 coding agent 一进门先读这份。文档用中文写；代码、标识符和术语保留英文。

## 这个项目是什么

**agent-deck** 是一个在你自己机器（们）上运行**终端 coding agent 会话**的浏览器工作台。

- 唯一的会话形态是 **TUI Session**：真实的 `claude`（Claude Code CLI）、`codex`（Codex CLI）或 `pi`（Pi CLI）跑在 tmux + PTY 里，浏览器用 xterm.js 渲染真实终端；Transcript（CLI 的 JSONL）和 hooks 只是只读的语义旁路，**不抓屏、不把 TUI 解析成聊天**。
- 一个 **Daemon**（本地进程）拥有全部会话、项目、git 和文件状态；浏览器通过 WebSocket 连它。浏览器连的那个 Daemon 叫 **Hub**；Hub 可以把别的机器上的同款 Daemon（WSL / Docker / SSH，叫 **Side**）挂在自己下面，把请求路由过去。
- 会话之外还有 Files / Filesystem / HOME Terminal / Git graph / Changes / Editor / Terminal / Spec / Tickets / Artifacts、Addons（浏览器插件）、PWA 与通知、Tailscale / LAN 访问。

更准确的词义看 `CONTEXT.md`，别自造同义词。

## 先读什么

| 文档 | 回答 |
|---|---|
| `CONTEXT.md` | 术语表（唯一一份；写代码、issue、PR、文档都用这里的词） |
| `docs/adr/` | 关键决策与取舍（为什么是这样） |
| `docs/architecture/` | 系统怎么工作（overview / sessions / sides / protocol / addons） |
| `docs/reference/` | 用户与运维参考（cli / settings / shortcuts / ops） |
| `docs/testing.md` | 测试策略、tag 规则、关键用户旅程 |
| `docs/agents/` | 给 skill 机器读的约定：issue tracker、triage 标签、domain docs 指针 |

## 仓库地图

| 路径 | 是什么 |
|---|---|
| `packages/daemon/` | Daemon：HTTP/WS 服务、路由、settings、会话管理（tmux/PTY/transcript/hooks）、CLI 适配器、Side 附着、git/文件/终端、更新与推送 |
| `packages/protocol/` | 线上类型（`ClientMessage`/`ServerMessage`）、Parts、CLI 能力表、addon 类型、git/文件辅助 |
| `packages/web-svelte/` | 唯一 Web 应用（Svelte 5 + Vite + Tailwind） |
| `packages/web/` | 纯 TS 逻辑包（i18n、tabs/layout、theme、shortcuts、public 资产、Vite 插件）；**不是应用** |
| `packages/addon-sdk/` | addon 侧桥（`agent-deck-addon.js` / `.d.ts`，无构建） |
| `packages/e2e/` | Playwright + playwright-bdd 端到端测试（真 daemon + 真 Claude CLI，不进 CI） |
| `packages/agent-deck/` | 可安装的 CLI 包：`bin/agent-deck`，打包 daemon + web + side bundle |
| `scripts/` | 本地发布（`release-local.mjs`）等 |
| `plugins/` | 本仓库的 Claude Code 插件（orchestration / addons / visualize / markdown-style） |
| `examples/addons/` | addon 示例 |
| `docs/` | 架构、参考、ADR、agent 约定、测试策略 |
| `CONTEXT.md` | 术语表 |

## 常用命令

| 命令 | 做什么 |
|---|---|
| `npm install` | 装依赖（workspaces） |
| `npm run build` | 构建 web 应用（`@agent-deck/web-svelte`） |
| `npm run dev` | 同时跑 daemon（tsx watch）和 web（vite） |
| `npm start` | 从源码跑 daemon（先 build） |
| `npm run typecheck` | 全部 workspace 的类型检查（含 svelte-check） |
| `npm run test:changed` | 只跑受未提交改动影响的测试（平时开发） |
| `npm run test:branch` | 跑 `origin/main` 以来改动影响到的测试（提交/推送前） |
| `npm run test:related -- <file>` | 跑 import 了指定源文件的测试 |
| `npm test` | 全量测试（发布前；CI 在 release 分支/标签上跑） |
| `npm run e2e` | 端到端（需真实 Claude CLI；不进 CI） |
| `node scripts/release-local.mjs --no-bump` | 本机构建、打包并全局安装 `agent-deck` |

## 约定

- **测试**：按风险写测试，规则在 `docs/testing.md`。每个测试文件必须带 keep-group tag（`// @module-tag user-visible|regression|contract`）；未打 tag 或未知 tag 会让整次测试失败。先找已有测试并扩展；PR 里写清每个新测试覆盖的风险；E2E 只覆盖 `docs/testing.md` 列的关键旅程。
- **文档与代码一致**：改行为就更新对应文档；术语用 `CONTEXT.md` 的词；新决策按 `docs/adr/` 的格式（短 ADR，编号递增）记录，只记难以回退、有真实取舍的决策。
- **语言**：仓库文档中文；标识符、协议字段、术语保留英文。
- **不引用票据/PR 编号**：对用户说话时用标题或简短描述（`Inline session`、`Graph tags + signing`），不要用 `#455`、`PR #751` 这样的编号——除非是用户要跑的命令或链接。
- **issue tracker**：GitHub Issues，仓库 `dxinli/agent-deck`，用 `gh` CLI；细节在 `docs/agents/issue-tracker.md`。triage 标签见 `docs/agents/triage-labels.md`。
- **push 前扫描内部/个人数据**：本仓库公开。推送前扫新增行（`git diff origin/<base>...HEAD | grep '^+'`）：去掉内部主机名/URL、密钥、真实人名/邮箱/用户名、家目录路径、IP、token。中性值用 `example.com`、`acme.atlassian.net`、`proj/repo`、`alice@example.com`。
- **一次性迁移脚本**：`scripts/migrate-from-claude-ui.mjs` 只用于 6.x → 7.0 的改名迁移（`--dry-run` 预览），跑完即可删。

## 重要不变量（违反了就是 bug）

- 会话区是真实 TUI 终端；**禁止抓屏生成语义**。
- PTY + tmux 是唯一的输入与持久化路径；停 daemon 不杀 tmux 会话。
- Terminal size 只有一个来源（ATTACH PTY 的最新尺寸胜出）。
- Transcript 只读：不改写、不删除、不重命名 CLI 的 JSONL。
- Hooks 永不阻塞 TUI；hook 失败时降级，不报错给用户。
- 缓冲有界：不无界缓存终端输出。
- 会话只有 TUI Session 一种形态（没有 SDK 会话、没有 `kind` 字段、没有 handoff）。
- 新增一种 CLI 走 `CliAdapter` + 能力表，不在 UI 或管理层按 CLI 名字分叉。
