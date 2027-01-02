# ADR-0053：渲染调度、接口响应与推送扇出收敛

- 状态：accepted（2027-01-02 盘问确认；已实现）
- 关联：总纲、≤100ms 微批窗口/禁止裸 TTL/不可见无感追平原则见 [ADR-0050](0050-runtime-performance-budgets.md)；终端生命周期控制器与 `latestRequest` 见 [ADR-0051](0051-state-machine-and-concurrency.md)；Transcript 数据窗口、`held` 与 `reset` 缓冲预算见 [ADR-0052](0052-memory-and-bounded-buffers.md)；Side 管道写背压数值见 ADR-0052 第 6 条；纯模块登记见 [ADR-0054](0054-hotspot-refactoring-and-structure-guardrails.md)；沿用 [ADR-0007](0007-bounded-buffers-backpressure.md)、[ADR-0048](0048-side-full-support-and-discovery.md)；[CONTEXT.md](../../CONTEXT.md)

## 背景

“渲染及接口响应”的慢与卡，在审计里很少是单一函数慢，而是**放大链**：一个源头事件（Hook Event、`fs.changed`、`session.list` 回复、Side `reply`）在广播、Promise 串行链、Svelte `$effect`、组件 `seq` 或全量重读之间被放大成数倍甚至数十倍的子进程、RPC 与 DOM 重挂。

已核实的主要放大链：
- **连接与请求生命周期**：`client.request` 默认无超时、断线全部挂 `ready` 重连后自动补发；`onDown` 先 `await` 一次 HTTP `rejectsToken()` 再发 `"reconnecting"`，弱网下形成 socket 已断但 `status` 仍为 `"connected"` 的僵尸窗口；HOME Terminal 更把 `status` 写死 `"connected"`，导致**断网时敲的命令在重连后灌进 shell 执行**。
- **文件订阅与磁盘刷新**：`fs.watch` 在 Daemon 是每连接全量替换（1s `watchFile` 轮询），前端 `editorSync`（无 cleanup）与 `WorkPanel` 各发子集互相清空；`fs.changed` 到前端完全无防抖，单文件就触发 `store.refresh`（无 seq）+ `gitNudge`（FileTree `git.diff`、Timeline `git.log`/`history.list`）+ `ChangesPanel` 的 `git.diff {fresh:true}`（绕过 Daemon 合并）。
- **列表与广播扇出**：`session.list` 每次 `applyList` 给所有行换新引用、重写 `tuiStates` 并令 tab/pane 反复 `.find`（O(T×L)）；`onSessionsChanged` 绕过已写好的合并函数、先拉 `side.list` 再拉列表；Daemon `tui.state` 因工具摘要变化每工具一帧向全部连接广播；`transcript.changed` 每 tick 让可见面板并发发 3 个请求。
- **主线程同步 I/O 与 Side 串行链**：Pi hook 在承诺无 fs 的同步路径里同步全量写 context 文件；Codex 每秒整份读 `session_index.jsonl`、全树 `readdirSync`、`zstdDecompressSync` 二分重试；`fs.write` 无大小上限全同步写盘；`git.diff` 逐字符 JS 数未跟踪文件换行；Side→浏览器每条 Router 的 `tail` Promise 串行链上 `await claimSession` 磁盘查找把后续 `terminal.output` 一并堵住；`sideCall` 默认无超时且 Hub→Side stdin 写无背压。

本 ADR 在不改 Routing class、不引入秒级 TTL 陈旧的前提下收敛这些放大链。

## 决定

1. **请求生命周期与断线语义（Q3 下已批准的行为时序调整，集中在此列明）。**
   - **断线不再默认挂 `ready` 重放**：`client.ts` `send`（`:334-340`）不再对默认请求执行 `await ready` 等待重连。socket 处于断开/非 open 状态时：
     - **终端输入与尺寸**（`terminal.input`、`machine.terminal.input`、`terminal.resize`、`machine.terminal.resize`）、**只读查询请求**与**默认写请求**一律**立即 reject `new Error("disconnected")`（保持现有断线错误标识 `"disconnected"`）**，不进入内存等待队列；
     - 唯一例外：调用点**显式传 `queueOffline: true`** 的写命令才允许挂 `ready` 在重连后补发。实施时逐点审查现有写调用，**默认一个都不加或只给明确幂等且用户预期“离线提交”的极少数操作加**（每个 `queueOffline: true` 调用点必须有注释说明幂等理由，并在 PR 中列出清单）；重连后不自动重放积压的只读请求，由各组件在 `status` 变回 `"connected"` / `connectionEpoch` 变化时已有的刷新逻辑统一拉最新数据。
     - 结果：断网期间在 HOME 终端或普通终端敲的字符绝不会在几分钟后网络恢复时突然灌进 shell 执行。
   - **立即堵僵尸状态窗口 + HOME 传真实状态**：
     - `client.ts` `onDown`（`:280-293`）**第一行同步调用 `opts.onStatus?.("reconnecting")`**（更新内部 `status` 并通知监听者），把 `rejectsToken()` HTTP 探测放到后台异步执行（探测结果后续按现有 unauthorized/鉴权逻辑再翻转，不阻塞状态翻牌）；
     - HOME Terminal 不再把 `status` 写死为 `STATUS_CONNECTED`（`home-terminal-panel.svelte:31,336`），改为传真实的 `app.conn.status`（保留它现有的 `machine-terminal-events` epoch 触发重 attach 机制，同时接受真实连接状态门控）。
   - **请求原语增强（全部 opt-in 或针对明确读请求，不改 wire 形状）**：`client.request` 增加可选参数：
     - `dedupeKey?: string`：同一 `dedupeKey` 且仍在途的请求复用同一个 Promise/reqId（后到调用直接订阅在途结果，不重复发帧），settle 后清除键；默认不传时行为就是当前自增 `reqId` 直发；
     - `signal?: AbortSignal`：仅做**本地取消**——未发出前拦截、已发出后忽略迟到回复并在本地 reject `AbortError`；**不向 Daemon 发送任何协议取消消息**（守协议不变）；调用方组件 effect cleanup 可接入取消；
     - **关键交互读请求默认 15s 超时**：给 `tui.attach`、`tui.transcript`、`tui.transcriptPrompts`、`tui.context`、`machine.*`（读类）、`git.*`（读类）、`work.list`、`databases.list` 等交互读请求补上默认 `timeoutMs: 15000`（可通过统一默认表或调用点常量配置，**数值型预算参数可调**）。超时走 `client.ts` 既有超时 reject 路径，进入组件**已有的 `error` 分支显示错误与 Retry**，不再无限 `loading` 转圈；保留现有已显式传入 `timeoutMs` 的调用（如 `fs.search` 10s、`fs.grep` 15s、`fs.replace` 30s）不被覆盖。
   - **输入切片顺序链式发送（消除 reply 风暴切碎 drain）**：`inputParts` 切片（`session-pane-tui.svelte:178`、`terminal-panel-terminal-view.svelte:34`、`home-terminal-panel-terminal-view.svelte:82`）由“循环并发 `client.request` 不等待前一个”改为**顺序链式发送**（或一次合并后按序 pipeline 但严格串行发出/确认）——**严格保持字节顺序与每片边界语义**，避免乱序写入风险；同时消除 N 个并发 `reply` 穿插使 `client.ts` `drain` 每次遇 `reply` 就 `break`（`:223-225`）切碎成 N 个 macrotask 的现象。
     - 实施注意：顺序链式发送指**通过串行 Promise 链依次调用 `client.request`（前一片 settle 后再发下一片）**，严格保持字节顺序与既有 64 KiB 单帧切片规则；这样同一批切片之间不再并发挂起 N 个 `client.request`、不再产生 N 个 reply 穿插令 `drain` 反复 `break`。既有 `input_backlog` 错误处理保留（按现有重试/提示路径处理，不因重试打乱后续字节顺序——某片失败时停止本批后续切片发送并走既有错误提示，避免半截字节后继续写错位置）。补单测模拟多片输入与慢 reply，断言实际发出的分片字节拼接严格等于原文且顺序不乱（`user-visible`）。
   - **resize 与 fit 前端节流补齐**：Shell Terminal 与 HOME Terminal 的 resize（`terminal-panel-terminal-view.svelte:71`、`home-terminal-panel-terminal-view.svelte:84`）统一复用 `createResizeThrottle`（**50ms**，与 TUI `session-pane-tui.svelte:235-246` 及 ADR-0007 对齐，切隐藏/卸载 cancel，恢复可见时 flush 最新尺寸）；三种终端的 `fit.fit()` 调用通过 `requestAnimationFrame` 合并到下一帧最多一次（尺寸只取 rAF 执行时的最新值）。
   - **修复 `client.ts` HOME 监听双注册**：`client.ts:86` 在 `connect()` 把 `opts.onMachineTerminal` 加进 `machineTerminalListeners`，而 `client.onMachineTerminal`（`:171,395-397`）也加同一个 Set，导致同时走两条订阅路径的组件（`home-terminal-panel-terminal-view.svelte:42-43` 等）每帧执行两次回调、靠 `WeakSet` 去重。统一 `machineTerminalListeners` 的注册来源（只保留一条总线，调用方只通过 `onMachineTerminal` 订阅或只通过 `opts` 回调分发一次），删除组件里的 `WeakSet` 去重兜底，保证每个订阅回调对一条 `machine.terminal.output` **恰好执行一次**。

2. **文件 watch 仲裁与 `fs.changed` 合帧（`fs-watch` 注册中心，纯前端、协议不变）。**
   - **单一 `fs-watch` 注册中心**（`packages/web/src/fs-watch-registry.ts`，登记于 ADR-0054）：
     - 所有订阅方（`editorSync`、`WorkPanel` 及后续其他需要 watch 的模块）调用 `subscribe(key, getPaths)` 声明自己关注的 path 集合（带 `side` 归属信息），由注册中心维护 **key → path 集合**的引用关系，计算并集 diff 后统一发送 `fs.watch`；外部不再有任何模块直接 `client.request({ type: "fs.watch", ... })`。
     - **完整生命周期 cleanup**：`editorSync` 的 `$effect`（`editor-store.svelte.ts:55-81`）补上 `return cleanup` 注销订阅（修复进 `/tools` 卸载 `EditorSyncHost` 不退订的悬挂 watch）；`WorkPanel` 在不可见/卸载/`cwd` 或 Side 变化时注销对应 key（`work-panel.svelte:348-358`）；当注册中心订阅者清空（并集为空）时向对应目标发送 `fs.watch { paths: [] }` 清掉 Daemon `watched`（`area-files.ts:482-487` 全量替换语义下空数组即全部 unwatch）。
     - `WorkPanel` 只在**算出的 path 集合内容真正变化**时更新注册中心（用内容相等比较，而不是每次 `work.list` 返回新 `result` 引用就重发）；`editorSync` 同理按序列化后的排序 path 键判等，消除无变化重发。
   - **watch path 硬上限（≤200）与优先级——绝不 watch 全量 git 变更文件**：
     - 注册中心对**每个 `(连接, side)` 目标**维护 **≤200 个 path** 的硬上限（数值型参数可配），超限时按优先级保留：**打开的编辑器文件（用户正在编辑，防覆盖/冲突最重要）> 当前聚焦/可见文件（如当前选中的 diff 文件）> 活跃 `.scratch` 文件**；超出部分不发送 watch，并在注册中心内部记录 `droppedCount`（仅数值诊断）。
     - **明确禁止把 git status 的全部变更文件（包络内可达 2,000 个）放进 `fs.watch`**：Daemon `area-files.ts:40,513` 对 `watched` 中**每个 path 每 1s 做一次 `watchFile` stat 轮询**，watch 数千文件会把 Daemon 拖入每秒数千次 `statSync`。
     - 清理 `app-panels.svelte.ts:187` 恒为空的 `changedPaths` 假管道（不再把它当 watch 来源透传）与 `changes-panel.svelte:4` 的过时注释（改为如实写明 Changes 的刷新触发源）。`ChangesPanel` 的外部改动感知采用**“面板可见时的合帧刷新 + 窗口 focus / 自身操作（commit/rollback 等）后刷新 + 编辑器打开文件的 `fs.changed` 通知（在 ≤200 预算内）”**，不为追求全量实时 stat 而放大 Daemon 轮询（把这一取舍写进 `ChangesPanel` 注释与测试说明）。
   - **显式携带 `side` 分组发送（避开无 `side` 的全局 `fanOut` 无超时陷阱）**：
     - `fs.watch` 在 `side-routes.ts:91` 的 **Routing class 保持 `fanOut` 不改**（守 Q12）；Hub 对该类型的处理是“带 `side` 走单目标 `forward`，不带 `side` 时按 `pathSide` 分组 `Promise.all` 且无 `sideCall` 超时”（`sides.ts:2414-2421`）。
     - 因此注册中心按目标 `side` **分开发送并显式携带 `side` 字段**：Hub 本机显式发 `side: "local"`（本机路由识别 `"local"`/`local`，按现有 `side-routes`/本机 `fs.watch` 兼容行为——实施时核对 `sides.ts` 对本机 `"local"` 与省略 `side` 的处理分支，若本机 `"local"` 会走 `fanOut` 分组则本机发不带 `side` 的本地路径但确保不混入 Side path，保证每组内只有确定归属的单一目标，避免多 Side `Promise.all` 拖死），Side 路径发 `side: <sideId>`（走单目标 `forward`，同时应用第 6 条的转发超时兜底）。**核心验收**：任一远端 Side 卡住不回包，不影响 Hub 本机或其他 Side 的 `fs.watch` 生效。
     - 仅对确实无法判定 `side` 归属的少量旧兜底 path 才走无 `side` 发送，并给该请求设置**5s `timeoutMs`**，超时忽略不阻塞后续更新。Hub 侧对兜底 `fanOut` 分支的超时与部分失败隔离见第 6 条。
   - **`fs.changed` 接收端 100ms 合帧与刷新合并**：
     - 在前端统一分发 `fs.changed` 的入口加一个**100ms 微批窗口**（符合 ADR-0050 ≤100ms 规则）：窗口内收集变更 path 集合，窗口末一次性把去重后的 path 集合分发给订阅者（`editorSync`、`ChangesPanel` 等）——失效语义不变，只是合并突发多文件事件。
     - `editorSync` 收到合批后的 paths：只对受影响 key 调一次 `store.refresh(key)`（在途同 key 只保留最新一次，迟到响应由 ADR-0051 的 `latestRequest`/per-key seq 丢弃），`gitNudge` 在一个窗口内最多递增一次（连带 FileTree marks 与 Timeline 刷新也随之最多每窗口一次，不再一帧 20 个文件触发 20 波 `git.diff`/`git.log`）。
     - `ChangesPanel` 的 `git.diff` 请求（`changes-panel.svelte:319-358`）在合批窗口内合并为**一次**刷新；**去掉“token 一变就强制 `fresh: true`”的风暴源**——正常外部变更窗口用常规 `git.diff` 读取（Daemon `shareRead` 在飞合并与自身缓存照常生效），仅在用户显式点 Refresh 或完成本地写操作后保留一次显式 `fresh` 刷新；同窗口内 Timeline `git.log` / `history.list`（`timeline-panel.svelte:98-115`）同样只触发一次。
     - 测试：fake timers 下模拟 1s 内 50 个文件 `fs.changed` 突发，断言窗口内编辑器 refresh、git 请求次数被合并到有界次数且最终 DOM 显示最新磁盘内容（`user-visible`），并验证 `store.refresh` 慢旧响应不覆盖新响应。

3. **渲染与写入调度（终端 resize/fit 服务端合并、不攒批延迟小输出）。**
   - **服务端 `runtime.resize` 50ms trailing 合并**：`packages/daemon/src/tui-session/runtime.ts:213-220` 在收到连续 resize 时用 **50ms trailing 定时器**合并：窗口内只记录最新 `{ cols, rows }`，窗口结束（或新的不同调用方需立即读取时）只执行**一次** `pty.resize` 与一次 `terminal.geometry` 扇出。窗口内**永远应用最后一次尺寸**，满足“Terminal size 只有一个来源（ATTACH PTY 的最新尺寸胜出）”不变量；会话关闭/销毁时清理挂起的 resize 定时器并 flush 或取消（取消时确保 tmux 最终尺寸不丢——销毁路径可直接执行最后一次 resize 后清理）。输入 `write` 路径完全不经过该节流器。
   - **前端 `fit.fit()` 合 rAF** 见第 1 条；Shell/HOME resize 50ms 节流见第 1 条。
   - **不做 256 KiB 定时攒批合并**：保持 TUI `emit` 对小输出立即发帧（只保留 ≤192 KiB 原始切分上限），不为减少 `terminal.output` 帧数引入 16–50ms 固定延迟。若 Phase 0 旅程 (a)/(b) 实测证明每帧 `JSON.stringify` CPU 是瓶颈，只评估**零等待的同 tick 合并**（同一同步执行栈内已生成的多块一次拼接后发送，不引入任何等待定时器），未经实测不预先加合批队列。

4. **Transcript 刷新时机（可见合并三请求，隐藏只记 dirty 补拉，零协议改动）。**
   - **可见 Transcript 的 ≤100ms 刷新合并（不碰 `wire.ts`）**：
     - 现状 `session-pane-tui-transcript.svelte:51-58` 每收到一次 `tick`（`transcript.changed` 触发递增）立即并发发 `tui.transcript`（默认 100 条）+ `tui.transcriptPrompts`，同时 `session-pane-tui.svelte:83-100` 的 `tui.context` `$effect` 无防抖跟随更新并发拉取。
     - 改为：可见面板对 `transcript.changed`/`tick` 变化进入 **≤100ms 微批窗口**（建议 100ms 对齐统一常量），窗口内多次 tick 只触发**一轮**拉取；`tui.transcript` 与 `tui.transcriptPrompts` 在该轮内并发去重发送（同参数在途复用、只应用最新一轮结果），`tui.context` 也纳入同一合并窗口触发（同一 session 窗口内最多一次），不再每次工具摘要变化立即单独并发三请求。
     - **明确不加可选 `contextUsage` 到 `tui.transcript`**（审计备选方案曾提议给 Claude 响应补可选 `contextUsage`）：为严守 Q12“默认零协议变更”和避免改 `wire.ts` 触发全量测试，本轮只靠 ≤100ms 合并降低请求频率，`tui.context` 仍走原消息。
   - **隐藏 Transcript 面板只记 dirty（不可见无感追平）**：当 Session tab 不可见（切到别的 Session tab、Split view 另一格不可见或视图隐藏）时，`transcriptTicks` 照常更新（记录最新 tick 游标即可），但面板 `$effect` **不发起 `tui.transcript`/`tui.transcriptPrompts` 请求、不做 `merge`/`timeline` 重建**，只把内部 `dirty` 标为 true；当 `visible` 重新变为 true 时**立即触发一次合并后的补拉**，并正常滚动保持策略（用户停留在底部则吸底，停留在上方锚点则保持锚点，沿用现有虚拟列表滚动语义）。
   - **External terminal conversation 3s 轮询随 pane 可见性暂停**：`session-pane-tui-transcript.svelte:61-70` 的 `setInterval(3s)` 除了检查 `document.visibilityState === "visible"`，还要检查**当前 pane 是否可见**；不可见时暂停发请求，恢复可见时**立即执行一次 `load` + `loadPrompts`** 并重启 3s 周期（清旧 interval 防多计时器叠加，cleanup 完整）。

5. **主线程同步 I/O、CPU 与落盘热点治理（Daemon，含明确列出的边界微调）。**
   - **Pi context store 移出同步 Hook 路径（恢复“同步无 fs”契约 + 强化 Hooks 不阻塞不变量）**：
     - `packages/daemon/src/cli/pi.ts:609-610` 在 `hooks.parse` 里调用 `contextStore.set`（进而 `pi-context-store.ts:63-80` 同步 `mkdirSync`/`writeFileSync`/`chmodSync`/`renameSync` 全量重写最多 200 条记录的文件）。
     - 改为：`set` 同步只更新内存 Map 并**安排一次 500ms 防抖异步原子写**（用 `fs.promises` 写同目录临时文件 + 异步 `rename` + `chmod 0o600` 保留权限语义，多个 set 在窗口内合并为一次落盘）；**Daemon 优雅停机（SIGTERM/SIGINT 关闭流程）时强制 flush 一次再退出**。
     - **已接受的崩溃窗口**：若进程在 500ms 防抖窗口内被 `SIGKILL` 强杀，最多丢失最近 500ms 的 Pi context usage 旁路显示缓存；下次 Hook Event 到达会立即用新值覆盖恢复，不影响会话、输入或 Transcript（Hooks 尽力而为旁路定位）。
   - **Codex 标题、路径定位、`zstd` 与 holder 探测去同步重活**：
     - `indexTitles()`（`cli/codex.ts:395-400`）改为先 `stat`（`mtimeMs` + `size`）比对缓存指纹，**文件未变直接返回内存 Map 不 `readFileSync`**（不再常驻 `raw` 原文，见 ADR-0052 第 5 条）；`manager` 的 `checkTranscript`（`manager.ts:836-845`）改为只在 `(transcript stamp, index mtimeMs/size)` 联合指纹变化时才调用 `reader.title()`（联合指纹保证 `session_index.jsonl` 标题变化即使 transcript 未变也能被发现）。
     - `locate` / `transcript.file`（`cli/codex.ts:239-257,289-318,761`）对已知 `cliSessionId` 缓存已解析出的 rollout 文件路径（命中时先 `exists`/轻量校验，失效再重扫），避免每次 `session.list` / `checkTranscript` 递归 `readdirSync` 全部 `$CODEX_HOME/sessions/YYYY/MM/DD`；对未找到的 `cliSessionId` 做 **5s 负缓存退避**（5s 内不重复全树扫描）。写明代价：某 Codex 会话**尚未定位到** rollout 文件时，磁盘新出现的对应文件最晚在负缓存到期（≤5s）后被发现（已定位到路径的会话不受任何影响）；`manager` 无 `transcriptPath` 时的 1s 轮询受负缓存保护不会每秒扫盘。
     - `.jsonl.zst` 的 `readRolloutPrefix`（`codex-jsonl.ts`）不再用 `zstdDecompressSync` 整段解压 + 超限时二分重试，改为**有界同步按块解压（bounded synchronous-per-block decompression）**：先扫描 zstd 帧/块头（正确处理 Node 22/24 下的拼接帧与 skippable 帧），只取覆盖 prefix 字节上限所需的完整前导块，用 `maxOutputLength` 限制单次解压输出并在达到上限后停止，不再整份同步解压大 rollout；`.zst` 正文行仍走异步流式 `streamRolloutJsonl`（逐帧流式、带解压字节与单行硬上限）。`.zst` 正文 `buildEntry` 全量重建逻辑本身不在本轮重写为线性增量（风险大）。
       - **偏差与理由**：未把 prefix 路径改为真异步流式解压。`readRolloutPrefix` 的调用链（`firstLine`/`parseMeta`/`firstUserMessage`/`metaOf`/`locate`/`rollouts`/`listInfos`/`transcriptStamp`）是同步的 Codex 元数据与定位路径，`CodexFs` 接口与 adapter 缓存均按同步调用组织；改成异步会扩散到这些接口与所有调用方的状态/缓存失效路径，回归面远大于收益。当前按块有界同步方案已把同步解压峰值限制在 prefix 上限 + 单块余量内，且由 `codex-jsonl.test.ts` 锁定精确字节截断、拼接帧与损坏数据降级行为；**不得退回整份同步解压**。prefix 路径的进一步异步化登记为后续候选（若实测证明大 rollout 目录的 metadata 读取成为主线程长任务）。
     - Codex holder `defaultHolders` 回退分支（`cli/codex.ts:551,566-595`）把对每个 lock 文件 `statSync` + **`spawnSync("flock")`** 改为**异步 `execFile`（带超时与并发上限）批量探测 + 短期结果合并缓存**（一次 `listNow`/`driftTick` 内共享同一 Promise，不重复并发探测），消除主线程同步 spawn 子进程；`/proc/locks` 可读分支（`:524-533`）在一次调用内只读一次并避免无界 `matchAll` 重复正则扫描（预编译或简化行匹配）。
   - **Claude 增量 `appendSync` 时间片让出**：`packages/daemon/src/tui-hooks/timeline.ts:304,384-444,494` 目前在一个不让出的同步 `while` 循环里逐行 `parseJsonlLine` + `feedLinearRow` + `compactMedia`（≤1 MiB append）。改为按 **≤8ms 时间片**处理，片间通过 `setImmediate`（或注入调度器）让出后继续；**严格保持行序、offset 记录与解析产物逐字节不变**（per-file Promise 锁 `timeline.ts:537-548` 已有，外部 `load` Promise 仍在全部行处理完后 resolve），使外部请求与终端输出处理能在分片间隙进入事件循环。
   - **`fs.upload` 先估长再解码 + 异步写（阈值不变）**：`area-sessions.ts:66-67` 在 `Buffer.from(msg.data, "base64")` 之前先检查 `msg.data.length` 上界（`Math.floor(len * 3 / 4)` 超过 `MAX_UPLOAD_BYTES`（20 MiB，允许少量 padding 误差用精确长度公式判断）时直接 `fail("too_large", ...)`，**20 MiB 阈值与 `too_large` 错误码完全不变**），不再为超限请求先付整帧 base64 解码；合法上传的落盘由 `writeFileSync` 改为异步写（`uploads.ts:70-75` 改为 `fs.promises.writeFile` 并保留原路径/权限/临时目录安全校验）。
   - **`fs.write` 异步写 + 32 MiB 上限（新增拒绝边界，已批准）**：`area-files.ts:403-409` 目前不查大小上限且全同步写（同步 `openChecked`/`fstatSync` + `localHistory.before` + `ftruncateSync` + `writeSync` 循环）。
     - 改为**异步文件描述符写流程**：保留 `writeChecked`/`openChecked` 的 fd/路径安全检查与防符号链接竞争语义，但用异步 `fs.promises.open` / handle `stat` / handle `write` / handle `truncate` / `close`（必要时用临时文件 + 原子 rename 若原实现依赖原地 fd 写则保持原地 fd 异步写以保留 inode/hardlink 语义——以不破坏现有 `writeChecked` 测试断言的实现为准），`localHistory.before` 的备份读也改异步，消除主线程同步磁盘阻塞。
     - 新增 `fs.write` 内容大小上限：**32 MiB**（UTF-8 字节数，数值常量 `FS_WRITE_MAX_BYTES` 可配），超过返回**既有 `too_large`**（`r.fail("too_large", ...)`），并更新 `wire.ts` 中 `fs.write` 上方注释（只更新该注释与错误说明，不改类型结构）。理由与边界：`fs.read` 本来就限制 2 MiB（`MAX_FILE_BYTES`），正常编辑器能打开的文件远低于 32 MiB；此上限只拦截直接发超大 WS 帧的异常/脚本写入，避免几十 MiB 同步/缓冲写盘拖垮 Daemon。**ADR-0050 已登记这是对外的边界微调，`wire.ts` 该注释修改与 ADR-0052 的 `reset` 字段同批落地，合并计算一次 `wire.ts` 触发的全量测试成本**（若 `reset` 批次未同批，则接受各自修改触发的一次重跑，并在 ADR 后果记录——最优执行：把 `wire.ts` 所有批准改动合并到同一次提交以只触发一次全量测试）。
   - **列表装配与 git 主线程后处理记忆化/去重（不加裸 TTL）**：
     - `missingInRoots`（`server.ts`）在每轮 `listNow` 内用 Map 记忆化路径判定结果（同一路径及祖先判定在一轮列表装配里只 `existsSync` 一次）；`worktreesOf`/`worktreeStamp`（`server.ts`）与 `tui.list()` 的 `existsSync`（`manager.ts`）按输入文件指纹（目录/`HEAD` mtime 或事件失效标记）缓存——**事件失效，不设 TTL 陈旧**。
     - **本地会话快照共享的实际范围**：`claimSideList`（§6）通过 `localSessionIds` → `sessionIds()` 在每次 Side `session.list` 取一次本地会话 ID 快照（一次 `tui.list()` + 共享的 `transcripts()` 扫描），以 O(1) 过滤本地优先/contested，并配合 §6 的有界并发认领；`isLocalSession` 每次调用取一次 `tui.list()` 后按 adapter 异步查 `transcript.find`（`transcript.find` 的异步行为不变）；`syncRunning` 每次事件回调取一次 `tui.list()`。其余 `server.ts` 的 `tui.list()` 均是一次独立事件/请求内的同步内存行读取（行内 `transcriptExists` 已有事件失效缓存），**不引入跨事件/跨 tick 的全局 `tui.list()` 快照**。
       - **偏差与理由**：没有实现“每轮 tick 开头取一次 `tui.list()` 快照供所有检查共享”。`tui.list()` 是小型同步内存行组装（不是磁盘热点）；若用 `setImmediate` 重置的全局 tick 快照，在同一 turn 内发生同步/微任务会话删除或状态变更后会让后续检查读到陈旧行，违反“不加 TTL/事件失效新鲜度”的约束；真正昂贵的每行 `transcript.find` 磁盘扫描已由 `claimSideList` 的单次本地快照 + 有界并发消除，其余路径按请求/事件调用一次。因此 ADR 将该项收窄为上述已实现范围，不保留未实现的全局 tick 快照承诺。
     - `git.diff` 未跟踪文件换行计数（`git.ts:1675-1691,1799-1803`）把 `for (const c of t)` 逐码点 JS 迭代改为在 Buffer/字符串上用 `indexOf("\n", pos)` 跳扫计数（结果与统计行数语义完全一致——保持对末尾无换行文件的原有计数规则），并在 1,000 个文件处理过程中按批次（如每 100 个文件）`setImmediate` 让出，16 并发 I/O 不变但消除主线程长同步循环。`git status` 的 `refsStamp` 遍历（`git.ts:267-299`）改异步 `fs.promises` + 限流遍历（上限 `MAX_STAMP_DIRS` 不变），**不放宽失效判定的准确性**（`git.log` 与 `git.status` 的 `refsStamp` 结果在同一 tick 内共享一次，不重复算两次）。git 子进程 `limiter(4)` 与 worker `execFile`（`git-runner.ts`）保留。
     - **不动 `git-write.ts` 写命令的进程调用与锁/并发结构**（不塞进 `gitSlot` 以免引入写锁死或互相阻塞）；`git.rollbackHunk` 的同步写与 `git.ts` worktree `info/exclude` 的 `appendFileSync` 仅在没有读路径证据时不强求重写（`rollbackHunk` 是用户显式低频写操作且 ≤2 MiB），聚焦高频读路径。

   - **registry `commit()` 微批合并落盘（结构操作强刷，崩溃窗口已批准）**：
     - 现状 `manager.ts:1044-1051` → `json-file.ts:54-84` 每次 `commit()` 都全量 `JSON.stringify` + 同步写临时文件 + `renameSync`。
     - 改为：`tui-sessions` 注册表的 `commit()` 区分两类——
       - **结构性生命周期操作**（新建会话记录创建、close/delete/remove/restart 完成、启动迁移/claim 归属变更）：**在操作 resolve 前强制同步/原子 flush 落盘**，保证操作返回即持久化（对齐生命周期语义）；
       - **非关键高频元数据变更**（hook `adopt`/`titleReset` 标题更新、`previousCliSessionIds` 追加、`transcriptStamp`/`transcriptActivity` 等派生元数据）：合并到 **≤100ms 微批窗口**一次序列化 + 原子 `rename` 落盘（沿用 `json-file.ts` 的临时文件 + rename 原子机制，写盘本身改异步且串行化避免并发 rename 乱序——后一次落盘必须等前一次写完再写最新快照，杜绝旧快照晚 rename 覆盖新快照）。优雅停机与结构性操作前 flush 挂起队列。
     - **已接受的崩溃窗口**：非关键元数据写入后 ≤100ms 内进程被 `SIGKILL` 强杀，最多回退这一窗口内的标题/活动时间等元数据（重启 reconcile 与后续 Hook Event 会恢复；结构性会话记录操作因强刷不受影响）。
   - **仍保留的同步 I/O（复核后接受或明确不在本轮）**：
     - `git.ts` worktree `info/exclude` 的 `appendFileSync`、`git-write.ts` 写命令、`rollbackHunk` 同步写：用户显式低频写操作（`rollbackHunk` ≤2 MiB），ADR 明确不动 `git-write.ts` 的进程/并发结构；不做无关重写。
     - `json-file.ts` 结构性 `change()` 的 `writeFileSync` + `renameSync`：生命周期/结构操作要求在返回前同步强刷（与上文 registry `commit()` 的“结构强刷、非关键 ≤100ms 合并异步落盘”一致），不是热路径。
     - `pi-context-store.ts` 启动时 `readFileSync`：Daemon 启动一次性加载，运行期 hook 写入已是 500ms 防抖异步原子写（见上文 Pi context store）。
     - `cli/codex.ts` `rolloutFiles()` 的全树 `readdirSync` + 每文件 `statSync`（`metaCache` 只避免重复解析 header，`transcriptStamp`/`listInfos`/`patchTranscripts` 仍会调用 `rollouts()`）与 `infoOf` 每次调用 `firstUserMessage` 同步读 prefix：本轮复核后保留现状（`locate` 正/负缓存与 `indexTitles` 指纹缓存已覆盖高频重复路径，Codex rollout 目录在规模包络内有限）；登记为后续热点候选——若大 rollout 目录实测出现主线程长任务，再补目录指纹缓存或 `infoOf` prefix 指纹缓存，本轮不做未测优化。
     - `server.ts` `statFp`/`worktreeStamp` 的 `statSync`/`readFileSync`/`readdirSync`：指纹缓存本身的同步成本（每次列表对每个 project 少量 stat），是事件失效缓存正确性的一部分，接受。
     - `tui-hooks/timeline.ts`、`codex-transcript.ts` 的 `statSync`，以及 `area-files.ts`/`server.ts` 在主题 CSS、artifact/media 预览、上传目录等请求路径上的 `fstatSync`/`lstatSync`/`statSync`/`readFileSync`：不在 §5 清单内、按请求低频或安全检查需要（fd/路径校验），本轮不扩面改动，登记为已知边界。
     - `sides.ts` 的 `claimSession`/`isLocalSession` 慢路径仍可能在缓存未命中或 contested/未知 session 时触发 `tui.list()` + 磁盘 `transcript.find`：§6 的 `terminal.output` 快路径已与慢认领解耦，`claimSideList` 已用本地快照 + 有界并发；其余慢路径只在归属未建立时发生，属设计接受范围。
   - **未纳入本轮的次要缓存（只登记，不改代码）**：审计另记录了 `git.ts` `lastStatus` Map、`server.ts` `worktreeLists`/`originKeys`/`lastScans` 与 `cli/codex.ts` `pendingImages` 等次要缓存的驻留情况；它们不在本轮已批准的热点清单内，**本轮不改这些代码**，仅在此登记为后续观察项，避免借本轮顺手扩大改动面。

6. **Side 转发可靠性、背压、`tail` 保序解阻塞与保活（拓扑不变）。**
   - **`sideCall` 分级默认超时（不改 Routing class、不改 `SIDE_SCHEMA`）**：
     - `sides.ts:1981,1995,1998` 目前 `sideCall` / `call` 默认 `timeoutMs: undefined`，`session.list`（`:2489`）、`databases.*`（`:2005`）、`fs.watch` 转发（`:2414,2416-2421`）、`push.focus`（`:2403`）都不传超时，导致 `pending`/`own`/`forwarded` 在活管道内永久滞留。
     - 设定分级默认超时（显式传了 `timeoutMs` 的调用**永远优先用显式值**，不被默认值覆盖）：

       | 类别 | 例子 | 默认超时 |
       |---|---|---|
       | 只读查询与面板交互读 | `session.list`（转发）、`fs.list`/`fs.read`、`git.*` 读类、`databases.list`/`databases.connection` 查询、`tui.transcript`/`tui.transcriptPrompts`/`tui.context` | **12s** |
       | 常规写操作（无显式 timeout） | 文件/git 写、rename 等转发写 | **60s** |
       | 终端交互输入/resize 与控制类快消息 | `terminal.input`/`resize`（经管道转发）、`tui.state` 类无回复控制（fire-and-forget 不入账本） | 输入类不入 `forwarded` 等待账本则无需超时；若需回执则 **15s** |
       | 启动/安装/更新/大文件传输等已有长流程 | `side.start`/`side.install`/`side.updateRemote`、`machine.copy` 跨 Side 复制等 | **保留现有显式 timeout/进度机制不动**（无现有超时的长流程单独在实现清单核对后设明确上限，不套 12s） |

     - **只读 12s < 浏览器 15s**：Side 超时先于浏览器本地 15s 超时触发，让 Hub 主动回 `error` 清理双方账本，浏览器拿到明确失败而不是干等本地超时。
     - **超时/断连时给等待方回 `error` 清理账本（错误码精确规则）**：
       - Hub Router 清理 `forwarded`（`sides.ts:1812,1887,2166`）与 `sideCall` 清理 `pending`/`own` 时，对**每个因超时或被断开而放弃的浏览器请求 `reqId`，必须向对应浏览器连接发送 `{ type: "error", reqId, code, message }`**（`wire.ts:752` 已有形状），使其从浏览器 `client.pending` 中正常 settle 移除，不再残留到 socket 断开。
       - **`code` 选择严格复用现有码，不新造 code**：
         - **在线但单次请求超时（Side 仍连在 `conns` 且未判离线）**：用既有 **`"internal_error"`**，`message` 为简短超时说明（如 `side request timed out: <type>`，不含内部敏感路径以外的秘密）。**严禁用 `"side_not_ready"` 表示在线 Side 单次超时**——前端 `app-connection.svelte.ts:376` 收到 `side_not_ready` 会把非 local 的 Side 节点标为离线（触发离线遮罩逻辑），一次慢查询不能把整台机器弄“离线”。
         - **管道确实断开 / Side 不在 `conns`（真离线或未就绪）**：沿用现有语义回 **`"side_not_ready"`**（未知 `side` 仍回 `"unknown_side"`），与 ADR-0048 一致。
     - `fs.watch` 无 `side` 兜底 `fanOut` 分支（`sides.ts:2416-2421`）把 `Promise.all` 改为**各分支独立超时（只读/订阅类 12s）+ 部分失败隔离**：单个 Side 超时/失败只把该分支记为失败，不影响其他 Side 分支完成 watch；回复沿用 `fs.watch` 现有回复结构（`watching` 集合按成功分支汇总或按现有错误形状返回——实施时对齐现有 `fs.watch` 调用方对返回结构的解析，**不改回复类型**）。
     - **Router `tail` 链慢 `reply`/`claim` 不再永久阻塞后续消息**：即使 `tail` 上某个环节抛错也必须 `.catch` 兜底继续 `tail`（若现状已有 catch 则保留并测试覆盖），超时的 `claim` 不能无限期占住链尾。

   - **`tail` 串行链保序解阻塞（`terminal.output` 不被慢认领卡住，且字节顺序 100% 不变）**：
     - 现状 Side→浏览器消息经每 Router 一条 `tail` Promise 链严格串行（`sides.ts:1961-1963`），`onSide` 处理 `reply`/`tui.attach.result` 时 `await claimSession`/`noteReply`（缓存未命中时 `isLocalSession` 跑 `tui.list()` + 磁盘 `transcript.find`，`server.ts:1177-1181`），把排在后面的 `terminal.output` 全部堵住。
     - 改为**快路径同步分流 + 慢认领链外异步 + 同会话有界保序暂存**：
       - `onSide` 收到 Side 帧时，对 **`terminal.output` / `terminal.exit` / `terminal.geometry` 流式终端帧**在链外先做**纯同步 O(1) 归属查找**（查 `(side, terminalId)` 或已建立的 session 归属缓存 `sessionSide`/`terminalSide`）；缓存命中时**直接同步/微任务投递给对应浏览器连接**（不进 `await` 磁盘的后缀链），终端实时输出不再等无关 `reply` 的磁盘认领。
       - 仅当某 session 的归属缓存**尚未命中**（刚通过 Side 创建/attach 的最初窗口）时，把慢 `claimSession` 放到链外并行执行，期间到达的该 session 少量帧放入 **per-session 有界暂存队列（默认上限 ≤2 MiB 字节，超出按 ADR-0052 的恢复路径触发该会话重新 attach 拉当前屏快照，绝不静默乱序拼接）**，归属确认后按到达顺序 flush。
       - **`tui` 会话终端输出的相对顺序约束**：同一 `(side, terminalId)` 的所有 `terminal.output` 帧彼此之间严格按 Side 发出顺序交付；慢 `claim` 只影响“它自己的 reply 何时发出”，不再阻塞后续无需认领即可确定归属的 `terminal.output` 帧。跨消息类型若存在协议要求的先后关系（如 `tui.attach.result` 必须先于其后继 live 帧——注意 Daemon `area-tui.ts:47-52` 已在 Side 侧保证 snapshot 回复先发、held live 随后发，且按 `c` 连接投递）：**`tui.attach.result` 与该 `reqId`/`terminalId` 绑定的暂存 output 作为同一原子交付单元按序投递**（先 deliver attach result，紧接着 flush 该 attach 期间为该 terminal 暂存的 live frames），既保“快照先、live 后”不撕裂，又不会被**其他会话**的慢 claim 卡住！实施时用专门测试模拟 Side 帧序 `[replyA(慢claim), outputB1, attachResultC, outputC1, outputB2]` 断言 outputB1/B2 不被 A 的 claim 延迟且 B 顺序为 B1→B2、C 顺序为 attachResultC→C1（`user-visible`）。
     - `claimSideList`（`sides.ts`）把逐行 `await isLocal` / `await claimSession` 改为：先一次性获取本地 `sessionIds` 快照集合（复用 ADR-0053 第 5 条的每轮本地会话快照 `localSessionIds` → `sessionIds()`）O(1) 过滤本地优先/contested，再对需要认领的远端项用**有界并发（如 8）`Promise.all`** 认领，消除 N 行串行 microtask 与重复磁盘 `sessionIds()`。

   - **管道写背压、大帧预算与保活（与 ADR-0052 内存上限配合）**：
     - Hub→Side `proc.stdin.write`（`sides.ts:886-892`）与 `runSide` `opts.output.write`（`:2591`）：检查返回值与 `writableLength`；未冲刷字节超过 **16 MiB（可配）** 时暂停上游源读取（如暂停读取对应转发或停止接收新非关键帧）直至 `drain`，或在持续超时未 drain 时**快速失败关闭该慢 Side 连接**（触发既有重连状态机，不在 Node 流内存里无限堆积）。具体暂停策略优先选“达到高水位暂停向管道写新的大数据帧（git/文件块）并在恢复后按原序继续，小控制帧（hb/pong/ack）始终允许通过”——实现时用有界优先小缓冲保证控制帧不丢且小帧队列也有硬上限（如 ≤1,000 条）。
     - **远端 `git` 帧大小预算**：远端 Side 执行 git 的 RPC（`sides.ts:2698-2699` + `git-runner.ts`）把单次转发给 Hub 的 stdout 上限收紧为 **16 MiB 原始字节**（小于本机 worker `maxBuffer` 64 MiB）：超过时 Side 在本地直接返回错误帧（`error` / `code: "too_large"`，带简短说明），**不再把最多 64 MiB stdout base64 成 ~85 MiB 字符的单行 JSON**（避免 UTF-16 ~170 MiB 字符串与 `rest.join("")` 复制峰值）。**本机 Hub 自己的 git（`git-runner` worker 64 MiB `maxBuffer`）不在此收窄范围内、保持原规则**。若用户远端 git diff 输出本身超 16 MiB，返回 `too_large` 错误而不是成功（已作为批准边界写进 ADR-0050）。
     - **超长行丢弃不再留下悬挂请求**：`side-frame.ts` / `sides.ts` 分行器（`:591-625,1123`）遇到超 `MAX_SIDE_LINE_CHARS` 的行而丢弃时，**立即停止按“正常连接健康”继续静默跑**——选择确定安全的处理：**将该行所属连接标记为协议异常并走连接断开清理路径**（关闭或重置该 Side 管道连接，统一触发断连清理：reject `pending`/`own`/`forwarded` 并按上面规则给等待中的浏览器回 `error`，Side 端 reject 其 `own`），不允许只 `console.error` 然后让双方请求悬挂到超时。断连重连走既有 `sides` 状态机（且配合 `SIDE_SCHEMA = [2,2]` 不变，不涉及 schema 变更）。
     - **DB relay 背压**：`connectDatabaseRelay`（`sides.ts:1237-1315`）与 `runSide` 的 DB 字节泵在 TCP socket `write` 返回 false 时对来源 socket `pause()`、对端 `drain` 后 `resume()`（Node stream 标准背压接法），防止数据库慢消费时字节在 relay 管道无限缓冲；配 relay 流控单测。
     - **保活与 `pinger` 误杀窗口**：
       - 不改 Side 帧格式（`SIDE_SCHEMA = [2,2]` 不动）：`SideSocket.ping()` microtask 自答 `pong` 的现状保留为接口兼容空实现，**真实活性判定继续依赖 `hb` 帧与心跳超时**（不在 ADR 声称靠 `pinger` 探测 Side），但在代码注释写明避免误读。
       - Hub 浏览器 WS `pinger`（`server.ts:1193-1222`）的 `terminate()` 条件由“上 tick 未收到 pong 且本 tick 无上行且 `bufferedAmount` 未严格下降（15s 即杀）”收紧为：**连续 2 个 tick（30s）无 pong、且这 30s 内无任何该客户端上行消息、且 `ws.bufferedAmount` 相比上一 tick 未下降（积压确实没有排空）才 `terminate()`**——大帧在慢链路正常排空时不被误杀；`PING_MAX_SILENT_TICKS` 既有兜底逻辑保留。跑 `ssh-reattach` / `ssh-survive-pipe` 与 pinger 相关测试验证不回归。
   - **Side 广播共享序列化（不动虚拟连接拓扑也能降 CPU）**：Side `broadcast` 帧到 Hub 后，`withSide` 处理（`sides.ts:1843-1864`）对**同一条要发给多个目标浏览器的广播**，预先把 `{...m, side: id}` 对象**只 `JSON.stringify` 一次**生成共享字符串再交给各目标 socket 发送（类似 `server.ts:431-441` 已有的本地共享 `broadcast` 优化），替代每浏览器 `{...m, side}` 新建对象 + 逐个 `JSON.stringify`。**仅改序列化次数，不改每条连接收到的 `c` 封装或消息内容；`terminal.output` 仍按 `c` 精确投递到订阅的那个浏览器**（`sides.ts:1122` 不变）。

7. **推送广播节流与 `session.list` 组装（不引入 TTL 陈旧）。**
   - **`tui.state`：不按订阅过滤，仅纯 `activity` 摘要变化做 ≤100ms trailing 合并**：
     - **不按“谁 attach 了该 session”过滤广播**：侧栏未打开的会话也依赖 `tui.state` 更新状态，过滤会让侧栏非当前会话状态停更（明确拒绝）。
     - 在 `broadcastState`（`manager.ts:303-313,997`）外层加按 session 的合并器：比较**本帧与上一次实际发出的 `tui.state` 帧**的字段——
       - 只要 `state`、`attached`、`hooks`、`hookTrust`、`error` 中**任意一个字段发生变化**（包括 `state` 变 `idle` 导致 `activity` 清空的情况，因为 `state` 本身变了），**立即广播（0ms 新增延迟）**，同时取消该 session 挂起的合并定时器；
       - **仅当上述所有字段都相等、只有 `activity` 摘要字符串不同**（工具开始/结束导致的活动摘要文字更新）时，进入 **≤100ms trailing 窗口**，窗口末发送最新一帧；会话退出/删除时清理对应定时器。
     - 效果：权限请求（`state` 变 `needs_input`）、回合结束（`state` 变 `idle`）、attach 数变化、hook 健康度变化全部零延迟；只有连续工具摘要文字在 100ms 内合并，且最多只晚 100ms。
   - **`transcript.changed` hook 路径 50ms 微批合并**：`manager.ts:995` hook `effect.transcriptChanged` 路径改为按 session **50ms trailing 合并**（窗口 ≤100ms 内）——同 session 窗口内多次 hook 置位只发一帧 `{ type: "transcript.changed", sessionId }`（失效信号语义与接收端 S3 的 ≤100ms 拉取合并配合，端到端同 tick 多次事件只触发最多一次面板拉取）；轮询路径 `checkTranscript` 已有的 500ms 最小间隔与 1s 轮询频率保持不变；会话关闭清理定时器。
   - **`session.list`：不加 TTL 结果缓存，做事件失效的序列化/组装复用**：
     - 保留 `server.ts:661-666` 的 `listing` 并发在飞去重与 `listVersions` **8 版窗口**（`list-versions.ts:22`）及超窗回退全量的既有规则（既有 `sides.test.ts`/`session.list` version/delta 测试全绿）。
     - `listVersions.encode`（`list-versions.ts:4,55,70`）不再每次都对 `projects`/`recentProjects`/`worktrees`/`origins`/`cliCapabilities` 执行全量 `JSON.stringify(others)`：把这些字段拆成**按事件失效的预序列化片段缓存**（或记录上次的 `others` 对象引用/浅哈希，未变时直接复用上次的序列化结果对象，变了才重新计算对应片段）——由于这些数组在 `listNow` 内部也应尽量保持未变元素引用稳定，配合引用比较即可复用，delta 编码时无需重复全量 stringify。
     - `list()` 不增加 TTL 结果缓存（守不陈旧原则）；它每次的真实计算成本由第 5 条的 `listNow`/`missingInRoots`/`worktreesOf` 记忆化与事件失效缓存降下来。协议字段、`version`/`delta` 格式、响应类型完全不变。

8. **客户端 `session.list` 应用与派生扇出收敛（定点修改 `app-connection` 相关函数，不重写 slice）。**
   - **`applyList` 行引用稳定**（`app-connection.svelte.ts:298-316`）：`rememberRows`（`:104-125`）对内容与上一次相同的行保留**原行对象引用**（逐字段浅比较/使用仓库 `stable` 工具，未变行不赋新 `{}`），`list` 数组仅在行集合或顺序变化时新建（未变行元素引用不变）；`tuiStates[s.id]`（`:303`）只在对应 `tui.state` 内容真变化时才赋新子对象，不再每次 `applyList` 给所有 session 重写新对象。
   - **Map 索引替代 O(T×L) `.find`**：在 `createConn`/`app-workspace` 维护随 `list`/`infos` 更新而重建一次的 **`Map<sessionId, row>` 索引**（`list` 变化一次建一次 O(L)），`sessionOf(id)`（`app-workspace.svelte.ts:89`）与 `tabInfo`/`info(id)`（`app-tabs.svelte.ts:104-125`，`tabs-bar.svelte:199,259`、`session-tab.svelte:29` 每次渲染循环 `.find`）改为 **O(1) Map 查询**，对同一 id 返回稳定引用（配合 `stable` 保持 `info(id)` 返回对象内容未变时引用相等，不再每次返回新对象）。
   - **`onSessionsChanged` 合并调度与按需 `side.list`**（`app-connection.svelte.ts:411-419`）：
     - 启用合并刷新替代“每次立即 `refreshSides()` RPC + `refreshList()`”：使用 **≤100ms 窗口合并**（直接复用/调整 `refreshListSoon`，把 `LIST_REFRESH_COALESCE_MS` 从 300 改为 **100** 以符合 ADR-0050 ≤100ms 微批规则并真正接线到 `onSessionsChanged`），窗口内多次 `sessions.changed` 只触发一次 `refreshList()`（保留 `refreshList` 现有 `listFlight`/`listQueued` 在飞单飞与 trailing 一次补拉）。
     - **`side.list`（`refreshSides`）只在确有 Side 变化信号时调用**：普通会话 `sessions.changed` 不再连带拉 `side.list`；`refreshSides` 只在 Side 状态/连接事件（`sides.onChange` 对应的推送、`side.list` 自身版本或离线/上线恢复、重连 `connectionEpoch`）或手动触发时执行；若无法区分某些 `sessions.changed` 是否携带 Side 变更，保守做法是对 `refreshSides` 也做**低频独立合并（如 1s 合并一次且仅在收到明确 side 字段变化事件时）**——实现时以“不丢 Side 上线/离线状态及时更新、且普通 `sessions.changed` 风暴不每帧打 `side.list`”为验收标准（补测试：连续 20 次纯会话变更后 `side.list` 请求数为 0 或 ≤1，而 Side 离线事件到达后 ≤1s 内触发一次 `side.list`）。
   - 窗口 `focus` 触发的 `refreshList`（`app-connection.svelte.ts:496-497`）改为走同一个 ≤100ms 合并入口（避免 `sessions.changed` 与 focus 同时发生连发两次全量 `session.list`）。

## 被拒绝的方案

- **断线请求继续默认挂 `ready` 重连补发（只修 HOME 假 connected）**：普通 TUI 在 `rejectsToken()` await 窗口与 HOME 之外的路径仍可能把断线时的操作延迟到不可预期的时间执行；读请求积压重连齐发也会形成重连风暴。默认立即拒绝、显式 `queueOffline` opt-in 才安全。
- **超时或清理 `forwarded` 时统一回 `side_not_ready`**：代码证实前端 `app-connection.svelte.ts:376` 把 `side_not_ready` 视为 Side 离线，会把在线但单次超时的 Side 误标离线并弹离线遮罩。故在线超时必须用 `internal_error`，真离线才用 `side_not_ready`。
- **把 `tui.state` 只发给已 attach 该 session 的连接**：会破坏侧栏未打开会话的实时状态（`tui.state` 同时承担侧栏行状态更新），且改动广播语义。改为只对纯 `activity` 摘要合并。
- **`tui.state` / `session.list` 加 200–500ms 固定 TTL 结果缓存**：违反 ADR-0050 的“禁止裸 TTL 陈旧”原则，用户操作后会看到最多几百 ms 的旧状态；改事件失效与微批窗口合并即可拿到同等去重收益。
- **给 Claude `tui.transcript` 补可选 `contextUsage` 来省掉 `tui.context` 请求**：虽然技术上符合可选字段方向，但需改 `wire.ts` 且增加分页响应与缓存耦合；≤100ms 合并已经把请求频率降一个量级，不值得为此扩协议面。
- **把 `ChangesPanel` 的所有变更文件都接入 `fs.watch` 来获得“实时刷新”**：`fs.watch` 在 Daemon 是每个文件 1s `watchFile` stat 轮询，watch 2,000 个文件就是每秒 2,000 次 stat；改为 ≤200 path 预算 + 合帧事件/可见刷新。
- **把 `fs.watch` 改成增量 add/remove 协议，或立即做“每 Side 一条控制虚拟连接”拓扑重构**：前者改协议与 `side-routes` 语义，后者重排 `onSide`/`claimSession`/`contested` 与虚拟连接 `c` 账本、推翻大量 Side 契约测试；在 1–2 浏览器包络下 O(B) 扇出很小，先不动拓扑（若 Phase 0 旅程 e 实测打脸再按 ADR-0050 Phase 3 另立 ADR）。
- **调整 Grace period 数值或强行对齐 30min / 31min 两套时钟**：涉及 `CONTEXT.md` 的 **Grace period** 领域语义（Side 侧空闲累计与 Hub 侧断管重连窗口本就作用于不同阶段），不是本轮已证实的性能瓶颈；本轮只在文档记录现状，不改数值。
- **在 `session.list` 协议里新增 `worktrees`/`origins` 的版本号或 hash 协商字段**：能进一步减小 delta 载荷，但改协议结构与 `listVersions` 契约；先用事件失效的序列化复用消除服务端重复计算，等实测证明载荷本身（而非服务端计算）是瓶颈再议。

## 后果

- **对用户的可见变化（全部已在本 ADR 和 ADR-0050 明示）**：
  - 断网期间的操作立即报未连接/显示错误，不再在恢复联网后突然执行（杜绝 HOME/终端断线积攒按键灌入 shell 的危险行为）；关键交互读请求 15s 无响应会进入错误提示而非永久 loading；在线 Side 只读请求 12s 无响应即报错（不触发 Side 离线遮罩）。
  - 外部一次保存改动很多文件时，Changes/编辑器/Timeline 不再连发几十波 `git.diff`/`fs.read`；`fs.watch` 不再出现编辑器与 Work 面板互相把对方 watch 清掉的隐蔽故障（原本被冲掉而不刷新的路径会恢复正常刷新——这是恢复代码注释与功能本意的行为，配合 ≤200 预算与 100ms 合帧不会引起请求风暴）。
  - `session.list` 更新不再让全量 tab/pane 白重算；Tool view Filesystem 切 Side/重连不再全屏闪 loading、不丢滚动；长 Transcript 隐藏时不再后台空转拉取。
  - 新增小边界：`fs.write` 超 32 MiB 返回 `too_large`；远端 Side 单次 `git` 输出超 16 MiB 返回 `too_large`（本机 git 不变）；尚未定位到的 Codex rollout 路径发现最晚延迟 5s（负缓存）；Pi context 显示缓存 500ms 防抖、registry 非关键元数据 ≤100ms 合并落盘带来极短的 `SIGKILL` 丢失窗口（结构操作不受影响）。
- **与初稿的偏差（已复核接受）**：`codex-jsonl.ts` 的 `.jsonl.zst` prefix 读取保留有界同步按块解压（正文行仍异步流式），不改为全异步流式 prefix；`tui.list()` 快照共享收窄为 `claimSideList` 的每轮本地会话快照（`localSessionIds`/`sessionIds`），不引入全局 tick 快照。其余同步 I/O 保留项与理由见第 5 条“仍保留的同步 I/O（复核后接受或明确不在本轮）”。
- **协议面**：`SIDE_SCHEMA` 保持 `[2,2]`；Routing class 全部不变；`wire.ts` 类型结构不变（仅 ADR-0052 的 `reset?: true` 可选字段与本 ADR `fs.write` 注释更新——建议同批一次改完只触发一次全量 Vitest）；Side 超时回错复用既有 `internal_error`/`side_not_ready` code。
- **测试与性能验证**：所有合并窗口测试用 fake timers/注入时钟，覆盖“窗口内合并次数、窗口末立即追平最新、无丢尾部更新”；Side `tail` 解阻塞有专门的乱序/并发保序测试；既有 `docs/testing.md` 列出的 Side 零回归与路由 contract 测试（`sides.test.ts`、`side-routes.test.ts`、`side-tui.test.ts`、`app-core`/`side-session` 等）必须全部通过；性能相关改动按 ADR-0050 跑 `npm run test:perf` 对比基线。

## 证据

- 客户端请求/连接/终端调度：`packages/web/src/client.ts:27,36,86,102-110,131-155,168-171,185,194,208,215-225,249,267,280-293,318,334-354,395-397`、`packages/web-svelte/src/shell/app-connection.svelte.ts:33,104-125,274-288,298-316,329-340,411-419,478,496-497`（`tuiStates` 与 `refreshListSoon`）、`packages/web-svelte/src/shell/app-workspace.svelte.ts:89`、`packages/web-svelte/src/shell/app-tabs.svelte.ts:104-125`、`packages/web-svelte/src/chrome/tabs-bar.svelte:199,259`、`packages/web-svelte/src/tui-session/session-pane-tui.svelte:83-100,152,178,235-246`、`packages/web-svelte/src/lib/terminal-view.svelte:738,862-889`。
- HOME/Shell 终端与 resize：`packages/web-svelte/src/home-terminal/home-terminal-panel.svelte:31,68-69,104-136,336`、`packages/web-svelte/src/home-terminal/home-terminal-panel-terminal-view.svelte:34-43,81-88`、`packages/web-svelte/src/home-terminal/machine-terminal-events.svelte.ts:22-31`、`packages/web-svelte/src/files/terminal-panel-terminal-view.svelte:34,59-62,71`、`packages/web-svelte/src/lib/terminal-view.svelte:505,514,817-818`、`packages/web/src/resize-throttle.ts:18`。
- `fs.watch` / `fs.changed` 链路：`packages/daemon/src/area-files.ts:40,44,52,482-487,501-513,554`、`packages/web-svelte/src/lib/runes/editor-store.svelte.ts:55-90`、`packages/web-svelte/src/work/work-panel.svelte:195,204,348-358`、`packages/web/src/editor-store.ts:106,223-256`（另 `pagehide` flush 监听器未移除见下条小修说明）、`packages/web-svelte/src/shell/app-panels.svelte.ts:187,205`、`packages/web-svelte/src/git/changes-panel.svelte:4,264-268,319-358,327-330,653-658`、`packages/web-svelte/src/files/file-tree-marks.svelte.ts:24-69`、`packages/web-svelte/src/files/timeline-panel.svelte:98-115`、`packages/web-svelte/src/tui-session/session-pane-tui-transcript.svelte:50-70`。
- 推送与列表：`packages/daemon/src/tui-session/manager.ts:303-313,828,995,997,1516`、`packages/daemon/src/tui-hooks/state.ts:54,85`、`packages/daemon/src/server.ts:431-441,492-558,661-788,1174-1181,1193-1245`、`packages/daemon/src/list-versions.ts:4,22-23,46-71`、`packages/protocol/src/wire.ts:708,730,752`。
- 同步 I/O 与 git 主线程：`packages/daemon/src/cli/pi.ts:609-610`、`packages/daemon/src/pi-context-store.ts:63-93`、`packages/daemon/src/cli/codex.ts:239-257,289-318,394-410,524-533,551,566-595,761`、`packages/daemon/src/codex-jsonl.ts:11,36-61,80,93-94`、`packages/daemon/src/codex-transcript.ts:984-987`、`packages/daemon/src/tui-session/manager.ts:180,545,809,836-845,916,1024,1036,1044-1051`、`packages/daemon/src/json-file.ts:54-84`、`packages/daemon/src/tui-hooks/timeline.ts:304,384-444,494,537-548,670-687`、`packages/daemon/src/area-files.ts:138-153,272,403-409`、`packages/daemon/src/area-sessions.ts:66-67`、`packages/daemon/src/uploads.ts:70-75`、`packages/daemon/src/server.ts:111-141,312-317,526-530,689,737-741`、`packages/daemon/src/git.ts:56,267-299,369-388,1675-1691,1760-1803`、`packages/daemon/src/git-runner.ts:21,23-64`、`packages/daemon/src/git-share.ts:6-17`、`packages/daemon/src/git-request.ts:57-60`。
- Side 路由与拓扑：`packages/daemon/src/sides.ts:591-625,886-892,1079,1122-1123,1184,1217-1231,1237-1315,1812,1843-1864,1887,1918-1957,1961-1998,2050-2160,2162-2171,2205-2220,2396-2424,2489,2549-2591,2698-2699`、`packages/daemon/src/side-routes.ts:10,19,69-71,91,124`、`packages/daemon/src/side-frame.ts:13`、`packages/daemon/src/side-daemon.ts:36,46-57`（Grace period 对照）、`packages/daemon/src/git-runner.ts:21,162,174`、`packages/protocol/src/wire.ts:975`。
