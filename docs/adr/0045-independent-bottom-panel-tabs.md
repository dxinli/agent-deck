# ADR-0045：Bottom panel 的 Shell Terminal 与 Project Databases 独立开关

- 状态：accepted（2026-12-31）；已实现
- 关联：修订 [ADR-0043](0043-merge-side-panes-and-project-databases.md) 第 5 条中 Bottom panel 固定两个 Pane、一次显示一个、图标收起整个 dock 的表述；涉及 [CONTEXT.md](../../CONTEXT.md)、[docs/architecture/overview.md](../architecture/overview.md)、[docs/reference/settings.md](../reference/settings.md)

## 背景

ADR-0043 把 Bottom panel 做成固定容纳 Shell Terminal 与 Project Databases 两个 Pane 的 dock，由 Side panel 的 `Terminal` / `Database` 图标打开、切换与收起。实际使用时，关闭 Terminal（包括关闭最后一个 shell）或再次点击当前显示的 Database 图标会把整个 Bottom panel 收起，连带另一个 Pane 消失；两个 Pane 需要像独立 tab 一样互不影响。

## 决定

1. **Bottom panel 维护打开的 tab 集合**（`terminal` / `databases` 的子集，按固定顺序）。只有打开的 tab 出现在 Bottom panel 头部；tab 集合与开合按浏览器记住（`agent-deck.bottomTabs` / `agent-deck.terminalOpen`）。旧版没有 `bottomTabs` 且开合键为打开时，按 legacy 默认挂上两个 tab。
2. **Side panel 图标负责挂上 / 切换 / 关闭 tab。** 点击 `Terminal` / `Database` 图标：对应 tab 未打开或当前不显示时，把它挂到 dock（dock 已存在则追加，不存在则打开）并切换到它；当前正显示该 tab 时再点一次只关闭该 tab，若还有其它 tab 则保持 dock 打开并切到剩余 tab；关闭最后一个 tab 时收起整个 dock。按下态仍表示当前显示的 Pane。
3. **关闭最后一个 shell 只关闭 Terminal tab。** `onEmpty` 不再直接收起 dock，而是关闭 `terminal` tab；dock 里还有 `databases` 等其他 tab 时保持打开并切到它。
4. **窄屏 Pane sheet 不变。** 仍列出全部固定 Pane；宽屏 Bottom panel 的 tab 集合不影响窄屏 sheet 的列表与选择。

## 被拒绝的方案

- **继续用单一 `bottomOpen` 开关控制整个 dock**：关闭任一 Pane 或最后 shell 会连带关闭另一个 Pane。
- **为两个 Pane 各自维护独立 dock**：同一底部区域无法同时显示两个 Pane，且与现有 Bottom panel 的尺寸拖拽、最大化、记忆机制割裂。
- **关闭最后 shell 时保留空 Terminal tab**：留下无法操作的终端 tab；关闭该 tab、仅在有其他 tab 时保持 dock 打开更符合关闭语义。

## 后果

- 文档：更新 `CONTEXT.md`、`docs/architecture/overview.md`、`docs/reference/settings.md`，新增本 ADR。
- 代码：`packages/web/src/layout.ts` 增加 `agent-deck.bottomTabs` 存储与解析；`packages/web-svelte/src/shell/app-panels.svelte.ts` 维护打开的 tab 集合与 `closeBottomPane`，`toggleDatabases` / `reveal` 改为挂 tab；`app-terminal.svelte.ts` 的 `toggleTerminal` 与 `shell-terminals.svelte` 的 `onEmpty` 改用关闭单个 tab。
- 测试覆盖：图标挂上 / 切换 / 关闭单个 tab、关闭最后 shell 保留 Databases tab、关闭最后一个 tab 收起 dock、tab 集合持久化与 legacy 迁移。
