# ADR-0041：工作台只把 Session 放进主区域，pane 固定，工具页整页显示

- 状态：accepted（2026-12-29）
- 关联：取代 [ADR-0015](0015-whole-machine-filesystem-trust.md) 中 Filesystem/HOME Terminal 作为主区 standalone 标签及 pane 参与 split 的部分；修订 [ADR-0036](0036-database-discovery-and-data-endpoints.md) 的 Databases 页面承载方式；Transcript 模式沿用 [ADR-0033](0033-tui-and-transcript-modes.md)；[CONTEXT.md](../../CONTEXT.md)
- 修订：[ADR-0042](0042-unified-tool-view.md) 把三个独立 Tool view 页面合并为统一的 `/tools` 页面（Filesystem 主区域 + HOME Terminal 底部 dock + Databases 右侧面板）与单一 **Tools** 入口；下文第 4 条关于独立路由、页面头部与“不做三工具切换器”的表述，以及第 7 条的入口部分，以 ADR-0042 为准；Side / Hub 与左侧栏 Databases 入口保持不变。第 3 条（Side panel Pane 列表改为 Files / Git / Work、Bottom panel 加入 Project Databases）、第 6 条（Pane sheet 含 Project Databases）与第 7 条（左侧栏 Databases 按钮改为工作台 Project Databases）由 [ADR-0043](0043-merge-side-panes-and-project-databases.md) 进一步修订；第 5 条中 Session 文件编辑留在 Files tab 的承载方式由 [ADR-0044](0044-files-tab-list-file-dialog.md) 修订（Files tab 只列文件，点击在 File dialog 渲染编辑）

## 背景

当前顶部 tab 条同时放着 Session tab、New session tab、主区域 Pane tab、文件/Artifact 的 Item tab（`file:` / `artifact:`），以及 Filesystem、HOME Terminal、Databases 的独立页面标签。侧栏、底栏和主区域之间可以拖拽搬动 pane，Session 可以嵌进 dock（Docked session），side panel 可以左右翻转，tab 又叠了项目分组 chip、折叠、compact、pin 和自动排序。

这些可定制能力看着灵活，实际使用中基本用不到，却把 UI 层级、状态和测试复杂度推得很高。用户希望 main area 只显示 Session 本身，不被其他视图污染；能力不能删，只能简化它们的承载位置。

## 决定

1. **顶部 tab 条只放 Session tab（加 New session tab）。** Session tab 平铺：删除项目 / worktree 分组、group chip、折叠、compact、pin、组移动和按组批量关闭；保留手动拖拽排序，新 tab 追加到末尾。文件、Artifact、Pane、Filesystem、HOME Terminal、Databases 都不再出现在顶部 tab 条。每个 Session tab 仍显示项目色 / 图标（跨 Side 项目保留 Side 徽标），tooltip 保留 project / worktree / cwd / Side。
2. **Main area 只渲染 Session。** Session 的 TUI mode / Transcript mode 原样保留（`终端 | Transcript` 仍是唯一模式入口）。Split view 只允许两个 Session 左右或上下分屏；pane 不再参与分屏，相关菜单项删除。
3. **Pane 固定在 Side panel 或 Bottom panel。** Side panel 固定右侧、默认收起，放 Changes、Files、Git graph、Spec、Tickets、Artifacts 和 addon pane；Bottom panel 固定底部、默认收起，放 Shell Terminal。保留两块面板的显示 / 隐藏开关，并记住每个浏览器的选择。删除 Kind home、pane 在 side / bottom / main 之间的拖拽与换位、side 左右翻转、Reset layout、Docked session（Session 不再嵌进 dock）。Addon pane 的 `ui.pane` 能力保留，固定出现在 side panel 的 pane 标签行（不装 addon 就不出现，多了走溢出菜单）。
4. **Filesystem、HOME Terminal、Databases 改为整页 Tool view。** 每个工具一个独立路由（`/tools/filesystem`、`/tools/home-terminal`、`/tools/databases`），从现有标题栏图标和 sidebar 入口打开；打开时整个工作台卸载（会话继续在 tmux / Daemon 里运行），返回时恢复并回放当前 Session 的快照（与 Transcript 模式切换同一机制）。一个 Tool view 同一时刻只显示一个 Side，用页面内的 Side 选择器切换；各 Side 的 HOME Terminal shell 与编辑器标签照旧保留。工具页头部只放 Back / 标题 / Side 选择器，不做三工具切换器；默认不新开浏览器窗口或标签页（需要桌面并排时可后续加可选的“在新窗口打开”入口）。
5. **移除 Item 标签。** 不再有 main area 的 `file:<session>:<path>`、`artifact:<session>:<part>` 与 `file:@<side>:<path>` 独立标签，也没有 “Open in tab”。Session 文件编辑、预览、草稿与撤销历史留在固定 Files tab；Artifact 预览留在 Artifacts pane 的模态对话框；机器文件与 `agent-deck open <file>` 收进 Filesystem Tool view 内部的编辑器标签。文件编辑、预览、草稿能力一项不删，只换承载面。
6. **窄屏用 Pane sheet。** `lg` 以下隐藏 side / bottom panel，由会话头部的 Panes 按钮打开整屏 Pane sheet：顶部是 pane 标签行（含 Shell Terminal 和 addon pane），关闭 / Back 回到会话；main area 在任何宽度都只渲染 Session。
7. **左侧 sidebar 不变。** 会话列表、项目 / worktree 分组、搜索、设置入口和 Databases 入口保持现状。

## 被拒绝的方案

- **保留多类型顶部 tab + 分组 / dock 定制**：这正是 UI 混乱和复杂度的来源，而定制功能基本不被使用。
- **把 Tool view 默认开成新的浏览器窗口 / 标签页**：原工作台标签页仍挂载所有已访问 Session 的 xterm 和 WebSocket，新页面再启动一套 App + WebSocket，总渲染和内存开销反而更高；PWA / 手机上 `window.open` 可能跳出 standalone 进入外部浏览器；只有桌面并排一个真实优势，留作可选入口即可。
- **把 Tool view 做成模态或覆盖层**：模态会遮挡并禁用下层；覆盖层仍叠在 main area 上并引入焦点 / 层级问题；整页路由隔离更彻底，URL 刷新和浏览器 Back 天然可用。
- **保留 main area 的 file / artifact 标签**：与“main area 只放 Session”冲突；Files tab 编辑与 Artifacts pane 模态预览已有等价能力。
- **保留 Docked session / Kind home / side flip / Reset layout**：用户明确认为这些可定制功能鸡肋，且它们占用大量布局状态与测试。

## 后果

- `CONTEXT.md` 更新界面术语：新增 Session tab、New session tab、Bottom panel、Pane sheet、Tool view、HOME Terminal；改写 Main area、Current session、Side panel、Pane、Pane identity、Workspace layout、Split view、Files tab、Changes tab；删除 Standalone pane、Kind home、Item、Docked session。
- 后续实现移除 `agent-deck.layout` 的 Kind home / pane 搬动、`agent-deck.dockedSessions`、tab 分组 / compact / pin 的存储与交互；旧 localStorage 中残留的 pane / item / standalone tab 需要迁移或忽略。
- ADR-0015 第 12、14、15 条等关于 standalone tab 与 pane split 的表述由本 ADR 取代；ADR-0036 的 Databases 页面承载方式改为 Tool view；ADR-0033 的 Transcript 模式不变。
- 测试需覆盖：顶部 tab 条只含 Session / New session 与拖拽排序；固定 pane 归属与默认收起；Tool view 路由、工作台卸载与返回恢复；Pane sheet；Files / Artifact 入口；移除 Docked session、pane 搬动、分组与 pin 的回归。
