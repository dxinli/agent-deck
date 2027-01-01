# ADR-0051：运行时状态机收敛与并发互斥

- 状态：draft（2027-01-02 盘问确认，评审后 accepted）
- 关联：总纲与测试/门禁规则见 [ADR-0050](0050-runtime-performance-budgets.md)；缓冲上限与 `reset` 恢复闭环见 [ADR-0052](0052-memory-and-bounded-buffers.md)；懒 attach 的恢复与挂载语义见 ADR-0052 第 2 条；抽出的纯模块登记与结构排除清单见 [ADR-0054](0054-hotspot-refactoring-and-structure-guardrails.md)；沿用 [ADR-0011](0011-tui-only-remove-sdk.md)、[ADR-0012](0012-multi-cli-tui-sessions.md)；[CONTEXT.md](../../CONTEXT.md)

## 背景

四个优化方向中的“状态机”在代码里并不是都缺状态机，而是**两极分化**：一部分已有很好的纯函数实现（`swipe.ts`、`workspace-layout.ts` 的 `step(state, intent, host)`、`machine-fs-model.ts` 的 `ReplaceState` 纯机芯、`tui-hooks/state.ts` 的 `reduce`、`reconcile.ts` 的 `decide`），另一部分核心生命周期却是**扁平字段袋 + 多个布尔/可空字段 + 平行 Map/Set + `$effect` 边沿检测**拼出来的隐式状态机。

审计在 Daemon 和 Web 都找到了可逐行复现的矛盾或竞态（见 `证据` 节）：
- Daemon `TuiRecord` 约 35 个字段（25+ 可空），`state==="exited"` 与 `runtime` 存活可在 5s 内并存且 `attach` 只查 `runtime` 不查 `state`；hook reducer 在 `SubagentStop` 设 `live:"idle"` 却不清 `turn`；`creating`/`deleting`/`inFlight` 三个 Set 互斥且 `inFlight` 混用 CLI 会话 id 与 TUI `sessionId` 两种键；`runtime.ts` 管道重试耗尽直接把会话标 `exited` 即使 tmux pane 仍活着。
- Daemon `manager.attach` 在 `await screenSnapshot`（3 个 tmux 子进程）前后分两步写订阅表，**同一连接两个并发 `tui.attach` 交错会让前一个监听器永久残留在 `runtime.listeners`**，`detach`/`detachAll`/关闭清理都删不到，造成同一 socket 永久收到双份 `terminal.output`。而 ADR-0052 的“隐藏 tab 懒 attach、首次可见再 attach”会增加快速连续 attach 的场景，若不先修这个底层竞态会放大重复输出。
- Web 终端 attach/replay 状态散在 `session-pane-tui.svelte` 的 tick/布尔边沿 effect 与 `terminal-view.svelte` 近 490 行 untrack 闭包的 14+ 布尔变量里，由 4 种连接/attach 信号共同驱动；`machine-fs` 的 replace 已有纯机芯 `ReplaceState`，外壳却又叠了 `replaceBusy`/`replaceError` 平行布尔；`machine-fs-panel` 父列与右列共用一个 `listSeq` 互相取消请求；`editor-store.refresh` 与 `file-tree` 目录读取缺少乱序响应守卫。

这些热点适合用仓库已有的纯 TS 状态机模式收敛；而大量简单状态（普通开关、单次表单字段）清晰无误，不应强行状态机化。

## 决定

1. **状态机手法护栏（所有切面适用）。**
   - **不引入 XState 等外部状态机库或新运行时依赖**（仓库当前无此类依赖，现有纯 TS 样板已足够）。
   - 统一写法：**可辨识联合（discriminated union）状态 + 纯 transition 函数（返回 `{ state, effects }` 或等价的 next/effect 结构）+ 显式副作用出口**（由薄适配层执行 tmux/PTY/WS/DOM/定时器操作）；定时器、ID 生成、网络请求通过参数/接口注入，便于用 fake timers 与脚本化依赖测试。
   - **只收敛本 ADR 点名的热点状态簇**；已清晰的简单布尔/枚举状态不强改。对外协议字段（`tui.state` 的 `state`/`attached`/`activity`/`hooks` 等、`session.list` 行形状）保持原语义与类型不变。
   - 全部测试遵守 ADR-0050 第 10 条：先补保护网、断言公开输入到可观察输出/发出的副作用、tag 按真实后果归 `user-visible`/`contract`（修 bug 累加 `regression`）、fake timers/注入时钟、不 spy 私有函数调用次数。

2. **Daemon：Hook 状态不变式与 TUI 生命周期相位（`manager.ts` / `tui-hooks/state.ts`）。**
   - **`live` 与 `turn` 不变式收进纯 reducer**（`tui-hooks/state.ts`）：
     - 现状 `SubagentStop` 返回 `{ ...prev, live: "idle", activity: "subagent done" }` 不清 `turn`，而 `Stop`/`idle_prompt` 设 `turn:false`；随后 `promptBlock` 看 `live === "idle"`（`manager.ts:322-325`）放行 prompt，`settleTurnIfCliIdle`/`armIdle` 却看 `turn`（`manager.ts:458,478`）。
     - 决定：为 `CliHookState` 定义唯一的不变量谓词（例如“是否存在尚未结束的父 `Turn`”由 `turn` 与 `live` 的一致性约束共同保证：`live === "idle"` 当且仅当没有未结算的 `turn` 且无打开 `card`；`SubagentStop` 只结束子 agent 的展示时，不得把父会话 `live` 置成与 `turn` 矛盾的 `"idle"`——若子 agent 结束而父 turn 仍在跑，`live` 应保持 `"running"`、可更新 `activity` 摘要；若 `SubagentStop` 语义上确实代表回到 idle，则必须同时 `turn: false`）。**实施时先在 `state.test.ts` 用参数化测试列出所有 Hook Event 下 `live`/`turn`/`card` 的合法组合，选定唯一不变量表后再改 reducer**；`promptBlock` 与 idle 结算统一调用同一个派生谓词，不再两处各读一个字段。
     - 保持 `tui.state` 对外 `state`（`"running"|"needs_input"|"idle"|"exited"`）取值与 `CONTEXT.md` 的 **Activity** 语义不变；不改 `tui.state` wire 形状。
   - **TUI 生命周期显式相位（纯 TS 模块）**：
     - 抽出纯状态模块（登记于 ADR-0054）表达运行时生命周期相位，覆盖并取代散读的 `state` + `runtime?` + `runtimeStarted?` + `hookExited?` 组合，建议相位：`starting | running | exitPending | exited | removing`（若实现细分 `starting` 子步，仍须映射回同一对外 `state`）。
     - **对外映射固定且唯一**：`starting` / `running` / `exitPending`（tmux 与 runtime 仍在收尾的既有 ≤5s 宽限窗口）对外 `state` 映射按现有测试锁定为 `"running"` 或 `"exited"` 中的确定一种——本 ADR 规定：`exitPending` 对应 `onHookExit` 后的宽限期，对外仍映射为 `"exited"`（与现状 `stateOf`/`list()` 一致，不改用户看到的行状态），但**相位本身记录 runtime 是否尚未释放**；`exited` 为 runtime 已清理的退出态；`removing` 为删除/关闭中。映射表写进模块注释与单测。
     - **`list` 与 `attach` 同源判定**：`attach` 不再只查 `!rec.runtime` 而绕过 `state`；它与 `list` 读同一个生命周期相位判据。对 `exitPending`（对外已 `exited`）的处理统一为：**允许 attach 获取一次终屏快照/附着到最后画面，但不把它当作新活流会话重复注册常驻监听**——具体实现以“与既有退出相关测试（`manager`/`area-tui` 退出与重启测试）的用户可观察预期一致”为准收口，消除“列表说 exited 却能订阅到活跃流”的自相矛盾；若既有测试已明确锁定宽限期内 attach 行为，则保持该行为但在 `list`/状态帧上一致呈现，并在 ADR 映射注释写明。启动既有 7 天 prune 与 reconcile 决策表（`reconcile.ts`）不改。

3. **Daemon：统一命名空间 per-key 互斥锁与 `runtime.ts` 存活语义。**
   - **合并 `creating` / `deleting` / `inFlight` 为单一 keyed 互斥协调器**（纯 TS 模块，登记于 ADR-0054）：
     - 键强制命名空间前缀：`tui:<sessionId>` 用于 TUI 会话实例的 create/restart/close/delete/remove，`cli:<cliSessionId>` 仅用于显式按 CLI 会话 id 串行化的 resume/adopt 场景；**严禁同一互斥集合里混用裸 CLI id 与 TUI id**。
     - 同一 key 的操作在 Promise 串行链上依次执行，不同 key 之间不互相阻塞（不引入全局大锁卡住所有会话创建）。
     - `create` / `restart` / `closeSession` / `remove` 的状态变更与完成标志通过该协调器进入/退出，收敛 `restart` 中 10+ 个 `await` 点后手工 `goneNow` 墓碑补偿的散落判断（墓碑记录保留在显式相位/删除标记里，查询走统一 helper）。
   - **`runtime.ts` 改显式小相位状态机 + 管道故障不误判会话退出**：
     - 将 `closed` / `respawned` / `fifoRetried` 闭包布尔收敛为显式相位联合（如 `open | respawning | repairing | closing | closed`），**完整保留现有注入 seam**（`spawnPty`、`writeMaster`、`makeSource`、`schedule`、`hasSession`、`repairFifo`），使 `runtime.test.ts` 继续直接测试纯逻辑与注入交互。
     - **Attach PTY respawn 或 FIFO repair 达到重试上限时，先查 tmux pane 是否存活再决定是否 `markExited`**：若 tmux pane 与 Driver 进程仍存活，进入“输出通道降级/待重建”相位（保留或允许重新建立管道/FIFO 读取并触发客户端重 attach 拉快照），**不再直接调 `outputExited()` → `manager.markExited` 把会话行标成 `exited` 并清空全部监听器**；只有确认 tmux pane/Driver 真退出才进入 `exited`。修复不得杀 tmux、不得写 PTY 输入以外的进程状态（守不变量）。
   - **轮询单飞与 tmux 子进程兜底上限**：
     - 每会话 500ms `pollExit`（`manager.ts:1121-1123`）与 1s `transcriptPoll`（`manager.ts:886-897`）加 **per-record 在飞单飞守卫**：上一轮未 settle 时本轮直接跳过，不并发叠加 `inspect` / `discoverOnce` / `settleTurnIfCliIdle` / `checkTranscript`；记录关闭时清理对应定时器与在飞标记。
     - tmux 默认 `spawnRunner`（`tmux.ts:35-51`）增加**默认 5s timeout 与显式 `maxBuffer` 上限**：超时杀子进程并按既有 tmux 探测失败/降级分支返回，不让子进程或输出缓冲无限挂起；调用方已显式传入更严格 timeout 的保持不变。
     - `setSessionOptions`（`tmux.ts:144-147`）把 5 次串行 `tmux set` 子进程合并为**单次 `tmux` 调用设置全部目标 option**（用 tmux 多命令分隔 `;` 或一次 `set-option` 序列，参数数组传递、不经过 shell 拼接注入），option 键值与作用域完全等价；`ensureConfig` 文件未变时不重复多余 `tmux set`（保留首次/变更时写入）。

4. **Daemon：`manager.attach` 原子订阅替换（S1，懒 attach 的必需前置）。**
   - **问题机制**：`manager.attach` 在 `await screenSnapshot` 前执行 `runtime.attach`（把监听器加入 `runtime.listeners`）并读 `previous`，`await` 后才写 `rec.listeners.set(owner, ...)`；同一 `owner`（同一浏览器连接）两次 attach 交错时，后写者覆盖 `rec.listeners` 而不 `detach` 先到者加入 `runtime.listeners` 的监听器，造成永久孤儿监听器与双份 `terminal.output`。`held` 暂存数组在 snapshot await 期间无上限累积（上限值与触发动作由 ADR-0052 规定）。
   - **决定**：把一次 attach 拆成清晰的“**注册/占位 → 读快照 → 原子换绑提交**”流程，由 `tui-session/attach-subscriptions.ts`（登记于 ADR-0054）纯账本模块管理：
     - 以 `(owner, sessionId)`（即同一 WebSocket 连接对同一 TUI Session）为粒度建立单调递增 `attachSeq`；新 attach 一开始就使同 `(owner, sessionId)` 的旧 attach 失效（旧 attach 在 `await` 后醒来发现 seq 过期时**直接 `detach` 自己已注册的监听器并返回/拒绝，不写 `rec.listeners`**）。
     - 对 `runtime.listeners` 的加入、`rec.listeners` 的替换与前一个 `previous.detach()` 放在**同一个同步临界段**内完成（不在两者之间跨 `await`）：新 attach 提交时先摘除旧 `previous`（其底层 `runtime` 监听器同步移除），再登记新监听；任何异常/过期路径在 `finally` 里只清理属于本 seq 的资源。
     - 效果：**任意交错与并发 attach 下，同一 `owner` 在同一 runtime 上至多保留 1 个活跃监听器**；`tui.detach`、断连 `detachAll`、会话 `dropRuntime` 遍历 `rec.listeners` 都能 100% 清理所有监听器，不存在脱离账本的孤儿。
     - **协议不变**：不改 `tui.attach` 请求/回复字段（`tui.attach.result` 形状不变，其中 `terminalId` 仍按现有生成规则回传——实施时若同一连接快速重 attach 产生不同 `terminalId` 回复，客户端按 `attachSeq` 只接受最新一次 `tui.attach.result` 的既有机制继续生效，见 `terminal-view.svelte` 现有 `attachSeq` 守卫）。ADR-0052 的前端懒 attach 必须在本条落地（或与并发保护同批）后开启。
   - 按 ADR-0050 第 10 条先写回归测试：脚本化阻塞 `screenSnapshot` 注入延迟，制造 A→B、A→B→C、attach 与 `detach` 交错、attach 与断连 `close` 交错序列，断言最终 `runtime.listeners` 中该 owner 恰好 1 个（或 0 个）监听器、输出帧不重复、全部 detach 后监听数为 0（打 `user-visible` + 对应处 `regression`）。

5. **Web：终端 attach/replay 生命周期控制器（`terminal-session-controller`）。**
   - **来源**：`session-pane-tui.svelte:66-140`（`mode`/`reattachTick`/`wasExited`/`sawAttached` 两组伪状态机 `$effect` 边沿检测）与 `terminal-view.svelte:371-856`（近 490 行 untrack 闭包中 `fontReady`/`disposed`/`opened`/`wasHidden`/`settled`/`syncingGeometry`/`replaying`/`replaySeq` 等 14+ 局部布尔手工互锁）以及 `app-connection` 的 `status` / `connectionEpoch` / `tuiStates[id].attached` 多真相来源。
   - **决定**：在 `packages/web/src/terminal-session-controller.ts`（登记于 ADR-0054）实现纯 TS 控制器：
     - 显式相位联合（建议 `idle` / `attaching` / `replaying` / `live` / `backingOff` / `disposed`，实现可合并等价子态但须明确覆盖未连接、attach 在途、快照恢复中、已订阅实时输出、等待重试、已销毁），纯 transition 接收事件（`socketStatus`、`connectionEpoch` 变化、`enabled` 变化、`tuiState.attached`/`state` 变化、`attachResult`、`replayWritten`、`exited` 翻转、用户手动 retry、dispose 等），返回新相位与 effects（如 `sendAttach`、`resetTerminal`、`writeSnapshot`、`scheduleRetry`、`disposeTransport`）。
     - 内置单调 `attachSeq` / `replaySeq`（或复用现有计数语义收敛进控制器）：**迟到的 `tui.attach.result` 或过期 replay 写入回调一律丢弃**，不再靠多个组件各自记 seq；`exited→非exited`、`attached true→false`、`status`/`connectionEpoch` 变化统一翻译为显式事件进入同一个 transition，删除跨组件三层 tick 间接 bump 的隐式边沿机。
     - xterm 实例、`fit`、ResizeObserver、剪贴板/焦点守卫与 WS `client` 调用通过**适配器接口**注入，控制器本身无 DOM/xterm 依赖、可纯单测。支撑 ADR-0052 的隐藏保活（`visible` 变化不触发 detach/销毁，只作为事件影响可见副作用）与 `/tools` 懒 attach（首次可见事件触发 `sendAttach`）。
   - 前端测试只测控制器的公开事件 → 相位与 effects 序列（新模块新测试文件，`user-visible`），以及现有 `session-pane-tui` 组件测试保持用户可观察断言全绿（DOM/testid 不变）。

6. **Web：请求竞态守卫 `latestRequest` 统一接入无保护点。**
   - 在 `packages/web/src/latest-request.ts`（登记于 ADR-0054）实现纯 TS `latestRequest` 协调器：按 key 维护单调 `seq`（并配合 ADR-0053 的 `AbortSignal` 支持本地取消），暴露“开始一次请求返回守卫句柄（`isCurrent()` / `signal`）”与“仅当仍最新才执行 `apply`”。
   - **优先接入审计证实缺 seq 的写入点**：
     - `packages/web/src/editor-store.ts:223-256` 的 `refresh(key)`：所有 `fs.read`/`machine.read`/`fs.media` 返回后（**包括 `catch` 分支写 `error`**）都必须先过 per-key `seq` 守卫，慢到的旧响应不得覆盖新内容/mtime/状态（与同文件 `open` 已有的 `openSeq` 机制对齐）；
     - `packages/web-svelte/src/files/file-tree.svelte:167-173` 的 `list(dir)`：同一目录并发 `fs.list` 只让最新一次写回 `model`。
   - 与 `machine-fs` 行内已有 seq、`changes-panel` `diffSeq` 协同：本次不强制把所有组件已有且正确的 seq 改写成同一工具，只统一新触点和上述缺口（避免无收益改写）。与 ADR-0053 的 100ms `fs.changed` 合帧配合，确保合帧窗口内多次触发只应用最后一次结果。

7. **Web：`machine-fs` 加载状态收敛与 `machine-fs-search` 去双源状态。**
   - **`machine-fs-panel.svelte`（Tool view Filesystem 与机器文件面板）**：
     - **右列与父列独立游标**：`go()`（右列当前目录）与 `loadParent()`（左侧父级列表）使用**各自独立的请求 seq / 请求标识**（取代共享同一个 `listSeq` 在 `:241` 互相作废结果的写法），`refreshState` 触发的重拉分别只使自己类别的旧响应失效。
     - **静默刷新（keepLocation 名副其实）**：`refreshState({ keepLocation: true })` **不得把 `phase` 打回 `"loading"`**——已有 `entries`/`topPath` 处于可显示状态时保持 `phase === "ready"`，用独立的后台刷新标志（或仅工具栏局部刷新提示）原地更新目录数据，**不卸载目录双列 DOM 与 `<FileEditor>`、不丢目录滚动位置与 CodeMirror 视图**（现有 CodeMirror park/restore 保留但不再被无谓触发）；只有首次进入无数据或目录本身已不存在/权限失效（走既有 `unavailable`/`error`/`path_not_allowed` 分支）才离开 `ready`。
     - **隐藏 Side 面板降频（守 ADR-0050 不可见无感追平）**：`active` 变回 true 时若期间数据有失效（连接 `connectionEpoch` 变化或收到相关变更）则做一次静默 `keepLocation` 刷新；**隐藏 Side 面板在 `connectionEpoch` 变化时只记 dirty，不立即并发全量重拉**（现状 `machine-fs-panel.svelte:379-391` 所有访问过的隐藏 Side 都立刻重拉并全屏 loading）。回到可见后立即追平最新目录状态。
     - 测试：扩展 `machine-fs-panel.svelte.test.ts`，断言切走再切回与重连时目录 DOM 不消失（不出现整页 `phase === "loading"` 占位）、滚动位置保持、过期父列响应不覆盖新右列；用组件可观察 DOM 断言（`user-visible`），不断言内部 `listSeq` 数值。
   - **`machine-fs-search.svelte` 去 replace 双源状态**：
     - 让 `repl: ReplaceState`（`machine-fs-model.ts` 的纯 `ReplacePhase` 机芯）成为 replace 流程的**唯一状态来源**：删除平行的 `replaceBusy` 布尔与独立 `replaceError` 状态，busy 显示与重复提交拦截统一由 `repl.phase === "previewing" | "applying"` 派生，错误展示统一读 `repl.phase === "error"` 对应的 error 字段。
     - 消除 `$effect`（`machine-fs-search.svelte:141-152`）在预览/应用请求中途把 `repl.phase` 无条件退回 `"editing"` 的双源竞争：外部输入框 `draft` 编辑通过显式 `updateReplaceDraft` 事件进入模型（由纯模型自己的 key/phase stale 规则决定是否退回 `editing`），请求完成回调用 `startReplacePreview`/`completeReplacePreview`/`confirmReplace`/`completeReplaceApply` 自带 stale key 校验拒绝过期结果。
     - 优先扩展现有 `machine-fs-model.test.ts` 与对应搜索组件测试（`user-visible`）。

## 被拒绝的方案

- **引入 XState 等状态机框架**：新增运行时依赖与心智负担，仓库已有 `swipe.ts`、`workspace-layout.ts`、`machine-fs-model.ts` 证明纯 TS union + reducer 足够且更易单测。
- **只修 3 个点状 bug，保留 `TuiRecord` 35 字段袋与 `creating`/`deleting`/`inFlight` 三 Set 混键**：修完 `SubagentStop` 或 `attach` 一个点，下一处仍会新增基于不同字段组合的隐式分支；`inFlight` 键混用必须靠统一协调器根治。
- **把 `createTuiManager`（2,662 行闭包）整体拆成 `LifecycleStore` / `HookCoordinator` / `TranscriptService` 三大深模块**：远超本轮热点修复必要范围，横跨 reconcile、hook、prompt 投递、transcript 读取与持久化，回归面大；本 ADR 只做定点纯状态模块抽取与原地状态收敛。
- **改 `tui.state` 协议字段来暴露新的生命周期相位（如新增 `exit-pending` 枚举值）**：违反协议兼容边界（旧客户端不认识新枚举值），对外仍用既有 `"running"|"needs_input"|"idle"|"exited"`，显式相位只做内部状态组织。
- **把 `app-connection` / `app-panels` 等 17 个 shell slice 全面 reducer 化或重写 `app-panels` 开合合成机**：见 ADR-0054 被拒绝清单；本 ADR 前端状态机只收敛终端 attach 控制器、`latestRequest`、`machine-fs` 三处明确热点。

## 后果

- **协议与兼容性**：`tui.state`、`tui.attach`/`tui.attach.result`、`session.list` 的线上字段与取值不变；变化只在内部状态组织与并发时序正确性。对用户的可见改善是消除双份终端输出、消除“已退出却能订阅流”的错乱、消除 `machine-fs` 切 Side/重连全屏闪 loading 与滚动丢失、消除 replace 预览状态互相打架、消除旧读响应覆盖新文件内容。
- **行为时序变化（已在 ADR-0050 登记）**：`machine-fs` 隐藏 Side 面板改为回可见时补拉（用户切回时会立即追平）；`machine-fs` `keepLocation` 刷新保持旧内容原地更新（更贴近“保持当前位置刷新”的原意）。
- **测试成本**：`manager`/`runtime`/`state` 与 `terminal-session-controller` 需先补并发/状态序列保护网测试；部分直接断言“切 Transcript detach”“隐藏 tab 立即 attach”的测试时序预期按 ADR-0052 同步调整，但所有用户可观察恢复断言不弱化。既有 manager/sides/web-svelte 集成测试套件是主要回归托底，全部须绿。
- **落地顺序**：第 4 条（`manager.attach` 原子订阅替换）与第 2、3 条 Daemon 并发守卫属于 Phase 1；第 5～7 条前端抽取与收敛可在 Phase 2 与 ADR-0052 的挂载策略调整同批或紧随其落地，且第 4 条必须先于 ADR-0052 的 `/tools` 懒 attach 开启。

## 证据

- `TuiRecord` 与互斥集合：`packages/daemon/src/tui-session/manager.ts:84-159`（约 35 字段、25+ 可空）、`:385-392`（`creating`/`deleting`/`inFlight`）、`:385,387,392` 键使用与 `:1197-1198,1293`（`create` 以 `resumeSessionId` 入 `inFlight`）、`:2091,2094,2134-2138,2163,2184`（`remove`/`close`/`restart` 以 TUI `sessionId` 入键）、`:2158-2287`（`restart` 多 `await` 点 `goneNow` 补偿）、`:511-530`（`onHookExit` 设 `exited` 保留 runtime ≤5s）、`:1401-1402`（`markExited` 幂等条件）、`:1491-1492`（`attach` 只查 `!rec?.runtime`）、`:1028`（`list()` 行 `state`）、`:1036`（`tui.list`）。
- hook 状态与判据分裂：`packages/daemon/src/cli/adapter.ts:82-99`（`CliHookLive`、`CliHookState.live/activity/card/turn`）、`packages/daemon/src/tui-hooks/state.ts:91,106`（`Stop`/`idle_prompt` 清 `turn`）与 `:97-99`（`SubagentStop` 不清 `turn`）、`packages/daemon/src/tui-session/manager.ts:322-325`（`promptBlock` 看 `live`）、`:458,478`（idle 结算看 `turn`）；`tui.state` 帧形状 `manager.ts:303-312`、`packages/protocol/src/wire.ts:730`。
- attach 竞态与 `held`：`packages/daemon/src/tui-session/manager.ts:1451-1484,1500-1530,1532-1545`（`runtime.attach` 与 `rec.listeners` 跨 `await` 分两步、`held` 暂存无上限、`detachAll`）、`packages/daemon/src/server.ts:1564-1573`（`ws.on("message")` 不串行化异步 handler）、`packages/daemon/src/tui-session/runtime.ts:202`（ring fallback）与 `:89-105`（emit/监听器）。
- runtime 误标 `exited` 与轮询/tmux 开销：`packages/daemon/src/tui-session/runtime.ts:80-82,115-127,168-191,230-239`、`packages/daemon/src/tui-session/manager.ts:243,1087-1089,1121-1123,1426-1445`、`packages/daemon/src/tui-session/tmux.ts:35-51`（`spawnRunner` 无 timeout/maxBuffer）、`:144-161`（`setSessionOptions` 5 次串行 spawn、`ensureConfig` 重复 set）、`manager.ts:886-897`（1s `transcriptPoll` 无单飞）。
- Web 终端隐式状态与纯模块样板：`packages/web-svelte/src/tui-session/session-pane-tui.svelte:64-140,292-344`、`packages/web-svelte/src/lib/terminal-view.svelte:366-371,425-459,542-572,819-889`、正样板 `packages/web/src/swipe.ts:40-52`、`packages/web/src/workspace-layout.ts:20-50,331`、`packages/web/src/machine-fs-model.ts:92-105,517-670`（677 行测试 `machine-fs-model.test.ts`）、`packages/daemon/src/tui-session/reconcile.ts:42`。
- `latestRequest` 缺口：`packages/web/src/editor-store.ts:223-256`（`refresh` 无 seq、`catch` 直接写 `error`）对照 `:291`（`open` 有 `openSeq`）、`packages/web-svelte/src/files/file-tree.svelte:167-173`；正面 seq 样板 `packages/web-svelte/src/machine-fs/machine-fs-search.svelte:48,102-130`、`packages/web-svelte/src/git/changes-panel.svelte:325`。
- `machine-fs`：`packages/web-svelte/src/machine-fs/machine-fs-panel.svelte:93,106-135,194,196,200-218,241,255,281-284,379-391,714`、`packages/web-svelte/src/machine-fs/machine-fs-search.svelte:57-69,141-152,253,262,278`。
