# 会话 Kind 与交接（Session kinds and handoff）

> 状态：draft · 2026-12-14
> 决策记录：`docs/adr/0018-one-owning-driver.md`
> 通用术语：`CONTEXT.md` 的 Driver / Session kind / Handoff / Composer

本文是分阶段实现计划：一个 Session 只属于一个驱动方，TUI 与 SDK 列表互不重叠，两个方向都通过显式交接移动所有权。

## 1. 目标与非目标

目标：

- 一条 Engine 历史任一时刻只有一个 owner（`kind: tui | sdk`）和至多一个驱动进程。
- 侧栏按 kind 分成两个列表；同一条 Session 只出现在一个列表里。
- 所有权只能通过 handoff 改变，两个方向共用同一套语义。
- SDK 路径不能绕过 UI 直接驱动终端持有的历史。

非目标：

- 不做混合列表或“第三种统一视图”。
- 不删除、不改写 transcript。
- 不改终端渲染、Attach PTY、RingBuffer。
- 不做跨驱动方的设置迁移（model / permission mode / effort 属于驱动方）。

## 2. 不变量

| 编号 | 不变量 |
|---|---|
| I1 | 一条 Claude Session ID 只有一个 kind，且被持久记住。 |
| I2 | 同一时刻至多一个驱动进程；SDK 路径对 `kind=tui` 一律拒绝。 |
| I3 | 改变 kind 只有 handoff 一个动作，且必须先翻转 kind，再移动或删除行。 |
| I4 | 每个列表只显示自己的 kind；不存在同一 Session 的两行。 |
| I5 | 退出且没有任何 transcript 的 TUI 记录不是 Session，直接清理。 |
| I6 | 命令面板、搜索、通知保持全局，并标明 kind；列表切换不改变标签页。 |

## 3. 数据模型

- **kind**：`~/.config/claude-ui/transcript-kinds.json`，键为 Claude Session ID。自动分类仍遵循“tui 永远赢”；handoff 增加一次显式翻转（`sdk` 可以覆盖 `tui`）。
- **TUI 记录**：`tui-sessions.json`，只在 `kind=tui` 时存在。带 Session ID、Claude Session ID、cwd、state、`userTitle`。
- **SDK 会话**：不额外持久化行；由 Claude catalogue 从 transcript 惰性 restore，`kind=sdk` 时出现在 SDK 列表。
- **外部终端对话**：`kind=tui` 且没有 TUI 记录；只读行，可交接。
- **空会话**：exited 且探测不到 transcript（cwd 内 `createdAt − 60s` 之后的最新文件，或存量 ID 的文件存在），删除记录。

归类判定沿用 `transcript-probe.ts` 的 `resumeTarget` 语义，避免把 `/clear` 之后仍可恢复的旧对话误判为空。

## 4. 状态机

| kind | 进程 / 记录 | 出现在 | handoff | SDK 访问 |
|---|---|---|---|---|
| tui | running 记录 | TUI 列表 | 禁用（先 Close session） | 拒绝 |
| tui | exited 记录 + transcript | TUI 列表 | 允许 | 拒绝 |
| tui | 无记录 + transcript（外部） | TUI 列表（只读） | 终端退出后允许 | 拒绝 |
| tui | 旧 `/clear` 对话 | TUI 列表 | 允许 | 拒绝 |
| tui | exited 记录 + 无 transcript | 不出现（清理） | — | — |
| sdk | 普通 SDK 行 | SDK 列表 | 允许（Continue in TUI），被 live CLI 持有时拒绝 | 允许 |
| sdk | 无 transcript 的 New session | SDK 列表 | 不提供 | — |

## 5. Handoff

### 5.1 TUI → SDK（Continue in SDK）

入口：claude-ui TUI 行的面板头部 `⋯` 菜单（生命周期与交接）；侧栏会话菜单不提供 Continue in TUI / Continue in SDK。外部行没有头部菜单，也没有交接动作（ADR 0017）。

前置条件：终端记录 exited 且存在可恢复 transcript；该行没有正在进行中的生命周期操作。

顺序（每一阶段可重试）：

1. 解析目标 Claude Session ID（存量 ID 的文件存在，否则按 `resumeTarget` 的 newest 规则），复查 holder；否则 `no_transcript` / `terminal_running`。
2. 标记该行 in-flight，拒绝并发的 restart/close/delete/handoff（`busy`）。
3. 持久翻转 kind 为 `sdk`（`transcript-kinds.json` 先落盘）。
4. 删除 TUI 记录与它的 hook settings。
5. 若 `userTitle` 为真，用 `session.rename` 把标题写到 SDK 会话。
6. 广播 `sessions.changed` + `handoff: { from: <TUI Session ID>, to: <Claude Session ID> }`。
7. 返回新的 Session ID；失败时清掉 in-flight，不改变任何状态。

崩溃语义：第 3 步之后崩溃会短暂出现两条行（都可见），启动 reconcile 删除“kind 已不是 tui”的孤儿记录；绝不能出现“一行都没有”。

### 5.2 SDK → TUI（Continue in TUI）

入口：SDK 会话面板头部 `⋯` 菜单（仅对可恢复的 Claude SDK 会话显示，仅含 Continue in TUI；运行或等待输入时禁用并显示原因）；已退出的外部 TUI 行点击行直接以同一语义接管。

沿用现有 `tui.create` + `resumeSessionId`，增加：

- 成功后把 kind 从 `sdk` 翻成 `tui`。
- 若 SDK 侧的标题是用户设置，创建记录时写入 `userTitle: true`（客户端显式传 `userTitle` 标志）。
- 广播 `handoff: { from: <Claude Session ID>, to: <新 TUI Session ID> }`；客户端 tab/hash 原地迁移。
- 被 live CLI 持有或另一 TUI 记录认领时照旧拒绝（`session_running` / `session_owned`）。

### 5.3 携带与不携带

- 携带：transcript、用户设过的标题。
- 不携带：model、permission mode、effort、hooks/token；它们属于驱动方，交接后重置为该驱动的默认值。
- 未读 / follow 状态重置；侧栏保持用户当前所在的列表。

## 6. 服务端独占

- `findSession` / catalogue restore / prompt 的入口检查：`kind(id) === "tui"` → `terminal_owned`；任何 live holder → 同样拒绝。错误文案指向两条出路：去终端继续，或先切到 SDK。
- 客户端把 `terminal_owned` 映射为可读提示；指向该对话的旧 SDK tab 重定向到对应终端行（有记录→TUI 行；无记录→只读外部行），而不是停在不能输入的 composer。
- 每个 TUI 记录一个 in-flight 标记，`tui.restart` / `tui.closeSession` / `tui.delete` / `tui.handoff` 串行。

## 7. 协议变更（提案）

| 项 | 内容 |
|---|---|
| `tui.handoff` | `{ sessionId }` → `{ sessionId: claudeSessionId }`。`sessionId` 可以是 TUI Session ID，或外部对话的 Claude Session ID（先查 TUI 注册表，再查 kind）。 |
| 错误 | `busy`、`not_exited`（running）、`no_transcript`、`terminal_running`、`session_not_found`、`terminal_owned`（SDK 路径）。 |
| `tui.create` | 增加可选 `userTitle?: true`，用于反向交接时标记标题来源。 |
| `sessions.changed` | 增加可选 `handoff?: { from: string; to: string }`；`deleted` 语义不变。 |
| SDK 访问 | `session.subscribe` / prompt 在 restore 前检查 kind 与 holder，返回 `terminal_owned`。 |

## 8. 列表规则

- 侧栏工具行的 `TUI | SDK` 分段控件；默认 SDK；按浏览器记住；命令面板提供切换命令。
- 客户端按 kind 过滤同一份 `session.list`（不在 daemon 侧过滤），保证深链接、tab 与命令面板仍能解析任意会话。
- 项目分组与排序不变；当前列表里没有行的项目组隐藏；空列表显示对应的 New 入口。
- TUI 列表：隐藏归档视图与归档入口；不渲染 “TUI” 徽标（列表已说明）。
- SDK 列表：保留 EngineTag；归档照旧。
- `@mode` 从搜索建议移除，解析保留；`attentionOnly` 在两个列表内各自生效。
- 新建会话面板与侧栏列表是同一个 kind 状态：唯一的 `TUI | SDK` 开关在侧栏列表上方，面板内不再有开关；面板按它换形态——`sdk` 是 composer，`tui` 是启动块（一个按钮，不发首条 prompt）。切换列表会改写已打开的面板。

## 9. 分阶段实施

### Phase 1 — 所有权核心（daemon + 最小 UI）

- kind 显式翻转；SDK 独占检查；`tui.handoff`；in-flight 串行；标题迁移；`handoff` 广播；反向 kind 翻转。
- 隐藏 exited TUI 对话的 SDK 副本（按 kind + holder 重新校验，替代只处理 live 行的 `linkTuiTranscripts`）。
- 空行清理：退出时 + 启动 reconcile。
- TUI 头部菜单的 “Continue in SDK”（运行中禁用与原因）；SDK 头部菜单的 “Continue in TUI”（运行或等待输入时禁用与原因）。
- tab/hash 原地迁移；旧 SDK tab 重定向。
- 验收：同一对话全流程只出现一行；交接后另一列表出现且可输入；SDK 直接访问被拒。

### Phase 2 — 列表拆分

- 分段控件、成员过滤、空组/空态、归档隐藏、徽标、新建默认、`@mode` 建议移除。
- 验收：两个列表无交集；切换不改 tab；面板/快捷键全局。

### Phase 3 — 加固与文档

- 外部行交接、`/clear` 旧对话、交接中删 transcript、busy/拒绝文案（en/vi）。
- 迁移：既有重复行、旧 SDK tab、启动 reconcile。
- 文档：ADR 落地说明、`docs/site` 功能页、验收清单。
- 验收：升级后旧数据无需手工处理；重复行消失；无不可达对话。

## 10. 测试

| 层 | 覆盖 | 标签 |
|---|---|---|
| daemon | kind 翻转、guard、handoff 成败/busy、空行清理、reconcile、反向交接 | `contract` / `regression` |
| web | 列表成员、菜单可见/禁用、tab/hash 迁移、徽标、归档、新建默认 | `user-visible` |
| 集成 | 一条对话 TUI→SDK→TUI 往返，始终一行、始终单进程 | `contract` |

风险点：SDK guard 的插入位置（restore、subscribe、prompt）要一次测全；既有 SDK 会话不能被误伤。

## 11. 待实现时确认的事实

- `findSession` 的调用链里 guard 的最佳插入点，以及它是否影响列表路径。
- SDK 用户标题的来源（rename 存储位置），以决定反向交接的 `userTitle` 标志。
- 外部对话交接是否需要独立的请求名，或共用 `tui.handoff`。
- Delete 对话框标题改为 “Remove terminal session?” 后的中英文案。