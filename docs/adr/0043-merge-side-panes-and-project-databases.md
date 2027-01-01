# ADR-0043：侧栏合并为 Git / Work Pane，刷新下放各 Pane，项目 Databases 进底部 dock

- 状态：accepted（2026-12-30）；已实现
- 修订：[ADR-0045](0045-independent-bottom-panel-tabs.md) 把 Bottom panel 的 Shell Terminal 与 Project Databases 改为可独立打开 / 关闭的 tab（关闭一个不影响另一个，关闭最后一个 tab 时收起 dock）
- 修订：[ADR-0047](0047-tool-view-databases-machine-only.md) 把 `/tools` 的 Databases 面板改为只显示 Machine 区；本 ADR 中“`/tools` 的 Tool view（含它的 Filesystem、HOME Terminal 底部 dock、Databases 右侧面板）以及相关路由、协议、Side 路由与代码完全不动”与“整机 Tool view 保持现状”的表述以 ADR-0047 为准；Project Databases Pane 的职责与规则不变
- 关联：修订 [ADR-0041](0041-session-only-main-area.md) 第 3、6、7 条（Side / Bottom panel 的 Pane 列表、Pane sheet、左侧栏 Databases 入口）；[ADR-0042](0042-unified-tool-view.md) 的 `/tools` 与整机 Databases 保持不变，只有工作台的 Databases 入口改为项目级；涉及 [ADR-0016](0016-skills-own-spec-tickets-artifacts.md)、[ADR-0035](0035-github-spec-issue-signature.md)、[ADR-0036](0036-database-discovery-and-data-endpoints.md)；[CONTEXT.md](../../CONTEXT.md)

## 背景

Side panel 固定有 Changes、Files、Git graph、Spec、Tickets、Artifacts 六个内置 Pane 标签加 addon pane，窄面板里文字标签装不下，溢出到 `…`，终端开关还是混在标签行末尾的文字按钮；统一刷新按钮挤在头部右侧，和终端、Databases 入口抢位置。Changes 在侧栏里显示 diff 很挤，它的 `Maximize2` 弹窗反而更合适；Git graph 最有用的其实是顶部一排（仓库、分支、Fetch / Stash、筛选），下面的长提交列表不该常驻撑长。Spec 和 Tickets 本是同一份工作的父子内容，却分成两个 Pane；列表又慢：`spec.list` 每次用 `gh api --paginate --slurp repos/<repo>/issues?state=all&per_page=100` 拉全部 issue（含正文）并翻完所有页，`tickets.list` 再单独起一次 `gh issue list --state open --limit 200`，两者都没有缓存，切回 Pane 或收到 `fs.changed` 就重查，每次还重新读 tracker 配置、跑 `git remote get-url origin`。左侧栏底部的 Databases 按钮当时误接成打开整页 Tool view；它本应是当前 Project 的 Databases 视图。

## 决定

1. **Side panel 只保留三个内置 Pane：Files、Git、Work。**
   - 标签行左侧：`files`、`git`、`work` 文字标签；启用的 addon pane 仍在同一标签行，多了走溢出菜单。Pane 固定归属、不能互移 / 翻转 / reset layout 等规则不变。
   - 标签行右侧：只有 `[Terminal]` 与 `[Database]` 两个图标开关，中间一条细分隔线；两者都有按下态和 tooltip，不再有统一 Refresh 图标。两个图标分别打开、切换与收起 Bottom panel 里的 Shell Terminal 与 Project Databases。
   - 原来的 Changes、Git graph、Spec、Tickets、Artifacts 不再是独立的顶层 Pane 标签。
2. **Git Pane 合并 Changes 与 Git graph。**
   - 顶部共享原 Git graph 的实用工具栏：仓库选择、分支切换（含 merge / rebase / stash 入口）、文本 / 作者筛选、Fetch / Pull / Push、Stash。
   - 历史列顶部固定一行 `Current changes`（带改动数），下面是提交列表；提交列表保留 lane 图形列、ref chips 与提交元信息；默认显示 `Current changes` + 最近 6 条提交的高度，区域底边可拖动调整并按浏览器记住；滚到列表底部自动懒加载下一批，每次 20 条（保留加载指示与键盘 / 失败重试兜底），不用显式 Load more 按钮；不把长列表撑长页面。
   - 详情区统一改成 Current changes 的展示方式：文件树列表（筛选、A/D/M 标记、diff 统计）+ 右侧 diff（unified / split、上一 / 下一个文件、点击文件名打开编辑器；宽容器左右排，窄容器 / Pane sheet 上下排）。
   - 选 `Current changes` 时是现有工作区视图：CommitBox、勾选文件、Rollback、冲突 banner、`Resolve with CLI` 全部保留；选中某个提交时同一布局只读，顶部显示提交元信息（hash / 作者 / message），没有 CommitBox / 勾选。
   - 保留 `Maximize2` 打开现有 1200px viewer 弹窗查看 diff；每次打开 Git Pane 默认回到 `Current changes`，不记住上次选中的提交。
   - 文件树 “Show changes”、命令面板 commit box、文件树的 graph / commit 跳转都落到 Git Pane 对应内容（Current changes 或指定提交）。
3. **Work Pane 合并 Spec、Tickets、Artifacts。**
   - 默认 `Specs & Tickets` 视图：页头单行，左侧 `Open | Closed` 图标分段筛选（默认 Open，按浏览器记住），右侧 Artifacts 切换、关系图与刷新三个图标按钮；默认视图不显示 `Specs & Tickets` 标题，也不显示健康的 tracker 名称（只有 tracker 不可用或降级时才显示状态行）。
   - 列表是紧凑分组：每个 Spec 为父行（标题 + open/closed 状态点 + 子 Ticket 进度如 `2/5`），open 的组默认展开；Ticket 为缩进子行，只保留 `#id`、截断标题、一个状态徽标（Frontier / Claimed / Blocked / Open 等）和小 blocker 标记；labels、feature 名等细节只留在详情弹窗。找不到父 Spec 的 Ticket 收在末尾 `Unlinked` 折叠组。点击 Spec / Ticket 仍打开现有 WorkDetailDialog，预览、编辑、claim / close / status、验收勾选全部保留。
   - 父子关系：`.scratch` 按 feature slug 建父子；GitHub 只认明确关系（sub-issue、`Part of #N`、wayfinder map），找不到就进 `Unlinked`，不靠编号或标题猜。
   - 关系图是 Work 页头按钮打开的全尺寸弹窗（不常驻 480px 侧栏）：节点为 Spec 父节点 + 其 Ticket 子节点；连线为 Spec→Ticket 父子线与 Ticket→Ticket blocker 依赖箭头；样式区分 open / claimed / blocked / closed；直接展示列表当前 `Open | Closed` 筛选的结果（弹窗内不再提供切换）；点击节点打开详情弹窗。
   - 关闭项默认隐藏：GitHub CLOSED 或 `.scratch` 的 `resolved/closed/done/completed` 都算 closed；只在选择 Closed 时请求或显示，服务端按状态过滤，默认不拉关闭数据。
   - Artifacts 作为 Work 内的第二个视图，通过页头 Artifacts 图标按钮（按下态）切换（按浏览器记住）；按 feature 列出 `.scratch/**/*.html`，点击仍走现有预览弹窗；不和 Spec/Ticket 列表混排，不提供单独命令。
   - 列表性能：收口成一次 daemon 聚合请求（specs + tickets + 关系 + artifacts 摘要），带内存缓存与短 TTL（约 30 秒）；列表只取轻量字段（不取正文），正文点开详情再取；GitHub 用一次 `gh` 调用并按筛选决定是否取 closed，不重复 tracker 检测与 `git remote` 解析；点 Refresh 强制 fresh；切换 Pane 不重新请求（stale-while-revalidate）；写入或 `.scratch` 相关变化时立即失效；不做后台轮询。
4. **刷新下放给各 Pane，删除统一刷新。**
   - 删除 Side panel 头部、Bottom panel 头部和 Pane sheet 标签行的统一 Refresh 按钮，以及 `refresh` 信号 / `refreshBlock` 转发。
   - 每个 Pane 在自己的工具区放刷新按钮：Files 在文件面板头部（重列树与 git 标记）；Git 在 Git 顶部工具栏（重读 status / diff、提交历史、仓库列表，强制 fresh）；Work 在 Work 头部（重列当前视图，Artifacts 视图时重列 Artifacts，并刷新打开的详情）；Project Databases 用它内容里的 Refresh。Shell Terminal 没有刷新；addon pane 不再有统一刷新。Pane sheet 没有全局刷新，Pane 自己的刷新按钮在内容里。
5. **左侧栏 Databases 按钮改为工作台的 Project Databases Pane。**
   - 删除左侧栏底部的 `Databases` 文字按钮（它当时错误地打开 `/tools` 的 Databases 区域）。项目菜单里的 Databases 跳转与 `databases.open` 命令改为打开工作台的 Project Databases，不再跳 `/tools`。
   - **Bottom panel** 固定容纳两个 Pane：Shell Terminal 与 Project Databases，一次显示一个，由 Side panel 头部的 `[Terminal] [Database]` 图标打开、切换与收起（按下态表示当前底部显示的 Pane）；开合与高度按浏览器记住。
   - Project Databases 只显示当前 Project 的 Project 类 Data source（项目目录里发现的 compose / `.env` 等），不显示 Machine，也不混入其它 Project；没有当前 Session / Project 时图标禁用并给 tooltip；切换 Session / Project 时跟随当前 Project 更新；首次打开扫描一次，之后靠自己的 Refresh，不做后台 watcher；Open in DBX、Copy DSN、Forget 与空态沿用现有行为。
   - 窄屏（`lg` 以下）Project Databases 与 Shell Terminal 一起作为 Pane sheet 里的 Pane 出现。
   - `/tools` 的 Tool view（含它的 Filesystem、HOME Terminal 底部 dock、Databases 右侧面板）以及相关路由、协议、Side 路由与代码完全不动；两者是互不相关的入口。
6. **标识与旧状态。**
   - 内置 Pane id：Side panel 为 `files`、`git`、`work`；Bottom panel 为 `terminal`、`databases`。
   - 命令只有 `pane.files`、`pane.git`、`pane.work`；旧 `pane.changes`、`pane.graph`、`pane.plan`、`pane.tickets`、`pane.artifacts` 全部删除，不设别名；用户已有的旧快捷键绑定视为未知命令。默认快捷键里 `mod+shift+g` 归 `pane.git`（默认落在 Current changes），原 `pane.graph` 的 `mod+shift+h` 取消。
   - `localStorage` 的 `agent-deck.paneTabs` 当缓存看待：不做旧值迁移；旧值（`changes` / `graph` / `plan` / `tickets` / `artifacts`）直接按无效忽略，回退到默认 Pane（`files`）。
   - Work 的子视图选择（Artifacts 开关）、筛选（`Open | Closed`）和 Git 历史区域高度按浏览器记住。

## 被拒绝的方案

- **保留 6 个 Side panel 标签，只改图标 / 溢出菜单**：数量本身是拥挤的根源，没有解决 Changes 挤、Git graph 长、Spec/Tickets 割裂。
- **Changes 做成弹窗优先、移除侧栏**：用户选择把 Changes 作为 Git Pane 里的 `Current changes` 与提交历史统一展示；弹窗只保留 `Maximize2` 入口。
- **Git graph 和 Changes 保持两个 Pane，或保留无限长提交列表**：重复入口且撑长侧栏；只保留第一排工具栏，历史列限高可拖、懒加载。
- **保留统一 Refresh 按钮**：终端与 Database 入口会继续和它抢位置，且不同 Pane 的刷新语义不同；改为各 Pane 自持。
- **把 Project Databases 留在 `/tools` 或放进 Side panel 内容区**：左侧栏按钮当时接错；它是当前 Project 的数据库视图，应像 Shell Terminal 一样在 Bottom panel dock 承载。
- **改动 `/tools` 的 Databases 面板或路由**：明确禁止；整机 Tool view 保持现状。
- **命令别名 / 旧 Pane id 迁移**：增加心智负担与迁移代码；`localStorage` 只是缓存，旧值直接忽略即可。
- **关系图常驻 Work 侧栏 / 独立整页**：480px 太挤；弹窗即可共享筛选并点击看详情。
- **GitHub 靠编号或标题猜 Spec/Ticket 父子关系**：数据里没有这个关系，只能认明确关联，其余归 `Unlinked`。

## 后果

- 文档：新增本 ADR；更新 `CONTEXT.md`（Side panel、Bottom panel、Pane sheet、Tools、Tool view、Pane、Pane identity、Git pane、Current changes、Work pane、Project Databases 等术语）、`docs/architecture/overview.md`、`docs/architecture/databases.md`、`docs/architecture/sides.md`、`docs/reference/settings.md`、`docs/reference/shortcuts.md`、`README.md`。ADR-0041 第 3、6、7 条与 ADR-0042 中“左侧栏 Databases 按钮暂保留”的表述以本 ADR 为准；`/tools` 相关描述不变。
- 代码：`packages/web/src/layout.ts`、`app-layout.ts`、`shortcuts.ts`、`app-commands.ts`、`guide-steps.ts`、`leader.ts` 与 `packages/web-svelte/src/shell/`（`shell-dock`、`pane-tabs`、`shell-pane-sheet`、`app-panels` 等）改为新 Pane 集合与逐 Pane 刷新；新增 Git Pane（合并 Changes + Git graph）、Work Pane（聚合 Spec / Tickets / Artifacts + 关系图弹窗）、Project Databases Pane 与底部 dock 切换；daemon 新增聚合列表接口与缓存；移除左侧栏 Databases 按钮；`/tools` 相关代码不动。
- 测试需覆盖：Side panel 只剩 `files` / `git` / `work` 与 addon 溢出、头部两个图标开关；Git Pane 默认 Current changes、6 条默认高度与拖动记忆、滚动懒加载、提交只读 / 工作区可提交、`Maximize2` 弹窗；Work 筛选与默认隐藏 closed、父子关系与 Unlinked、关系图弹窗、Artifacts 视图、聚合缓存与刷新失效；逐 Pane 刷新（含 Pane sheet）；Project Databases 只显示当前 Project、无 Project 禁用、跟随切换、底部 dock 与窄屏 Pane sheet、`/tools` 与 Databases 区域回归不变；旧 `agent-deck.paneTabs` 值被忽略、旧 `pane.*` 命令不存在、无别名。
