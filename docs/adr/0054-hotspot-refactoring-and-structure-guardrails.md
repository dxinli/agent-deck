# ADR-0054：热点解耦与代码结构登记护栏

- 状态：accepted（2027-01-02 盘问确认；已实现）
- 关联：总纲与测试/门禁规则见 [ADR-0050](0050-runtime-performance-budgets.md)；各切面决策见 [ADR-0051](0051-state-machine-and-concurrency.md)、[ADR-0052](0052-memory-and-bounded-buffers.md)、[ADR-0053](0053-rendering-and-interface-responsiveness.md)；沿用 [ADR-0011](0011-tui-only-remove-sdk.md)、[ADR-0028](0028-svelte-5-replaces-react-for-the-web-ui.md)、[ADR-0042](0042-unified-tool-view.md)；[CONTEXT.md](../../CONTEXT.md)

## 背景

代码结构是用户给定的四个优化方向之一，但也是**最容易借“性能优化”之名失控的方向**：仓库里确实存在大文件——`packages/daemon/src/sides.ts`（2,744 行）、`tui-session/manager.ts`（2,662 行）、`git.ts`（2,087 行）、`server.ts`（1,692 行）、`packages/web-svelte/src/git/changes-panel.svelte`（1,198 行）、`work/work-panel.svelte`（1,108 行）、`files/file-tree.svelte`（1,058 行）、`machine-fs/machine-fs-panel.svelte`（1,030 行）、`lib/terminal-view.svelte`（998 行）——但**文件行数本身不是用户可感知的性能风险**，也不是状态机矛盾的根因；贸然按行数把大文件拆成一堆组件/模块，既不能被 p95 或 RSS 基线证明有效，又会触碰大量集成测试与交叉引用，违背 measure-first。

另一方面，仓库已经有非常成熟的**纯 TS 模块 + 注入依赖 + 直接单测**传统：
- `packages/web/src/` 约有 200 个非测试 `.ts` 模块与 112 个 `.test.ts`，包含纯 reducer（`workspace-layout.ts` 的 `step`、`swipe.ts`）、纯状态机（`machine-fs-model.ts` 的 `ReplaceState`）、有状态但 DOM/协议解耦且可注入时钟/request 的模型（`editor-store.ts`、`client.ts`、`view-cache.ts`）以及终端周边已抽好的纯逻辑（`resize-throttle.ts`、`webgl.ts`、`terminal-image-links.ts`、`terminal-snippet.ts`、`terminal-touch.ts`、`tui-output.ts` 均有测试）。
- Daemon 侧同样有 `fifo.ts`、`ring-buffer.ts`、`reconcile.ts`、`tui-hooks/state.ts`、`side-routes.ts`、`perf.ts` 等可注入/纯函数接缝及直接单测；manager/sides/server 有密集的集成测试托底。

因此本轮代码结构的正确定位不是“拆大文件”，而是：**把已批准热点里缠在组件闭包/DOM/协议拼装里的纯状态与缓存逻辑抽出来，使状态机能独立测、竞态能确定复现；清理 ADR-0011 留下的恒空透传死代码；其余一律不动。** 本 ADR 用**登记制**固定唯一允许新建/抽取的模块清单与排除清单。

## 决定

1. **结构改动四条硬护栏（Q6 护栏的落地形式）。**
   - **只做热点必需解耦或热路径直接抽取**：任何新建/抽取必须能指出它服务的是 ADR-0050～0053 中哪一条已拍板的热点修复，并能说明“不抽出来就无法安全实现/独立测试该热点”的理由。纯为了“文件看起来短一点”“目录更整齐”的改动一律禁止。
   - **不设行数拆分指标、不做目录重组**：不设“超过 N 行必须拆”的指标；不跨包搬文件、不重排目录结构、不给既有文件改名（包括两个同名的 `machine-fs-model.ts` 也不改名）。
   - **纯模块边界**：抽出的逻辑放进不依赖 DOM / Svelte runes（`$state`/`$effect`）的纯 TS 文件，通过参数/接口注入 `request`、`send`、时钟、`setTimeout`/调度器与必要的终端适配器；组件/`.svelte.ts` slice 只保留 `$state` 壳、DOM/xterm 生命周期和渲染。
   - **DOM 与 testid 不变**：组件接线改造保持渲染 DOM 结构与 `data-testid`/可访问角色等用户可见选择器不变（`docs/testing.md` 测试断言方式得以保留）。表中给出的目标模块文件名即目标命名；**数量、职责边界与放置目录固定**，实施中不得再拆分派生更多未登记模块。

2. **登记制：本轮唯一允许新建或抽取的代码模块清单（共 15 项，另含 1 个测量辅助脚本与 3 个原地重构既有脚本）。**
   下表**之外**的任何新建纯模块/拆分子组件都不在本轮授权范围内。

   **A. Web 纯模块（放 `packages/web/src/`，纯 TS，无 DOM/rune 依赖）**

   | # | 目标文件 | 方式 | 职责与公开输入/输出边界 | 服务的热点（来源代码位置） | 测试方式 |
   |---|---|---|---|---|---|
   | W1 | `packages/web/src/terminal-session-controller.ts` | 新建纯模块 | TUI attach/replay/geometry 相位状态机（`idle`/`attaching`/`replaying`/`live`/`backingOff`/`disposed` 等等价显式相位）、`attachSeq`/`replaySeq` 过期守卫；公开接口 `transition(state, event, deps) -> { state, effects }` 或封装实例的 `send(event)`，effects 为描述式指令（如 `attach`、`resetTerminal`、`writeSnapshot`、`scheduleRetry`），由适配器执行 | ADR-0051 第 5 条；支撑 ADR-0052 第 1、2 条驻留与懒 attach（来源 `terminal-view.svelte:371-856`、`session-pane-tui.svelte:109-140`） | 新建对应 `.test.ts`（新模块，`user-visible`），测事件序列 → 相位/effects |
   | W2 | `packages/web/src/terminal-keyboard-selection.ts` | 新建纯模块 | 键盘扩展选区、跨宽字符删除选区的纯计算（输入选区/按键/宽度信息，输出新选区或删除区间，不直接操作 xterm/DOM） | ADR-0051 第 5 条（来源 `terminal-view.svelte:594-737`） | 新建对应 `.test.ts`（`user-visible`/`contract` 按行为归属） |
   | W3 | `packages/web/src/terminal-image-links.ts` | **扩展既有模块（不新建重复文件）** | 把组件里的纯 cell 扫描、行匹配（`markerOccurrence`/`imageLineFromCells` 等纯计算）合并进该既有模块；组件只留 DOM 查询、hover/lightbox 挂载与 HTTP URL 拉取 | ADR-0051 第 5 条（来源 `terminal-view.svelte:113-309`；既有模块 `packages/web/src/terminal-image-links.ts`） | **扩展既有测试文件**，不另建重复测试 |
   | W4 | `packages/web/src/latest-request.ts` | 新建纯模块 | per-key 单调 `seq` 与 `AbortSignal` 守卫（`begin(key)` 返回 `{ seq, signal, isCurrent() }`、`isLatest(key, seq)` 等纯接口） | ADR-0051 第 6 条（接入 `editor-store.refresh`、`file-tree` `list`） | 新建对应 `.test.ts`（`user-visible`/`contract`） |
   | W5 | `packages/web/src/fs-watch-registry.ts` | 新建纯模块 | `fs.watch` 订阅注册中心核心：key → `{ side, paths }` 集合、引用计数并集、≤200 path 优先级裁剪、与上次已发集合的 diff 计划（纯函数或注入 `sendWatch(side, paths)` 回调的类，内部不含定时器或直接注入时钟） | ADR-0053 第 2 条（`fs-watch` 单源仲裁，来源 `editor-store.svelte.ts:55-81` 与 `work-panel.svelte:348-358`） | 新建对应 `.test.ts`（`user-visible`/`contract`） |
   | W6 | `packages/web/src/transcript-window.ts` | 新建纯模块 | Transcript `Part[]` 纯数据操作：引用保持的 `merge`、游标分页状态、默认 5,000 parts（可配）的远端页淘汰与回拉游标计算、已淘汰边界去重判定（不含 `$state`） | ADR-0052 第 3 条（来源 `tui-transcript.svelte.ts` 纯数据部分，该文件留 `$state.raw` 壳调用它） | 新建对应 `.test.ts`（`user-visible`/`contract`） |
   | W7 | `packages/web/src/changes-read-scheduler.ts` | 新建纯模块 | Changes 的 diff/文件内容读取请求编排与磁盘/before-after 读取缓存调度（注入 `request` 与时钟，输出请求计划/缓存快照；接收外部传入的合帧 tick，不直接订阅 WS 全局单例） | 第 3 条（来源 `changes-panel.svelte:199-269,608-651` 的手写 `disk`/`sides`/`readAt`/`readSeq`/`asked` 缓存与请求链） | 新建对应 `.test.ts`（`user-visible`） |
   | W8 | `packages/web/src/work-list-controller.ts` | 新建纯模块 | `work.list` SWR 拉取与失效协调（`loadedKey`/`revalidatedKey`/在飞单飞去重/陈旧响应丢弃纯逻辑，`work.list` 数据变化只产出“需要同步的 watch paths”供组件交给 W5，**本模块不直接发 `fs.watch`**） | 第 3 条（来源 `work-panel.svelte:195-269,298-325` 的 SWR 缓存与请求协调） | 新建对应 `.test.ts`（`user-visible`） |
   | W9 | `packages/web/src/user-timing.ts` | 新建纯模块（实施中按登记制补登记） | 共享的受保护标准 User Timing 辅助（`markTiming` / `finishTiming`：标准 `performance.mark`/`performance.measure`，性能 API 不可用时静默降级且永不向调用方抛错），供 W1/W4/W5/W6/W7/W8 复用，消除六份重复的 ~20 行 User Timing 代码 | 第 8 条（ADR-0050 §8）；实施中评审发现六个已登记纯模块复制同一段 User Timing 辅助，按登记制先补登记再抽取 | 新建对应 `.test.ts`（`contract`） |

   **B. Daemon 纯模块（放 `packages/daemon/src/` 下对应位置；既有模块原地重构不另立平行文件）**

   | # | 目标文件 | 方式 | 职责与公开输入/输出边界 | 服务的热点（来源代码位置） | 测试方式 |
   |---|---|---|---|---|---|
   | D1 | `packages/daemon/src/tui-session/lifecycle.ts` | 新建纯模块 | TUI 生命周期显式相位（`starting`/`running`/`exitPending`/`exited`/`removing`）、相位转换纯函数、对外 `state: "running"\|"exited"` 映射与 `list`/`attach` 共用的同源判定函数 | ADR-0051 第 2 条（来源 `tui-session/manager.ts:84-159,511-530,1401-1402,1491-1492`） | 新建对应 `.test.ts`（放 `packages/daemon/test/` 下遵循现有目录惯例，`user-visible`/`contract`） |
   | D2 | `packages/daemon/src/tui-session/keyed-mutex.ts` | 新建纯模块 | per-key 串行互斥协调器（强制 `tui:` / `cli:` 命名空间键、同 key 串行异 key 并发、释放与清理无泄漏） | ADR-0051 第 3 条（来源 `manager.ts:385-392,1197-1198,2091,2134`） | 新建对应 `.test.ts`（`user-visible`/`contract`） |
   | D3 | `packages/daemon/src/tui-session/attach-subscriptions.ts` | 新建纯模块 | attach 订阅账本纯逻辑（`(owner, sessionId)` → `attachSeq`/订阅句柄映射、过期 attach 放弃判定、提交替换步骤的纯计划输出、`held` 字节有界窗口计算） | ADR-0051 第 4 条（S1）与 ADR-0052 第 4 条（`held` 4 MiB 上限） | 新建对应 `.test.ts`（`user-visible`/`contract`）+ `manager` 集成测试扩展 |
   | D4 | `packages/daemon/src/tui-session/runtime.ts` | **原地重构既有模块** | 将 `closed`/`respawned`/`fifoRetried` 布尔改显式相位联合；管道重试上限后先查 tmux 存活的 transition；**保留全部既有注入参数**（`spawnPty`/`writeMaster`/`makeSource`/`schedule`/`hasSession`/`repairFifo`） | ADR-0051 第 3 条 | **扩展既有 `packages/daemon/test/tui-session/runtime.test.ts`** |
   | D5 | `packages/daemon/src/tui-hooks/state.ts` | **原地重构既有模块** | 纯 `reduce` 内落实 `live`/`turn`/`card` 不变式与统一 idle 判定 | ADR-0051 第 2 条 | **扩展既有 `test/tui-hooks/state.test.ts`** |
   | D6 | `packages/daemon/src/side-request-ledger.ts` | 新建纯模块 | Side 转发请求账本纯逻辑（`reqId` → `{ side, deadline, kind }` 与 `forwarded` 映射登记、超时到期批次计算、断连清理集合计算、定时器重新调度延迟计算；**不直接写 socket 或 `setTimeout`**） | ADR-0053 第 6 条（`sideCall` 分级超时与 `forwarded`/`pending` 超时清理回错，来源 `sides.ts:1812,1887,1937,1973-1998`） | 新建对应 `.test.ts`（`user-visible`/`contract`）+ `sides.test.ts` 扩展 |

   **C. 测量基建脚本（`packages/e2e/perf/`，全部纳入 `packages/e2e/tsconfig.json` `include` 受 `npm run typecheck` 检查）**

   | 目标文件 | 方式 | 说明 |
   |---|---|---|
   | `packages/e2e/perf/fake-tui.mjs` | 原地扩展 | 保留默认无 hook 的 30fps / 8 MiB 突发行为；新增可选参数开启合成 Hook Event POST 模式（ADR-0050 第 8 条） |
   | `packages/e2e/perf/tui-budgets.ts` | 原地重构 | 独立 daemon 子进程、进程 RSS 分开记录、采样点强 GC 后比堆、`--baseline`/`--out`（`.vitest/perf/`）、失败 `exit(1)`（ADR-0050 第 8 条） |
   | `packages/e2e/perf/reconnect-burst.ts` | 原地重写为 TUI-only | 替换已删除 SDK 调用与旧 IndexedDB 断言，复用其 TCP 限速/断连代理、CDP `Profiler`、强 GC 驻留测量、字节分类与非零退出码框架，覆盖旅程 b/c/d/e（ADR-0050 第 8 条） |
   | `packages/e2e/perf/synthetic-workload.mjs` | **唯一允许在该目录新建的辅助脚本** | 固定种子生成 50 MB / 5,000-Part JSONL、2,000 变更文件合成 git 仓库与合成 Hook Event 序列，供上面脚本共享 import |

   **登记表补充说明**：W9 是实施过程中评审发现 W1/W4/W5/W6/W7/W8 六个已登记纯模块重复同一段 User Timing 辅助代码后，按本 ADR 登记制先补登记再抽取的共享纯模块；不改变既有 W1–W8 的职责与文件名；本批次复核后 ADR 状态已更新为 `accepted`。

   **测试放置与 `npm test` 隔离注意**：Vitest 会收集 `packages/*/src/**/*.test.ts` 与 `packages/*/test/**` 下符合配置的测试文件并要求 keep-group tag（`docs/testing.md`）。因此 W1–W9、D1–D6 的单测放在各包已被 Vitest project 覆盖的目录中并带正确 keep-tag；而 `packages/e2e/perf/` 下的合成数据/fixture 自检**不写成会被 `npm test` 收集的重型 `.test.ts`**（避免 `npm test` 依赖 tmux/浏览器/大 fixture 生成）——fixture 确定性（同种子两次生成哈希一致、文件大小达标）由 `test:perf` 运行前的轻量自检步骤（或 `synthetic-workload` 的纯函数自检入口）验证。新增纯模块测试**只测公开输入输出**，tag 规则按 ADR-0050 第 10 条。

3. **允许抽取的非纯模块（组件侧纯逻辑委托，不新建控制器文件）与原地修改清单。**
   - **`changes-panel.svelte` 与 `work-panel.svelte`**（对应表中 W7、W8）：组件改为调用 W7/W8 的纯协调器并渲染其快照，删除组件内被替代的手写缓存 Map 与重复 `seq` 计数器；列表/树视图切换、过滤输入、弹窗开关、CommitBox、diff 渲染等 UI 状态仍留在组件内，**不拆分子组件、不改 DOM/testid**。
   - **`file-tree.svelte`（1,058 行）**：**不做整体 controller 化**——文件删除 dryRun/进度取消、剪贴板/拖拽、重命名冲突、键盘 typeahead、右键菜单编排全部保持原样留在组件内；本 ADR 只对它做两处已批准改动：(1) 目录 `list(dir)` 并发写回接入 W4 `latestRequest` 守卫（ADR-0051 第 6 条）；(2) 挂载时恢复 ADR-0052 第 2 条保存的 `expanded` 集合。除这两点外不抽 `file-tree-controller` 类大模块。
   - **以下既有文件全部原地修改，不新建配套模块文件**（括号内为对应已批准热点）：
     - `packages/web/src/client.ts`：`terminalId` Map 索引分发（0052 第 1 条）、`onDown` 同步置 `"reconnecting"` 与 `queueOffline` 默认断线拒绝（0053 第 1 条）、`dedupeKey`/`AbortSignal`/`timeoutMs` 可选参数（0053 第 1 条）、HOME `machineTerminalListeners` 单注册修复（0053 第 1 条）；**扩展既有 `client.test.ts`**。
     - `packages/web/src/editor-store.ts`：`refresh` 接入 W4 seq 守卫（0051 第 6 条）；**扩展既有 `editor-store` 测试**。（注：`createEditorStore` 的 `pagehide` 全局监听等其他未立项小点本轮不动。）
     - `packages/web-svelte/src/shell/app-connection.svelte.ts`、`app-workspace.svelte.ts`、`app-tabs.svelte.ts`：`applyList` 行引用稳定与 `tuiStates` 按需写入、Map 索引与稳定 `tabInfo`、`onSessionsChanged` ≤100ms 合并与按需 `side.list`（0053 第 8 条）；`/tools` 恢复所需的 `mode`、Transcript 窗口游标/滚动锚点快照**作为现有 `app-workspace.svelte.ts` slice 的字段原地扩展**（0052 第 2 条，**不新建快照 store 文件**）；`tabInfo` 的 Map 缓存挂在现有 slice 内。
     - `packages/web-svelte/src/lib/terminal-view.svelte`、`packages/web-svelte/src/tui-session/session-pane-tui.svelte`：接线 W1 控制器适配器、隐藏保活（`display:none` 不发 detach）、共享 watchdog/focus 单例订阅（共享 ticker 小工具直接放在现有 `packages/web/src/` 已批准的现有终端工具模块或组件内模块级单例，**不为此另建未登记的新 `.ts` 模块文件**——推荐直接放 `terminal-session-controller.ts` 同文件导出共享 ticker 工厂，保持文件总数在登记表内！）、`fit` 合 rAF（0052 第 1、2 条，0053 第 1 条）。
     - `packages/web-svelte/src/machine-fs/machine-fs-panel.svelte`、`machine-fs-search.svelte`：独立父/右游标、静默 `ready` 刷新、隐藏 dirty、`repl.phase` 单源（0051 第 7 条），原地改。
     - Daemon 侧 `packages/daemon/src/server.ts`（span `try/finally`、`pinger` 30s 判定、`missingInRoots` 轮内 Map 记忆化、`worktreesOf` 事件失效缓存、轮内 `tui.list` 快照共享，0050/0053）：原地改并扩展现有 server 测试。
     - `packages/daemon/src/tui-session/manager.ts`、`tmux.ts`、`fifo.ts`、`screen-snapshot.ts`、`sides.ts`、`git.ts`、`area-files.ts`、`area-sessions.ts`、`uploads.ts`、`perf.ts`、`json-file.ts`（及 `tui-hooks/transcript-stream.ts`、`tui-hooks/timeline.ts`、`codex-transcript.ts`、`pi-transcript.ts`、`prompt-index.ts`、`transcript-parts.ts`、`replace.ts`、`media.ts`/`area-tui.ts`、`cli/pi.ts`、`pi-context-store.ts`、`cli/codex.ts`、`codex-jsonl.ts`）：除按 D1–D6 接线调用新纯模块外，全部**原地小改**实现对应 ADR 条目，**优先扩展各自既有测试文件**（如 `packages/daemon/test/` 下 manager/sides/git/area/transcript-parts 测试；仅全新纯模块才按上表新建测试文件）。
     - 配置文件只改指定字段：根 `package.json` 只增加 `"test:perf"` script（不新增依赖、不改其它 script）；`packages/e2e/tsconfig.json` 只在 `include` 加 `"perf"`；`.gitignore` 无需修改（`.vitest/` 已被忽略）。

4. **ADR-0011 恒空死 plumbing 清理（有明确边界，不大删公共类型）。**
   - **清理对象（仅限工作台 UI / shell slice 之间的恒空透传参数、props 与依赖它们的死分支）**：
     - `app-workspace.svelte.ts:104-105` 恒返回 `undefined` 的 `viewOf` 与 `view = undefined`、以及 `WsSlice`/`app-types.ts` 中只为它们存在的类型与透传；
     - 向 `ChangesPanel` 传恒空 `view={EMPTY_VIEW}`（`git-pane.svelte:516`）与 `ChangesPanel` 内因此永不进入的 SDK 会话变更分支（`changes-panel.svelte` 中 `sessionChanges(view)` 恒空模式的分支——若删除该模式分支会影响组件 props 类型，则同步更新测试调用，保持用户可见 git diff 模式行为不变）；
     - 传给 `WorkPanel` 的 `sessionView={...app.ws.viewOf(sid)}`（`shell-pane-hosts.svelte:113`）及 `work-panel.svelte:843` 因 `sessionView` 恒 `undefined` 而恒真的 `{#if !sessionView}` 分支里的死代码；
     - `changedPaths`（`app-panels.svelte.ts:187` 恒 `[]`）在 `editorSync` 等处的透传（与 0053 第 2 条的 `fs.watch` 注册中心改造一并移除，不留在类型里）；
     - 恒为 `0` 的 `dirtyFileCount`（`app-tabs.svelte.ts:127`）、恒为 `false` 的 `loadingTab`（`app-workspace.svelte.ts:107`）与 `justFinished`（`app-workspace.svelte.ts:87`）及只读它们的死分支。
   - **三条红线（防止清理死代码扩大成删库）**：
     1. **不删除 `packages/web/src/store.ts` 的公共导出**：`timeline()`、`SessionView` 等导出仍被活跃代码（如 `tui-transcript` 的 `timeline(view)`，经 0052 增量 memo 优化）或现有测试引用；本 ADR 只断开工作台 slice 对它们的**恒空接线**，不去删 `store.ts` 的导出函数/类型本体，也不为此重写 `store.test.ts`。
     2. **不改 `wire.ts` 里的历史注释与死类型**：`wire.ts` 中 ADR-0011 残留的错位注释（如 `fs.upload`/`jira.token`/`fs.list` 上方的 SDK 注释，`wire.ts:184-187,232-233,256-257`）与 `Event`/`PosPart`（`wire.ts:697-699`）、`ShellOutputResult`（`:1568-1569`）、`PerfSpanName` 死成员、`PERF_CLIENT_MARKS` 死枚举**全部留到未来的独立协议清理批次处理**。除 ADR-0052 批准的 `terminal.output.reset?: true` 与 ADR-0053 批准的 `fs.write` 注释说明外，本轮不动 `wire.ts` 任何内容（避免无收益命中 `forceRerunTriggers` 全量测试并污染协议 diff）。若更新 `fs.write` 注释，只改该消息上方注释文本，不改类型。
     3. **测试断言只随死 props 机械移除**：现有测试若传了被删的恒空 props（如 `view={...}`、`sessionView={...}`），只机械删除该 prop 传参，**测试的行为断言一字不改**；DOM 结构与 testid 不变。

5. **验收门槛（每一批结构改动合入前必须同时满足）。**
   - `npm run typecheck` 全绿（包含新纳入的 `packages/e2e/perf` 脚本）；
   - `npm run test:changed`（开发过程）与 `npm run test:branch`（提交前）全绿；凡涉及 `wire.ts` 改动命中 `forceRerunTriggers` 时必须跑全量 `npm test` 并通过；release 前按 `docs/testing.md` 跑全量；
   - `npm run test:untagged` 输出为空（新增/修改的测试文件全部带合法 keep-group tag）；
   - 既有 `packages/web`（112 个测试文件）与 `packages/web-svelte`（141 个测试文件）以及 `packages/daemon` 测试套件全绿，既有用户可观察断言未删除/弱化；
   - 性能敏感改动附带 `npm run test:perf` 同机基线对比摘要（ADR-0050 第 4 条门禁通过）；
   - PR diff 自查：**不含登记表之外的新建源文件**，不含目录移动或重命名。

## 被拒绝的方案

- **把 17 个 `shell/app-*.svelte.ts` slice 全面改写成 `step(state, intent)` reducer 架构**：`app-types.ts`（331 行、17 个 `*Slice` interface）与 17 个 slice 相互直接读写 `app` 可变对象，并由 `app-pre.svelte.ts` 的 `$effect.pre` 队列协调时序；全面 reducer 化会牵动上百个 `app-*.svelte.test.ts` 集成测试，且不能带来已测量的 p95/RSS 收益。本轮只定点改 `app-connection` 中 `applyList`/索引/`onSessionsChanged` 三个函数。
- **重写 `app-panels.svelte.ts`（586 行）的面板开合/历史合成状态机**：虽然 `sheetOpen`/`paneTabs`/`paneHist`/`hist` 回退链复杂，但与 `PaneSlot` 的 `{@attach}` host 移动不 remount 机制（`chrome/dock-area-pane-slot.svelte`、`dock-area.ts`）及窄屏 `Pane sheet` 测试紧耦合；本轮没有把它单独立为已批准热点，故整体重写被拒绝（仅在第 4 条清理恒空 `changedPaths` 透传）。
- **把 `createTuiManager` 拆成 `LifecycleStore` / `HookCoordinator` / `TranscriptService` 三大深模块**：见 ADR-0051 被拒绝方案；只抽 D1/D2/D3 纯逻辑，其余原地收敛。
- **从 `sides.ts` 拆出 `side-scripts.ts`（前 117–582 行、约 465 行 shell 脚本模板函数）**：这些 `setupScript`/`bundleScript`/`wslBundleScript`/`checkScript`/`verdictOf` 本身就是无状态纯函数，拆出去只是按行数减文件长度，对本轮任何性能或状态机热点没有帮助，纯增加 import 改动面。
- **对 `createSides`（`sides.ts:647-1756`）或 `createRouter`（`:1780-2537`）做非热点深拆（含拆 DB relay `connectDatabaseRelay`、跨 Side 复制 `copyAcrossSides`、DB endpoint 胶水）**：本轮只批了 Q25 的超时/账本/`tail` 分流/背压与共享序列化定点修改；把这些整块搬到新文件会改变闭包共享变量捕获关系，回归风险极高。
- **合并 `manager.ts` 四份 transcript 读取样板（`transcriptOf`/`promptsOf`/`contextOf`/`transcriptMediaOf`，`manager.ts:2340-2470`）或抽启动迁移计划模块（`:597-670,1736-1773,1917-1962`）**：属于纯去样板美观重构，不是本轮内存/接口热点的必要前置；nonce 定位引用改造直接在 `area-tui.ts`/`manager.ts` 原地完成。
- **把 `file-tree.svelte` 整体抽成 `file-tree-controller` 或把五个大组件按行数拆成多个 UI 子组件**：本轮只抽 W7/W8 热点请求/缓存调度并给 `file-tree` 接 `latestRequest`；删除确认/拖拽/剪贴板/typeahead 等非性能热点逻辑不搬动。
- **清理 `git-write.ts` 并发结构（如并入 `gitSlot(4)`）或清理 `server.ts` 每连接 4 个代理闭包（`sideMedia`/`sideTuiMedia`/`sidePage`/`sideRemoteApp`）**：前者改变 git 写并发语义可能引入锁互等；后者对连接期开销收益微小，均非已立项热点。
- **重命名或合并两个同名的 `machine-fs-model.ts`、移动文件目录、按包名重排 import 目录**：`packages/web/src/machine-fs-model.ts` 与 `packages/web-svelte/src/machine-fs/machine-fs-model.ts` 同名并存确实易混淆，但本轮不改名不合并（如需澄清可在文件顶部注释一句话区分，不改文件名与路径）；其余跨包搬家/目录重组一律禁止。
- **顺手清理 `wire.ts` 的 SDK 错位注释、`Event`/`PosPart`/`ShellOutputResult` 死类型与死 `PerfSpanName`/`PERF_CLIENT_MARKS` 成员**：改 `wire.ts` 触发 `forceRerunTriggers` 全量测试，且混淆“性能优化”与“协议清理”评审边界；本轮 `wire.ts` 改动严格限定在 0052/0053 批准的两处。

## 后果

- **正面**：把“代码结构优化”约束为**可枚举、可评审、可用 diff 验证**的有限集合——审查者只需对照第 2 条登记表就能判断某个新文件该不该出现；抽出的 13 个模块全部直接对应已立项热点，都有明确输入输出与纯函数单测，后续维护者改状态机/竞态逻辑不再需要 mount 整棵组件或启动 tmux；恒空 plumbing 清理消除了读代码时的误导性分支，同时不碰公共导出类型和无关 `wire.ts` 内容，控制全量测试重跑与合并冲突面。
- **成本与约束**：登记表制度要求实施者在 PR 描述里说明每个新文件对应表中的哪一行（W1–W9 / D1–D6 / C 类脚本）；如果实施中发现某个热点确实还需要一个未登记的小纯模块，**必须先更新本 ADR 登记表再写代码**（不能先斩后奏），这是刻意保留的流程摩擦，用来防止结构范围自然膨胀。
- **不改现状文档语义**：本 ADR 及配套 ADR 在落地前保持 `draft`（落地并复核后已统一更新为 `accepted`）；`docs/architecture/*` 对 `manager.ts`、`sides.ts` 等现有模块结构的描述在代码实施前保持原样，不为规划中的新模块提前改写现状文档。

## 证据

- 大文件行数与职责混杂：`packages/daemon/src/sides.ts:117-582`（约 465 行纯 shell 模板字符串函数）、`:1237-1315`（DB relay）、`:1780-2537`（`createRouter`）、`:2050-2160`（`copyAcrossSides`）、`:2540-2744`（`SideSocket`/`runSide`）；`packages/daemon/src/tui-session/manager.ts:249-2662`（单闭包）、`:597-670`、`:1736-1773`、`:1917-1962`、`:2340-2470`（四份外部行 transcript 分支样板）；`packages/daemon/src/git.ts`（2,087 行，模块级 LRU/Map 与解析/安全 pin 混合）；`packages/daemon/src/server.ts`（1,692 行，`:1436-1541` 每连接 4 个代理闭包、`:1308-1379` 约 70 字段 `DaemonContext`）；前端 `changes-panel.svelte`（1,198）、`work-panel.svelte`（1,108）、`file-tree.svelte`（1,058）、`machine-fs-panel.svelte`（1,030）、`terminal-view.svelte`（998）。
- `changes-panel` / `work-panel` 抽取源：`packages/web-svelte/src/git/changes-panel.svelte:199-269,319-358,608-651`（手写缓存与 `readSeq`）、`packages/web-svelte/src/work/work-panel.svelte:56-85,195-269,298-325`（SWR `loadedKey`/`revalidatedKey`/`reqSeq` 与订阅）。
- 前端 slice 结构现状：`packages/web-svelte/src/shell/app-types.ts`（17 个 `*Slice` interface）、`packages/web-svelte/src/shell/app-pre.svelte.ts:1-16`（`$effect.pre` 跨 slice 排队）、`packages/web-svelte/src/shell/app-connection.svelte.ts`（722 行）、`packages/web-svelte/src/shell/app-panels.svelte.ts:141-248,159-176`（586 行）、正面 `PaneSlot` 保活机制 `packages/web-svelte/src/shell/runes.svelte.ts` 与 `packages/web-svelte/src/chrome/dock-area-pane-slot.svelte`、`dock-area.ts`。
- ADR-0011 恒空 plumbing 证据：`packages/web-svelte/src/shell/app-workspace.svelte.ts:87,104-107`、`packages/web-svelte/src/git/git-pane.svelte:516`、`packages/web-svelte/src/shell/shell-pane-hosts.svelte:113`、`packages/web-svelte/src/work/work-panel.svelte:843`、`packages/web-svelte/src/git/changes-panel.svelte`（`sessionChanges(view)`）、`packages/web-svelte/src/shell/app-tabs.svelte.ts:127`、`packages/web-svelte/src/shell/app-panels.svelte.ts:187`、`packages/web/src/store.ts:107-120`；`wire.ts` 错位注释/死类型位置 `packages/protocol/src/wire.ts:184-187,232-233,256-257,697-699,1476-1478,1568-1569` 与 `vitest.config.ts`（`forceRerunTriggers`）。
- 纯模块与测试覆盖正面样板：`packages/web/src/workspace-layout.ts`、`swipe.ts`、`machine-fs-model.ts`、`editor-store.ts`、`client.ts`、`view-cache.ts`、`resize-throttle.ts`、`webgl.ts`、`terminal-image-links.ts`、`terminal-snippet.ts`、`terminal-touch.ts`、`tui-output.ts` 及对应测试；Daemon `tui-session/fifo.ts`、`ring-buffer.ts`、`reconcile.ts`、`tmux.ts`、`runtime.ts`、`tui-hooks/state.ts`、`side-routes.ts`、`list-versions.ts`、`git-share.ts`、`perf.ts` 及其测试（含 `vitest.config.ts` 对 `packages/*/src/**/*.test.ts` 的包含规则）。
