# ADR-0052：内存占用、驻留策略与有界缓冲预算

- 状态：draft（2027-01-02 盘问确认，评审后 accepted）
- 关联：总纲、门禁与不可见降级/无 TTL 原则见 [ADR-0050](0050-runtime-performance-budgets.md)；attach 并发原子订阅与 `held` 联动见 [ADR-0051](0051-state-machine-and-concurrency.md) 第 4 条；刷新时机与请求超时见 [ADR-0053](0053-rendering-and-interface-responsiveness.md)；新抽纯模块登记见 [ADR-0054](0054-hotspot-refactoring-and-structure-guardrails.md)；关联 [ADR-0007](0007-bounded-buffers-backpressure.md)、沿用 [ADR-0041](0041-session-only-main-area.md)、[ADR-0042](0042-unified-tool-view.md)；[CONTEXT.md](../../CONTEXT.md)

## 背景

静态审计发现“内存占用”问题分两类，不能混用同一手段：
1. **无界或假有界增长**（与用户当前在看什么无关，纯粹随时间/事件数涨）：`PartWindow.seen` Set 永不清理、`minParts=300` 硬下限使缓存字节可远超名义 2 MiB；`PromptIndex` 无条数上限；`DecModeTracker.pending` 未闭合 CSI 无界留存且每块三次拷贝；plain JSONL 单行字节无上限；`media` nonce 把解码后图片 Buffer 驻留 10–20 分钟；每连接一份 64 MiB git blob LRU；Side 归属映射表只在 `remove` 清理、`forwarded` 无 TTL；`previousCliSessionIds` 只增不减；`fs.watch` 输入管道侧 `held` 暂存无上限。
2. **驻留策略与高水位驻留**（是为了交互体验刻意保留的）：切 Session tab 保留全部已打开 xterm（含 10k scrollback 与 WebGL 上下文、隐藏仍 `tm.write`）且被测试锁定；进 `/tools` 按 ADR-0042 卸载整个工作台再重建；Transcript DOM 已虚拟化但数据层 `parts` 深响应式数组只增不减且隐藏时仍全量重拉重算。

两个关键事实决定了本 ADR 的取舍：
- **TUI Replay 只有当前屏快照**：`tui.attach` 正常路径用 `tmux capture-pane -p -e`（**无 `-S` 历史参数**）+ 光标 + DEC modes，1 MiB ring 只在 capture 失败时兜底（`manager.ts:1451-1484,1519`、`tmux.ts:245-247`）。因此**销毁并重建 xterm 会丢掉本地 10,000 行 scrollback 中除当前屏以外的全部内容**，比“只丢 Replay 窗口外历史”的代价大得多。
- **“砍 TTL / 删旧记录”有反噬**：直接缩短图片 nonce TTL 会让前端缓存的旧 `/media/<nonce>` URL 过期 **404 裂图**；运行期按时间删 `records` 已退出会话会让侧栏历史会话在 Daemon 不重启时凭空消失。本 ADR 明确绕开这两个坑。

## 决定

1. **Session tab xterm 驻留：第一阶段零契约减负，LRU 仅作实测触发的第二阶段机制。**
   - **现状契约（不改）**：`lay.tabs` 中所有打开的 **Session tab** 保持挂载（`shell-session-tabs.svelte:19,48` 用 `display:none` 隐藏），xterm 与 WebGL addon 保留，`tui.detach` 只在卸载 cleanup 调用；既有测试 `tui-tabs-persist.svelte.test.ts:156-163`（断言切 tab 后两个 xterm 都在、`tui.detach` 为空）**第一阶段不修改、必须全绿**。
   - **第一阶段必做（纯内部减负，零驻留契约变化）**：
     - `packages/web/src/client.ts` 对 `terminal.output` / `geometry` 回调改为 **`Map<terminalId, Set<listener>>` 按 `terminalId` 索引分发**（挂载时注册、卸载时删除键），替代每条消息向全部 `2N` 个监听器广播再各自过滤 `terminalId`（`client.ts:168`、`session-pane-tui.svelte:154,160`）；
     - 把每个 `TerminalView` 各自注册的 **500ms watchdog interval**（`terminal-view.svelte:478`）与 window `focus` / document `visibilitychange` / window `pageshow` 监听（`:526-528`）收敛为**模块级共享单例 ticker/事件源**，按各实例可见性分发（无订阅者时停止 ticker、移除全局监听）；现有 `terminal-view` cleanup 语义保留（只改成向共享源退订）；
     - **隐藏 tab 保留 `tm.write`**（`terminal-view.svelte:738`），保证切回时本地 10,000 行 scrollback 一条不丢；只跳过非可见时的可见态附属计算（如非可见时的 hover/image 覆盖层扫描等）。实施时核实 `_handleIntersectionChange` 覆写（`terminal-view.svelte:352-361,472-475`，用于防 Windows 遮挡暂停的 hack）是否使隐藏 xterm 仍在跑渲染帧；若是，把“强制 resume”限制在 `boxVisible()` 为真的可见实例，隐藏实例只靠 `tm.write` 更新 buffer（xterm 本身离屏不画 DOM）。
   - **第二阶段预留机制（默认不在第一阶段实现）**：仅当 Phase 0/2 实测在规模包络（12 个 tab 来回切）内证明驻留内存或 WebGL 上下文数量超预算时，才实现 **xterm LRU 逐出**：
     - 数值型预算参数 `maxResidentTerminals`（环境变量/内部配置，默认 **8**，**含当前可见 Session**；可见与 Split view 中的 Session 永不逐出）；
     - 超出上限时只逐出**最久未变为可见（LRU）的隐藏 Session** 的 xterm（卸载组件并 `tui.detach` + `tm.dispose()`）；tab 条目本身仍留在 Session tab 条中；
     - 被逐出 tab 再次切回时按 ADR-0051 控制器走既有 `tui.attach` + 当前屏快照恢复，**不恢复本地 10k scrollback**；
     - 届时新增超出 K 的逐出/恢复测试，并在验证记录里写明取舍；因为默认 K=8 大于现有 `tui-tabs-persist` 测试打开的 tab 数，默认配置下该测试仍全绿（若测试构造更多 tab，仅调整相应驻留假设，不弱化恢复断言）。若第一阶段实测不触发，**不写逐出代码**。

2. **`/tools` 往返与会话内 TUI↔Transcript 切换（严守 ADR-0042 卸载契约，恢复完整度与减少无谓重建）。**
   - **不动 ADR-0042 的卸载契约**：进 `/tools` 仍卸载整个 `<App>`（tab strip、所有 Session pane/xterm、Sidebar、面板宿主等）并对各已 attach 会话发 `tui.detach`；`app-tool-view.svelte.test.ts:85,103-114` 对 `/tools` 下 `titlebar`/`tab-strip`/`sidebar`/`session-area`/`terminal-view` 为 `null` 与发出 `tui.detach` 的断言**保持不变**。不改成工作台 `display:none` 保活。共享 WebSocket 与 `createApp()` 内存切片（`app-root.svelte` 持有）继续保留。
   - **`/tools` 返回懒 attach（配合 ADR-0051 第 4 条原子 attach 前置）**：
     - 返回工作台后只对**当前可见的 Session**（普通模式 1 个 `Current session`，或 `Split view` 中的 2 个可见 pane）立即发 `tui.attach`；其余打开但 `display:none` 的 Session tab **推迟到首次变为可见时再 `tui.attach`**（消除返回瞬间 N 个 attach + `screenSnapshot` + 快照写入并发风暴；隐藏 tab 在 `/tools` 期间已由路由卸载 detach，所以推迟 attach 不存在漏看后台实时画面问题——终端内容本来就在 tmux 里，attach 时拿当前屏快照即可）；
     - 若个别测试断言了“返回后隐藏 tab 也立即 `tui.attach`”，只调整该 attach 时序预期，不弱化“切到该 tab 能正常恢复终端”的断言。
   - **恢复离开前的视图状态（纯内存 slice，不加协议字段）**：在 `createApp()` 级内存切片中保存并在重挂时恢复：
     - 每个 Session tab 离开前的 **`mode`**（TUI 终端视图还是 Transcript 视图；`session-pane-tui.svelte:69` 现在硬重置为 `"tui"`）；
     - Transcript 的已加载游标/页窗口与**滚动锚点**（重挂时按恢复的窗口游标加载对应页并定位锚点，而不是一律拉最新 100 条停在底部；若游标失效则回退现有最新页行为）；
     - `FileTree` 的 **`expanded` 路径集合**（按 `(side, cwd)` 归属保留在内存快照，返回时恢复展开目录并沿用 `reveal` 加载祖先，滚动位置尽量恢复）。
     - **明确代价（写进 ADR 后果与测试说明）**：由于 ADR-0042 卸载 xterm，跨 `/tools` 往返**本地 10,000 行 xterm scrollback 仍然不保留**，返回的 TUI 画面来自 tmux 当前屏快照 + DEC modes；本方案恢复的是“你在看什么视图、Transcript 读到哪、文件树展开到哪”，不是找回已卸载 xterm 的全部历史滚屏。`mode` 与 Transcript 游标只在当前浏览器会话内存保留，不写 localStorage 持久化历史到下次打开（避免陈旧游标）。
   - **会话内 TUI ↔ Transcript 切换改为隐藏保活 xterm**：
     - `session-pane-tui.svelte` 中 TUI 的 `<TerminalView>` 在切到 Transcript 模式时**不再走互斥 `{:else}` 销毁**，改为保持挂载并 `display:none`（与切 tab 隐藏完全一致）：**不发 `tui.detach`、不 dispose xterm**、后台继续 `tm.write` 保持 buffer 最新；切回 TUI 瞬时显示，10k scrollback、光标与选区不丢。
     - xterm 驻留总数仍 **≤ 打开的 Session tab 数**（每个 Session tab 至多 1 个 xterm，不因同时可看 Transcript 而多挂 xterm）；`visible` 传当前是否实际显示终端（隐藏时不触发可见态副作用），符合 ADR-0051 终端控制器的事件模型。
     - 调整 `session-pane-tui` 相关测试中“切到 Transcript 必须发 `tui.detach` / 卸载 terminal-view”的白盒断言为“切到 Transcript 不卸载且切回内容连续、不重新 attach”的新契约断言（用户可观察结果更好：不闪屏、不丢滚屏），并在 PR 说明这是经批准的生命周期契约调整。
   - **Shell Terminal / HOME Terminal 池保持既有策略（不在本轮改它们的池语义）**：工作台底部 `Shell Terminal` 在收起整个 Bottom panel 时卸载、`cwd`/Side 变化时清空重拉并 attach 各自 daemon 256 KiB ring 回放、HOME Terminal 只挂选中 shell 子 tab 的既有逻辑不动（本轮已投入的热点优先级更高，且它们已有 256 KiB 级 replay 缓冲）。

3. **Transcript 数据层有界与去代理开销（DOM 已虚拟化，治数据与缓存）。**
   - **去深代理与稳定引用**：`TuiTranscript.parts`（`tui-transcript.svelte.ts:29`）改为 `$state.raw`（或等价的不可变数组快照整体替换），不再让 Svelte 深代理包裹上千个含大 `tool_call` 输入/输出文本的 `Part` 对象；`merge`（`:10-23`）时**内容未变的同 id Part 保留原对象引用**（比较关键字段引用或浅比较版本标记，没变就不 `out[i] = part` 换新引用），避免可见 `PartView`/`ToolCard` 的 `$derived` 因对象引用变化白重算。
   - **增量派生 `view` / `timeline`**：`view` getter（`:54-64` 现在每次重建 `emptySession()` Map 与 `order`）与 `timeline(view)`（`packages/web/src/store.ts:107-120`）改为基于变更区间的增量 memo（借鉴仓库已有 lineage 缓存思路，只有追加/修改的尾部或变更页重算，未变前缀复用 `Map` 项与 `TimelineItem` 引用）；纯 merge/分页窗口/裁剪逻辑抽到 ADR-0054 登记的纯 TS 模块（`transcript-window.ts`），配直接单测（补上 `transcript/` 数据逻辑无专属纯单测的缺口；注意 Vitest `web`/`web-svelte` project 归属跟随文件目录约定）。
   - **默认 5,000 parts 的可配数据窗口（包络内零裁剪、包络外硬顶）**：
     - 数值型配置 `maxLoadedTranscriptParts`（默认 **5,000**，环境变量/内部配置可调）；
     - **已加载 parts ≤ 5,000 时**：永不淘汰已加载页，往回滚到任何已加载位置**不重新发分页请求**，行为与现状完全一致（覆盖 ADR-0050 规模包络内的 5,000 Part 场景）；
     - **累计加载超过 5,000 时**：淘汰**离当前可视锚点最远的旧页**（优先淘汰用户已滚离很远的窗口一端），同时保留对应方向的分页游标（`older`/`newer` cursor）与长度/位置映射，保证滚动条位置连续不跳变；往回滚越过已淘汰边界时触发按游标分页回拉并显示现有加载旧页状态；`parts` 数组与派生索引 `Map` **同步按窗口裁剪**（不允许 Map 留全量副本）。
     - 用 fake timers/合成游标测试证明：≤5,000 零淘汰零重拉；>5,000 后 `parts.length` 与索引 Map size 有界、游标回拉可恢复被裁页且无重复 id。
   - **滚动扫描去 O(N) 与 `<details>` 开合保留**：
     - `virtual-timeline.svelte:176-254` 的 `updateStuck`/`reportActive` 每次 scroll 线性扫 `items` 改为维护单调锚点索引（或二分查找定位可视起始 `TimelineItem`），把每次 scroll 的同步扫描降为 O(log N)（结果与现行判定一致）；`transcript/` 的 `virtual-timeline` 补充直接单测（当前无专属测试文件，属新增覆盖，遵守 keep-tag）。
     - Markdown `<details>`（`markdown/markdown-details.svelte:23-26`）的展开/收起状态改存到**按稳定 key（sessionId + partId + blockIndex）的有界 Map**（容量上限如 1,000 条 LRU 或随组件/会话生命周期清理），使滚出虚拟窗口再回来时用户手动开合状态不丢；现有工具卡 `useExpanded` 模块级 Set（`tool-card.svelte.ts:3-16`）加**容量上限**（如 5,000 个 id 的 LRU 淘汰）消除永不清理的无界 Set，保留跨虚拟卸载/重挂记忆。
   - **`loadMedia` 真 LRU 计量修正**：`packages/web/src/media.ts:9,12-34` 现在以 `url.length` 累加对比 `32 MiB`（`MEDIA_CACHE_CHARS`），而 URL 已变成几十字符的短 HTTP URL（`/media/<nonce>/<name>`），导致需几十万条目才淘汰、实质无界。改为**按条目数 + 估算字节双上限**淘汰（例如默认 **≤512 个缓存条目**、估算字节预算仍按媒体实际大小或显式字节参数计入，超限按 LRU 淘汰最久未用项；保留 Promise 并发去重）；缓存随登出/token 失效清理。
   - **Markdown / Shiki 流式计算不在本轮预重写**：`remend` 尾部重算、unified 管线与 Shiki 整段 fence 高亮保持现状进入 Phase 0 基线；仅当旅程 c 实测证明其为持续 >50ms long task 主因时才另立小项优化（见 ADR-0050 第 9 条 Phase 3）。块级 `extend` 缓存（`markdown/blocks.ts:73-96`）与 `toHast` 的 200 条 LRU（`markdown/pipeline.ts:75,108`）保留不动。

4. **Daemon 输出缓冲与慢客户端恢复闭环（ADR-0007 差距收口）。**
   - **已实现的保留不动**：每会话 1 MiB 预分配循环 `TuiRingBuffer`（`TUI_RING_BUFFER_BYTES = 1 MiB`）、按换行/ESC 安全裁剪 `safeTrimStart`、单帧原始字节上限 192 KiB（`MAX_RAW_FRAME_BYTES`，base64 后 ≤256 KiB `MAX_TUI_FRAME_BYTES`）的 `splitFrames` 切分、1 MiB 输入队列上限（`input_backlog`）与单条 `terminal.input` 64 KiB 上限。
   - **FIFO drain 预算让出（不改字节顺序）**：`fifo.ts` `poll`（`:72-91`）不再 `for(;;)` 一路读到 `EAGAIN` 才停；给单次 drain 设**双预算：最多 1 MiB 字节或 8ms 处理时间（先到先停）**，达到预算后通过 `setImmediate`（或注入调度器）让出事件循环再继续读剩余 FIFO 数据。所有 chunk 严格按 FIFO 读取顺序进入 `onChunk`（ring 写入、modeTracker、监听发送顺序 100% 不变）；`EAGAIN` 后的现有轮询间隔（`POLL_MS=5`）保留。注入 `schedule`/`now` 单测证明持续灌流时事件循环定时器能在预算边界内运行、且全量字节按序无丢失到达 ring。
   - **`DecModeTracker.pending` 64 KiB 硬上限与去多次拷贝**：`screen-snapshot.ts` 的未闭合 CSI/ESC 暂存 `pending` 设 **64 KiB** 硬上限：正常 CSI/OSC 序列只有几十到几百字节，若未闭合残片超过 64 KiB 判定为异常流，丢弃该残片并重置解析器到安全基态（`ground` 状态）；消除 `pending + data` 先 alloc 拼接复制再 `Buffer.from` 复制的三次分配（改为分段游标扫描，只在确认边界后必要处拷贝一次）。补 fuzz/长残片单测（含多字节字符边界与 ESC 跨块，断言内存有界且不抛异常）。
   - **慢监听与 `held` 超限：`reset` 自动恢复闭环（对 Q12 的唯一可选字段例外）**：
     - 现状 `ws.bufferedAmount > 4 MiB` 时 `continue` 静默丢帧（`runtime.ts:20,92`），而 `terminal.output` 无 seq/丢帧标记，客户端 xterm 解析状态会永久错位。S1 的 `manager.attach` `held` 暂存数组在 snapshot await 期间也无上限（`manager.ts:1496-1527`），且期间 `bufferedAmount` 为 0 使 4 MiB 判断失效。
     - **上限定值**：慢监听未发送积压阈值保持默认 **`LISTENER_BACKLOG_BYTES = 4 MiB`**（数值参数可配）；`attach` 的 `held` 暂存字节上限默认 **4 MiB**（与前者一致，可配）。任一触发即进入下述恢复流程，不再无界攒 `held`、也不再静默丢帧继续推流。
     - **协议改动（仅限这一处）**：给 `wire.ts` 的 `terminal.output` `ServerMessage` 增加**可选字段 `reset?: true`**（现状形如 `{ type: "terminal.output"; terminalId: string; data: string; side?: string }`，改动后 `data` 在 `reset: true` 帧中允许为空字符串 `""` 或省略——为最小改动保持 `data: string` 必填不变、在 `reset` 帧里传 `data: ""`，**这样连 `data` 的类型与必填性都不变，唯一新增的就是可选 `reset?: true`**）。同步更新 `packages/protocol/test/` 中 wire 契约测试（`contract` tag）。
     - **Daemon 行为**：某监听器触发 `bufferedAmount` 或 `held` 上限时，立即**停止向该监听器发送后续实时字节**（标记该监听器处于 `suspended-pending-reattach`，后续 output 只维护 ring/modeTracker 等全局状态，不再向它累积任何帧或字节队列——暂停本身零内存增长），并向它发送一帧 `{ type: "terminal.output", terminalId, data: "", reset: true }`；该监听器后续由客户端重新 `tui.attach` 走既有 attach 流程恢复（同一 owner 新 attach 通过 ADR-0051 第 4 条原子替换清理旧 suspended 监听）。重连间隔防止 reset 风暴（同一监听器两次 reset 之间至少间隔一个最小窗口，如 1s，窗口内保持暂停）。
     - **Web 行为（单路径，ADR-0050 第 11 条）**：`client.ts` 将 `terminal.output` 分发到对应终端控制器；控制器收到 `reset: true` 时调用**既有的 `tui.attach` 重 attach / replaySnapshot 路径**（清理当前暂停标记、重新 attach 拿 `screenSnapshot` 或 ring 快照恢复当前屏，`replaying` 守卫避免 OSC52/查询回包等副作用，复用现有逻辑不另写第二套恢复实现）。
     - **旧客户端兼容语义（写明）**：`terminal.output` 的旧客户端忽略 `reset` 字段时，因为服务端已暂停发送后续字节，表现为**当前画面暂停（冻结）而不是持续字节错位**；重新切换 tab 或断线重连触发 attach 后恢复。相比现状“悄悄错位到完全乱屏”，旧客户端也更安全；新客户端则自动恢复。
     - **测试与重跑成本说明**：按 ADR-0050 测试规则新增 contract 测试（`reset` 帧形状与 `data: ""`）与 daemon/集成测试（超阈值后不再累积 `held`、不继续推流、只发一次 `reset`、重 attach 后顺序恢复正常）；**修改 `wire.ts` 会命中 `vitest.config.ts` 的 `forceRerunTriggers` 导致 Vitest 全量重跑**，本轮接受这一次性测试成本。
   - **服务端 resize 50ms trailing 节流与不做 256 KiB 攒批等待（细节见 ADR-0053 第 3 条，此处记录缓冲边界）**：服务端 `runtime.resize` 合并窗口 50ms、永远应用最新尺寸（守 Terminal size 单一来源不变量）；**不实现 ADR-0007 的“攒满/等到 256 KiB 再合并”定时攒批**，保持小输出立即发帧以保住 key→echo p95，只保留现有超 192 KiB 切分上限。

5. **Daemon Transcript 缓存、索引与图片 nonce 内存治理（只治内存，不减功能）。**
   - **`PartWindow`（`transcript-parts.ts`）真字节硬上限与 `seen` 水位裁剪**：
     - `minParts = TUI_TRANSCRIPT_PARTS_MAX`（300）从硬下限改为**软下限**：字节未超硬上限时尽量保留 ≥300 条减少旧页重读；单 Entry 增加**真实字节硬上限 `partWindowMaxBytes`（默认 16 MiB，可配）**，一旦 `bytes` 超过 16 MiB，即使剩余不足 300 条也继续按字节淘汰最旧/最远页（`bytes` 统计涵盖缓存 `items` 中保留的实际字符串/字段大小估算，沿用现有 `bytes` 记账口径并校正明显漏计字段）。
     - **注意语义边界**：`minParts` 是服务端缓存保留条数下限，**不是客户端分页 `limit`**（客户端 `tui.transcript` 默认仍 100 条/页，`TUI_TRANSCRIPT_PARTS_MAX` 在 wire 的分页语义不动）；缓存淘汰只影响服务端是否需重读文件，**分页返回条数、游标格式、响应内容完全不变**。
     - 修复 `seen: Set<string>` 永不清理：窗口 trim 同步收缩 `seen`（只保留当前 `items` 中的 id 与水位之后未入窗的 id），并记录已裁剪到的单调位置/offset 水位——**回翻重读已淘汰页时不得把已存在或在当前窗口之后的 Part 重复 append 进 `items`**（去重由“id 已存在于窗口内 + 不早于已提交窗口水位”共同保证，而不是靠永久保存全部历史 id 的 Set）。补单测：反复前后翻页与增量 append 混合，`seen.size` 有界且 `items` 中无重复 id、分页结果与无缓存精确读取一致。
   - **LRU Entry 生命周期与 `PromptIndex` 上限（不丢可查询 prompt）**：
     - 3 个 reader 各自的 `CACHE_MAX = 16` LRU 保留不变；会话删除/记录清理（`manager` 清理 `records` / `close` / `drop` 路径）时**主动调用对应 `reader.drop(cliSessionId)`** 释放缓存 Entry（Claude、Codex、Pi 三个 reader 对齐现有 `manager.ts:2528` 已有的 `drop` 调用点，补全退出/删除清理路径）。
     - `PromptIndex`（`prompt-index.ts`）的 `anchors` / `byId` 设**双上限：最多 5,000 条 且 预览总字符 ≤8 MiB**（先触达者生效，LRU 或按时间最旧优先淘汰超出部分）；**超上限绝不直接删掉用户跳转老 prompt 的能力**：当查询的 prompt 不在常驻索引中时，`tui.transcriptPrompts` 对该请求回退到**流式分页扫描 JSONL**（带 `maxLineBytes` 保护与时间片让出）定位目标游标并返回对应窗口，只多一次磁盘扫描，**任何历史 prompt 仍可查到、返回形状与排序不变**。配单测覆盖索引内命中与超限回退两条路径结果一致。
   - **Codex/Pi 转换器驻留与 `indexTitlesCache`**：
     - Codex `CodexConverter` 的 `calls: Map<string, CallState>`（`codex-transcript.ts:242`）在工具调用已转换为最终 Part 并写出后，**释放 `CallState.input` 完整输入大对象引用**（只保留后续晚到事件匹配必需的 id/索引/短键，且清理已完成配对超过窗口的旧 call 记录）；同时给 converter 状态中的 `calls`/`assistantIds`/`subagentCalls` 与 Pi `linear` 的 `ids`/`parents`（`pi-transcript.ts:423-436`）加上限或窗口裁剪，保证完成转换后线性常驻内存与当前文件总行数解耦（裁剪需用录制 fixture 验证转换输出与现状逐字节一致，守 `contract`）。缓存 Entry 整体仍受 `CACHE_MAX=16` 约束。
     - `cli/codex.ts` 的 `indexTitlesCache`（`:394-410`）**不再常驻整份 `raw` 字符串**到进程结束：只保留 `{ mtimeMs, size, map }`（与 ADR-0053 的 stat 失效缓存共用一份实现），文件重读解析完成后释放原文 `raw` 引用（Map 中的标题字符串只保留需要的标题字段而非整行原文大字段——若 title 提取只需 `title` 字段则 Map 只存必要字段）。
   - **`media` nonce 改“位置引用 + 按需读盘”（不缩 TTL、不裂图）**：
     - `area-tui.ts:156-169` 现在把 `tui.transcriptMedia` 的完整 base64 解码成 `Buffer` 由 nonce 闭包持有，10min TTL 却只在 10min 一次的 `memLog` 里清扫（实际驻留 10–20 分钟）。
     - 改为：nonce 表项只存**回源定位描述**（`{ filePath, offset, length }` 或 `{ filePath, partId, mediaKey }` + 创建时间，几十字节级），**不持有解码后的图片 `Buffer`**；浏览器 GET `/media/<nonce>/<name>` 命中时按位置读取并解码返回（复用现有 Range/Content-Type 逻辑与权限校验）。加一个**全局共享的小型解码结果 LRU（默认总字节 ≤32 MiB，可配）**作为短时命中缓存，淘汰不删 nonce 本身。
     - **nonce TTL 仍保持 `MEDIA_TTL_MS = 10 min` 不变**，URL 生成格式 `/media/<nonce>/<name>` 与前端 `loadMedia` 使用方式完全不变（前端缓存 URL 后在 TTL 内重复打开不会 404）；过期 nonce 清扫改为**每 60s 独立小周期清理过期项**（或每次 `put` 时顺带清理已过期项，确保过期项最多驻留 60s 而非拖到 10–20min），同时保留断连时按 `mediaNonces` 清理该连接 nonce 的既有逻辑。
     - 定位读取若遇到 JSONL 已被 CLI 轮转/删除导致读不到原偏移，返回既有 404/`not_found` 行为（与 CLI 文件消失现状一致）；只读文件，绝不修改 CLI JSONL（守 Transcript 只读不变量）。

6. **其余无界映射、账本与缓存乘数收敛（含明确不做项）。**
   - **Side 归属映射与请求账本对账**：
     - `sessionSide`、`terminalSide`（`sides.ts:1579-1580,1668-1669`）不再只在 `remove(sideId)` 删除：在 **Side 进程退出/断开（`proc.on("exit")` 与 `conns` 清理处）** 清理指向该 Side 的临时缓存归属（保留 Hub 自身的路由表结构不动），Side 重连与 `session.list` 后由现有 `hydrateSide`/`resolveSessionSide` 惰性重新学习；`terminalSide` 在终端关闭/列表对账确认不存在时同步清理。**必须补 Side 断线重连后会话 attach、`session.list`、面板显式 `side` 路由正常的回归测试**（既有 `ssh-reattach.test.ts`/`side-tui.test.ts` 保持全绿）。
     - `cwdSide`/`cwdOwners`（`sides.ts:1323-1351`）随 Side 移除/断开与目录会话清空同步清理失效归属项，但不得破坏 ADR-0048 的“显式 `side` 不回落路径、同路径多 Side 未显式指定返回 `side_conflict`”规则——清理只删确定属于已消失连接/会话的映射，保留 `cwdOwners` 冲突判定所需记录（若无法确认安全清理项，宁可只对 `sessionSide`/`terminalSide` 做严格对账，`cwdOwners` 仅加规模监控计数——实施时以 `side-panel-routing.test.ts` 全绿为准，ADR 记录此保守边界）。
     - Router `forwarded`（`sides.ts:1812,2166`）改为带 `deadline` 的账本条目（超时值与 ADR-0053 的 `sideCall` 分级超时一致），由统一超时定时器/扫描清理；超时与断连时的对外回错在 ADR-0053 第 6 条闭环，本 ADR 保证 Hub 侧 `forwarded` 及对应账本集合**不因缺 reply 而在活管道内无限增长**。
   - **`previousCliSessionIds` 有界（不削弱占用判重）**：每次 `/clear`/`/new`/fork append（`manager.ts:568-584`）改为保留**最近 512 个完整字符串 id**（硬上限 512，超出 `slice(-512)`）；**不使用布隆过滤器等概率摘要**（避免假阳性误判某会话正被占用）；512 个 id 每会话只占几十 KB 内存/磁盘 JSON，既消除无限增长，又不丢失正常生命周期内用于 `otherOwner`/`ownsConversation` 判重的近期历史（极端超 512 次切换的极老 id 不再参与互斥判重——在 ADR 后果写明这一极端边界）。补迁移兼容测试：旧记录数组超过 512 时截断保留末尾 512 且 JSON 可正常往返（对应 `registry`/持久化测试打 `user-visible`/`contract` 按层归属）。
   - **`plain streamJsonl` 单行 `maxLineBytes = 16 MiB`（不丢文本 Part）**：`createJsonlLineSource` 的 `maxLineBytes` 在 `streamJsonl`（`transcript-stream.ts:130-141,191-192`，Codex plain 分支也走它）中显式传入 **16 MiB**（与 `.zst` 分支 `codex-jsonl.ts:162,170` 对齐）。**超限行处理规则**：
     - 对可解析的合法 JSON 行（含大 base64 图片行的正常场景，正常行远低于 16 MiB 不受影响）：若单行 JSON 文本超过 16 MiB，采用**分块流式 token/字段截断或限定字段提取**提取 `type`/消息骨架与文本字段，对大 base64 媒体字段走**既有媒体省略/按需 `tui.transcriptMedia` 回取占位**（与 `compactMedia` 同语义），保证 **Part 仍生成、文本不丢、顺序不乱**，不静默丢弃整条用户消息；
     - 若超限且无法提取任何合法 JSON 结构（如无换行的损坏二进制尾行），才丢弃该残片并计数（在 perf/诊断计数器记一次，不打含内容日志），不阻塞后续新行；遇到下一个 `\n` 后恢复正常逐行解析；
     - 在单行无换行扫描循环内部也加**字节/时间片让出检查**（现状只在换行处理分支 `transcript-stream.ts:155-161` 检查 yield），消除超长无换行缓冲的同步死循环。
   - **git `blobs` 改全局共享 LRU（去连接乘数）**：`area-files.ts:62-80,552` 的 git blob LRU 从**每连接一份 64 MiB** 改为 **Daemon 进程级共享 LRU（默认总上限 128 MiB，可配数值参数），单 blob 上限仍 `MEDIA_BLOB_MAX = 32 MiB` 不变**。多个浏览器与虚拟连接共享同一份内容寻址缓存（blob key 含 repo/oid 内容哈希，天然不会串内容）；缓存未命中只是重读 git blob，**用户看到的内容与新鲜度完全不变**（无 TTL）。补并发读取与容量淘汰单测（总驻留字节不超过 128 MiB）。
   - **`replaceUndo` 定期 prune**：`replace.ts:12,160-190` 现有上限 `undoRecords: 5` / `undoBytes: 64 MiB` / `undoMs: 1h` 不变，新增**每 5min 一次的定时 prune**（定时器 `unref` 或在 `close` 清理，空记录时无额外分配），过期块不再等到下一次 `put`/`take` 才清理。
   - **明确不做（防止“内存优化”伤到用户可见行为）**：
     - **不新增运行期按时间自动删除 `records` 已退出 TUI Session 的规则**（启动 reconcile 既有 7 天 prune 规则不变；运行期 5min `housekeepingTick` 仍只清理 transcript 已消失等既有条件），防止侧栏历史会话在 Daemon 运行中无故消失；
     - **不修改 `transcript-media.ts` 的 wire 内联图片展示规则**（单张 prompt 内联图 ≤1 MiB 保留现状，**不把内联 prompt 图改成强制懒加载**）；靠 `PartWindow` 缓存 16 MiB 字节硬上限控制服务端缓存驻留即可；
     - **不缩短 `media` nonce 的 10min TTL**（防止前端缓存 URL 过期裂图）；
     - 不改 3 个 reader `CACHE_MAX=16` 的条目数上限（只约束每个 Entry 的内部字节与生命周期）。

## 被拒绝的方案

- **第一期就实现 xterm LRU 逐出（无论 K=3 还是 K=8）**：TUI Replay 只有当前屏快照，逐出即丢本地 10k scrollback；在没有 Phase 0 内存基线证明驻留超预算前先砍用户滚屏历史，违背 measure-first。先做索引分发与共享 ticker 等零契约减负。
- **推翻 ADR-0042，进 `/tools` 也不卸载工作台（遮罩保活）**：直接推翻已 accepted 的 ADR-0042 与 `app-tool-view` 卸载测试，违背 Q3 行为保持边界，也违背 ADR-0041/0042 控制页面间隔离的初衷。
- **隐藏 tab 停止 `tm.write`、切回时靠重新 attach 补齐**：TUI attach 只恢复快照当前屏，停止写隐藏 tab 会导致切回时本地 scrollback 丢掉隐藏期间全部输出；保留 `tm.write` 只关渲染附属计算才能保历史。
- **缩短 nonce TTL（如 10min→2min）或按时间删运行期 exited `records`**：前者让前端缓存的 `/media/<nonce>` 旧 URL 404 裂图，后者让侧栏已退出会话在运行中消失，都是不可接受的隐性产品回退。
- **直接砍 `PromptIndex` 超出部分让老 prompt 永久不可跳转**：影响用户定位历史 Turn 的核心功能；必须保留流式分页扫描回退。
- **完整实现 ADR-0007 字面“256 KiB 合并等待 + seq 重传队列”**：攒批等待直接增加 key→echo 延迟，seq 重传需要额外环形重传缓冲与双端协商；本 ADR 用“缓冲全有界 + 超限暂停 + `reset` 整屏快照恢复”达到不卡死不跑偏的目标，同时保住回显延迟。
- **为慢客户端继续静默丢帧但只加客户端 watchdog 超时重连**：客户端无法区分“模型思考中无输出”与“中间被丢字节”，watchdog 会误重连或永远发现不了静默错位；服务端显式 `reset` 标记才是确定性信号。

## 后果

- **内存上界变得可计算**：
  - Daemon 每会话 ring 1 MiB、`held` ≤4 MiB（挂起后暂停增长）、`DecModeTracker.pending` ≤64 KiB；`PartWindow` 单 Entry ≤16 MiB（最多 48 Entry 且会话删除主动 drop）；`media` nonce 只存几十字节定位引用（解码缓存全局 ≤32 MiB）；git `blobs` 全局 ≤128 MiB（不再随浏览器连接数乘算）；`replaceUndo` ≤64 MiB（5min 周期清理过期）；`previousCliSessionIds` ≤512 id/会话；plain JSONL 单行解析缓冲受 16 MiB 行上限 + 时间片约束。整体消除了随连接数/文件长度/运行时长无界单调增长的结构性来源。
  - 浏览器端 `Transcript` `parts` 与索引 Map 默认在 ≤5,000 Part 内零裁剪、超过后严格有界；`loadMedia` 条目数/字节真 LRU；`useExpanded`/`<details>` 状态 Map 有界。
- **明确的体验与正确性收益**：慢客户端不再因静默丢帧出现乱码屏而只能手动刷新（自动重 attach 恢复当前屏）；切 tab 保持全部本地 10k scrollback（第一阶段）；会话内 TUI↔Transcript 来回切零重 attach 不丢滚屏；`/tools` 返回不再一次并发 N 个 attach，且回到离开前的 `mode`/Transcript 位置/文件树展开状态。
- **已接受的代价（需如实告知）**：
  - 跨 `/tools` 往返因工作台卸载，本地 10k xterm scrollback 仍不保留（只恢复 tmux 当前屏）；这是严守 ADR-0042 的直接结果。
  - 超过 5,000 已加载 Part 的超长会话往回滚越过已淘汰页时需一次游标分页请求；`PromptIndex` 超 5,000/8 MiB 后超老 prompt 跳转需一次流式扫描；`media` nonce 未命中解码缓存时需读一次文件片段——这些都是“用极小重读换严格内存上界”，在包络内（≤5,000 Part）不发生。
  - `previousCliSessionIds` 超过最近 512 个 CLI 会话 id 的远古记录不再参与 `otherOwner` 占用判重（极端边界；512 次 `/clear`/fork 才会触及）。
  - 若 Phase 3 触发 xterm LRU（默认 K=8），被逐出的更早隐藏 tab 切回时只恢复当前屏快照、丢本地 scrollback；未触发则无此影响。
  - `terminal.output` 增加可选 `reset` 字段改到 `wire.ts`，合并时触发一次 Vitest 全量测试重跑（一次性成本）。

## 证据

- xterm 驻留与卸载链：`packages/web-svelte/src/App.svelte:201-215`、`packages/web-svelte/src/shell/shell-session-tabs.svelte:19,22-48`、`packages/web-svelte/src/shell/session-tab.svelte:15-37`、`packages/web-svelte/src/tui-session/session-pane-tui.svelte:67-69,154,160,310-344`、`packages/web-svelte/src/lib/terminal-view.svelte:119,366-409,373,460,478,505,526-528,738,819-855,862-889`；测试锁定 `packages/web-svelte/src/shell/tui-tabs-persist.svelte.test.ts:156-163`；`packages/web/src/client.ts:168`。
- `/tools` 路由卸载与恢复现状：`packages/web-svelte/src/shell/app-root.svelte:33,67,100-102`、`packages/web-svelte/src/shell/app-tool-view.svelte.test.ts:85,103-114`、`packages/daemon/src/tui-session/manager.ts:1451-1530`（`screenSnapshot`/`held`）、`packages/daemon/src/tui-session/tmux.ts:245-247`（`capture-pane -p -e` 无 `-S`）、`packages/daemon/src/tui-session/runtime.ts:202`（ring fallback）、`packages/web-svelte/src/tui-session/session-pane-tui-transcript.svelte:34,52-70,129-144`、`packages/web-svelte/src/files/file-tree.svelte:120,192-198,266-269,287-293`、`packages/web-svelte/src/files/terminal-panel.svelte:73-82,305-307`、`packages/web-svelte/src/home-terminal/home-terminal-panel.svelte:330-348`。
- TUI 输出与缓冲：`packages/daemon/src/tui-session/runtime.ts:18-20,89-105,213-220`、`packages/daemon/src/area-tui.ts:42-44`、`packages/daemon/src/server.ts:1688-1691`、`packages/daemon/src/tui-session/fifo.ts:42-44,72-91`、`packages/daemon/src/tui-session/ring-buffer.ts:10-11,98-141`、`packages/daemon/src/tui-session/screen-snapshot.ts:11,24-53`、`packages/daemon/src/terminals.ts:12-15`（Shell 256 KiB buffer 与 1 MiB/128 KiB pause/resume 对照）、`packages/protocol/src/wire.ts:714,1186-1194`（`terminal.output` 形状与 `MAX_TUI_FRAME_BYTES`/`TUI_RING_BUFFER_BYTES` 常量）。
- Transcript 数据层与媒体缓存：`packages/web-svelte/src/tui-session/tui-transcript.svelte.ts:10-64,181-256`、`packages/web-svelte/src/transcript/virtual-timeline.svelte:5,98,166-254`、`packages/web/src/store.ts:107-120`、`packages/web-svelte/src/markdown/blocks.ts:73-106`、`packages/web-svelte/src/markdown/pipeline.ts:75,78-109`、`packages/web-svelte/src/markdown/sd-code-block.svelte:16-45`、`packages/web-svelte/src/markdown/markdown-details.svelte:23-26`、`packages/web-svelte/src/transcript/tool-card.svelte.ts:3-16`、`packages/web/src/media.ts:9,12-34`。
- Daemon Transcript 缓存/nonce/映射/其他缓存：`packages/daemon/src/transcript-parts.ts:27-29,78,105-131`、`packages/daemon/src/tui-hooks/timeline.ts:52,330-341`、`packages/daemon/src/codex-transcript.ts:242,250-252,563,618-627,707,761-788`、`packages/daemon/src/pi-transcript.ts:423-436,493-500`、`packages/daemon/src/prompt-index.ts:8-9,32-76`、`packages/daemon/src/transcript-media.ts:41-43`、`packages/daemon/src/area-tui.ts:156-170`、`packages/daemon/src/media.ts:53,58-60`、`packages/daemon/src/server.ts:1235-1241,1403-1410`、`packages/daemon/src/tui-session/manager.ts:568-584,886-897,1044-1051,1368-1393,2528`、`packages/daemon/src/tui-session/reconcile.ts:16,51`、`packages/daemon/src/tui-hooks/transcript-stream.ts:76-192`、`packages/daemon/src/codex-jsonl.ts:155-170`、`packages/daemon/src/area-files.ts:62-80,552`、`packages/daemon/src/replace.ts:12,160-190`、`packages/daemon/src/sides.ts:1123-1211,1323-1351,1579-1580,1668-1669,1812,1887,1937,1973-1998,2166`。
