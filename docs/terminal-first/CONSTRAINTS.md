# 约束（CONSTRAINTS）

> 状态：draft · 2026-12-16 · 2026-12-18 修订（多 CLI TUI Session 见 ADR-0012）· 变更需 ADR（SDK 会话删除见 ADR-0011）

约束是**不可变量**：任何里程碑、任何实现都必须成立。违反约束视为 bug，不是“以后优化”。
需求（R/Q）可以分期、可以协商；约束不可以。

每条约束必须写明：约束本身、为什么、怎么验证、例外流程。

---

## C1 会话区必须是真实 TUI 终端

- **约束**：TUI Session 的会话区只渲染 PTY 字节流；不得用时间线、composer 或聊天卡片作为主视图。SDK 会话与 OpenCode Engine 已删除（ADR-0011），不得重新引入。
- **为什么**：`/ship`、`/steward`、`/shi` 补全、权限弹窗、交互确认只存在于 TUI；SDK 会话看不到它们。
- **验证**：M0 手工验收（输入 `/shi` 出现补全）；代码评审禁止 TUI 会话挂聊天时间线；E2E 断言会话区是终端。
- **例外**：无。变更需新 ADR。

## C2 禁止抓屏生成语义

- **约束**：消息、工具调用、权限卡、Activity 只能来自 Transcript 与 Hooks。不得解析终端屏幕、ANSI 文本、光标位置或 TUI 布局来生成语义。
- **为什么**：TUI 是增量重绘，同一位置会反复擦除/重画；抓屏与版本、主题、尺寸、i18n 强耦合，是长期维护负担，且无法保证正确。
- **验证**：代码搜索（屏幕解析/ANSI 正则）；评审检查每个语义字段的数据源；测试只 mock Transcript/Hooks，不 mock 屏幕。
- **例外**：无。

## C3 PTY + tmux 是唯一输入与持久化路径

- **约束**：一个 TUI Session 拥有一个 Attach PTY；键盘输入只经该 PTY 写入；tmux 是 Session 的宿主，服务重启后通过 tmux 重新 Attach。
- **为什么**：TUI 状态在进程内；tmux 提供跨浏览器/跨服务重启的保活；单一输入源避免多客户端竞态。
- tmux server 生命周期：socket 固定为 `<stateDir>/tmux.sock`（多 daemon 实例隔离）；惰性启动；daemon 退出不杀 tmux；对账只认注册表内的会话名。
- **验证**：断线、刷新、服务重启验收；代码评审确认没有第二条输入路径；输入串行化测试。
- **例外**：Windows 原生（无 tmux）不在 MVP；如支持需 ADR。

## C4 Terminal Size 只有一个来源

- **约束**：只有 Attach PTY 的尺寸生效；多客户端时以最新一次 Resize 为准；不得直接 `resize-window` 或让 tmux 跟随多个客户端。
- **为什么**：多个 size 来源会让 TUI 反复重排、错位，甚至丢内容。
- **验证**：多 tab、手机/桌面切换测试；Resize 风暴测试；代码评审只允许一条 Resize 路径。
- **例外**：无。

## C5 Transcript 只读

- **约束**：不得改写、删除、迁移或重新生成任何 CLI 的 JSONL Transcript（Claude Code / Codex rollout / Pi session）；只读取。外部终端对话行也不得 rename/delete；TUI 删除只杀 tmux、清记录，不动 transcript。Codex 发现只读锁文件（`thread-writer-locks`）与 rollout，不创建、不删除、不改写 transcript、锁文件或 rollout。`$CODEX_HOME` 下获准的写入只有两类：(1) ADR-0012 §8 兜底方案的 `hooks.json` 合并（环境变量守卫、可卸载，见 DESIGN §10.2b）；(2) 用户在配置对话框主动切换 Codex MCP server / plugin 的启用状态时，改写 `$CODEX_HOME/config.toml` 中对应 `[mcp_servers.<name>]` / `[plugins."<id>"]` 表的 `enabled`（已安装但缺表时可插入该表），必须保留注释与其它表/格式（ADR-0012 修订）。两类写入都不得改变普通终端 `codex` 的行为，也不得预置或绕过 hook trust。Pi 的获准写入只有用户在配置对话框主动新增/移除 MCP server 或 Pi package（以及启停 MCP server 的 `enabled`）时改写其 `mcp.json` / `settings.json`（保留无关内容与结构，ADR-0014）；Pi session JSONL、`auth.json`、`models.json`、`trust.json`、`mcp-auth.json`、`mcp.log` 与 cache 严格只读（OAuth 凭据只由 Pi 自己写 `mcp-auth.json`；daemon 自有的 `<configDir>/pi-context.json` sidecar 不属于 Pi 状态）。
- **为什么**：Transcript 是 CLI 的持久历史与 resume 依据；写入会破坏 resume、审计和 CLI 兼容。配置文件写入只来自用户主动的配置对话框动作，范围限于 `enabled` 开关，才能在不碰 Transcript/锁文件的前提下完成 MCP/插件管理。
- **验证**：代码路径只读；文件权限/mtime 检查；测试使用只读 fixture；删除后 transcript 文件仍在；`hooks.json` 仅新增/移除本适配器的环境变量守卫条目；`config.toml` 测试覆盖注释/其它表保留、只改目标表且拒绝未安装插件；transcript/rollout 下载/读取路径无写入。
- **例外**：ADR-0012 §8 的 `hooks.json` 环境变量守卫合并、ADR-0012 修订记录的用户主动配置对话框 `config.toml` `enabled` 写入（MCP/插件开关），以及 ADR-0014 记录的用户主动配置对话框对 Pi `mcp.json` / `settings.json` 的编辑；其余无。

## C6 Hooks 不得阻塞 TUI

- **约束**：Hook 回调必须有超时；失败、超时、未授权只降级侧栏状态，不得阻塞输入/输出或让 TUI 卡住。hooks 安装失败、用户尚未信任 Codex hooks 或注入不可用时，会话仍须创建并运行（降级状态），不得因 hooks 阻塞创建。
- **为什么**：Web 侧故障不能影响真实 TUI 的交互。
- **验证**：故障注入（超时、500、拒绝连接）；TUI 仍可输入；超时测试。
- **例外**：无。

## C7 有界缓冲与背压

- **约束**：RingBuffer、输出帧、输入队列都有上限；慢客户端丢弃分块并靠 Replay 恢复；不得无限增长或阻塞会话。
- **为什么**：TUI 输出可能突发；无界队列会吃内存并拖垮所有客户端。
- **验证**：慢客户端压测；内存上限测试；RingBuffer 边界裁剪测试（不截断转义序列/代理对）。
- **例外**：无。

## C8 终端兼容性

- **约束**：`TERM=xterm-256color`；Unicode/CJK、Nerd Font、鼠标、bracketed paste、alternate screen、scrollback、focus events 必须正确。
- **为什么**：TUI 保真是本 fork 的核心价值；缺一项都会让 `/ship` 等交互不可用。
- **验证**：手工清单 + 截图/录屏；`/shi` 补全；CJK/emoji/宽字符；鼠标 TUI（如 vim/tmux）；手机按键栏。
- **例外**：无。

## C9 安全

- **约束**：token/cookie/Origin 校验；hook 端点仅 loopback；per-session token 权限 0600；路径 allowlist；shell 参数正确引用；日志脱敏；CSP。
- **为什么**：本地服务仍可能被同网段或恶意浏览器页面攻击；hook 是新的写入口。
- **验证**：安全测试（伪造 Origin、跨站 WS、路径穿越、命令注入、日志扫描）；评审 checklist。
- **例外**：无。

## C10 硬分叉与上游参考

- **约束**：本 fork 已放弃 upstream，移除 `upstream` remote，以 `main` 为唯一基准独立演进，不再同步、rebase 或 cherry-pick 上游改动。本目录文档与根 `CONTEXT.md` 是权威描述；上游 `docs/spec.md`、`docs/site/`、`docs/adr/` 仅作历史参考。
- **为什么**：SDK 会话删除直接改掉上游核心行为，继续宣称改动隔离/每月 rebase 会让冲突集长期膨胀，也不诚实（ADR-0011）。
- **验证**：ADR-0011 记录分叉与取代关系；与上游不一致处以本目录为准；不再以 rebase 演练作为合并门槛。
- **例外**：无（要恢复上游跟踪需新 ADR）。

## C11 测试边界

- **约束**：自动化测试不启动真实 CLI（`claude` / `codex` / `pi`）；用 fake PTY/tmux 与 fixture JSONL/rollout；真实 TUI 的 `/shi`、`/ship` 只做手工验收。
- **为什么**：真实 CLI 启动慢、有副作用、依赖登录；CI 不可重复。
- **验证**：CI 不调用真实 `claude` / `codex` / `pi`；手工验收清单；测试标记符合上游 `docs/testing.md`。
- **例外**：无。

## C12 平台范围

- **约束**：MVP 只支持 WSL/Linux（tmux 可用）；Windows 原生不在 MVP；macOS 作为可选后续。
- **为什么**：tmux 是持久化与单一输入路径的基础；Windows 原生没有 tmux。
- **验证**：平台矩阵；WSL/Linux 验收；启动时检测 tmux 并给出明确错误。
- **例外**：支持 Windows 需 ADR（可能走 WSL Side 或 detached supervisor）。

## C13 TUI 是唯一的 Session 形态

- **约束**：只有 TUI Session 与只读外部终端对话；不存在 Session kind、SDK 会话、OpenCode Engine、composer/聊天时间线、handoff。TUI Session 可跑在多个 TUI CLI 上（Claude Code / Codex，ADR-0012），经 `CliAdapter` 适配；CLI 不是 Engine。共享功能也不得退回非 TUI 驱动（SDK、`codex exec --json`、app-server 等）。
- **为什么**：SDK 会话看不到 TUI 内置命令；维护两条会话路径成本高且违背本 fork 目标（ADR-0011）。
- **验证**：依赖与协议检查（无 `@anthropic-ai/claude-agent-sdk`、无 `session.prompt`/`/opencode.*`、无非 TUI 的 Codex 驱动）；验收只走 TUI；代码评审禁止 SDK 引擎/composer 与双列表，UI/manager 不得按 CLI 名分支（只读能力表）。
- **例外**：无。