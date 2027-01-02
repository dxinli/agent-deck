# ADR-0050：运行时性能优化总纲、规模包络与 measure-first 门禁

- 状态：accepted（2027-01-02 盘问确认；已实现）
- 关联：扩展 [ADR-0009](0009-performance-budgets.md)（性能预算与回归门禁的适用范围由 TUI 会话区扩展到整个 Session 工作台与 Daemon 运行时）；关联 [ADR-0007](0007-bounded-buffers-backpressure.md)（有界缓冲与背压的落地差距与慢端恢复闭环修订，具体见 [ADR-0052](0052-memory-and-bounded-buffers.md)）；沿用 [ADR-0011](0011-tui-only-remove-sdk.md)、[ADR-0041](0041-session-only-main-area.md)、[ADR-0042](0042-unified-tool-view.md)、[ADR-0048](0048-side-full-support-and-discovery.md)；[CONTEXT.md](../../CONTEXT.md)
- 配套切面 ADR（同一批次，均为 accepted）：[ADR-0051](0051-state-machine-and-concurrency.md)（状态机与并发互斥）、[ADR-0052](0052-memory-and-bounded-buffers.md)（内存与有界缓冲）、[ADR-0053](0053-rendering-and-interface-responsiveness.md)（渲染与接口响应）、[ADR-0054](0054-hotspot-refactoring-and-structure-guardrails.md)（结构解耦登记护栏）

## 背景

用户希望优化**整个 Session 工作台与 Daemon 运行时**，讨论范围给定为四个方向：状态机、内存占用、渲染及接口响应、代码结构；并要求先谈清“范围”与“程度”。

静态代码审计（文件与行号见各切面 ADR 的 `证据` 节）表明，四个方向都存在真实且可指认的问题，但不是均匀的：既有已证实的并发与状态矛盾（同连接并发 `attach` 监听器泄漏、`live` 与 `turn` 判据分裂、`exited` 与可 attach runtime 并存）、无界内存（`PartWindow.seen`、`PromptIndex`、`DecModeTracker.pending`、Side 映射与请求账本、每连接 64 MiB git blob 乘数）、主线程同步 I/O 与慢认领阻塞（Pi hook 同步落盘、Codex 每秒整文件读/全目录扫、Side `tail` 串行链被磁盘认领卡住 `terminal.output`），也有“接口请求与渲染调度放大”（`session.list` 无变化也换引用触发 O(T×L) 派生、`fs.watch` 两发送方互踩、`fs.changed` 无防抖 `git.diff fresh:true` 风暴）。同时，**测量尺子本身有缺陷**：`packages/e2e/perf/` 未纳入 typecheck，其中 `reconnect-burst.ts` 因调用已删除的 SDK 消息而跑不通，`tui-budgets.ts` 同进程混合测 RSS、内存增长只在开头做一次 GC 且恒 `exit(0)`；内建 `perf.ts` 存在 span 泄漏导致 20ms 看门狗永久空转和 Side handler 计时失真。

因此“程度”不能凭感觉一刀切：本 ADR 确立 **measure-first（证据决定深度）** 的总纲，规定负载、包络、门禁形式与测量基建修复方案；具体四个切面改什么、不改什么，由 ADR-0051～0054 各自收口。

## 决定

1. **目标与术语口径。** 优化对象是**整个 Session 工作台（浏览器端 Svelte 应用及其状态/渲染/请求层）与 Daemon 运行时（TUI Session 管理、PTY/FIFO/tmux、Transcript 读取、WS/HTTP 服务、Side 附着与路由、内建性能统计）**。
   - 本轮**不是**新建一个面向用户的“优化/诊断工具”产品，也不把优化范围缩成 **Tool view**（`/tools`）。Tool view 只在其卸载/恢复机制直接影响工作台运行时被涉及（见 ADR-0052）。
   - 行文与代码命名一律使用 `CONTEXT.md` 术语（Daemon、Hub、Side、Configured Side、TUI Session、External terminal conversation、Transcript、Part、Tool card、Permission request、Hook Event、Turn、Session tab、Main area、Side panel、Bottom panel、Pane、Pane sheet、Split view、Shell Terminal、HOME Terminal、Tool view、Tools、Side selector、Grace period、Routing class 等）；**不用“工具”指代整个工作台**（“工具”仅指 `Tools` 入口、`Tool view` 或领域已有的工具调用含义），不把 Daemon 称作 server/backend。注意 `CONTEXT.md` 的 **Activity** 是“`running`/`needs_input`/`idle`/`exited` + 是否 attached”的汇总信号，而 `tui.state.activity` 字段是 hook 活动摘要字符串——本文与配套 ADR 用 `` `tui.state` 的 `activity` 摘要字段 `` 指后者，不与 **Activity** 混淆。

2. **外部行为、协议与不变量边界（方案 1：行为保持型优化，附显式列明的小范围例外）。**
   - 默认不改变用户可见核心功能集合、`CONTEXT.md` 领域语义、既有 `ClientMessage`/`ServerMessage` 字段语义与 Hub/Side 协议既有语义；允许调整内部代码结构、状态组织、内存/缓存策略、组件挂载与渲染调度、接口请求时机/并发/去重/批处理。
   - 所有明确改变可观察时机或拒绝边界的例外**只允许**在配套 ADR 已列出的范围内发生，并在对应 ADR 写清取舍：
     - ADR-0051/0052：`exited` 与可 attach 状态统一同源（保留既有 5s 退出宽限与退出测试的用户可观察预期）；FIFO/PTY 管道故障在 tmux pane 仍存活时不误判 `exited`；并发 attach 不再重复投递输出。
     - ADR-0052：`terminal.output` 新增**唯一一个**可选响应字段 `reset?: true`（慢监听/`held` 超限自动 Replay 恢复；旧客户端忽略后表现为画面暂停而非字节错位）；`/tools` 返回懒 attach 并恢复离开前的 `mode`/Transcript 游标与滚动锚点/FileTree 展开集合；会话内 TUI↔Transcript 切换改为隐藏保活 xterm；包络外（>5,000 parts 已加载窗口）淘汰远端旧页按游标回拉；被逐出 xterm（仅第二阶段触发时）只恢复当前屏快照。
     - ADR-0053：断线期间未显式 `queueOffline: true` 的请求立即以 `"disconnected"` 拒绝（不再跨断线补发），`onDown` 同步置 `"reconnecting"`；关键交互读请求默认 15s 超时（走组件既有 `error` 分支）；在线 Side 只读请求默认 12s 超时；`fs.write` 新增 32 MiB 上限返回既有 `too_large`；Side 远端 git 单次转发输出 16 MiB 原始字节上限返回 `too_large`（本机 git 不变）；Pi context 显示缓存 500ms 防抖落盘与 registry 非关键 `commit()` ≤100ms 合并落盘的短窗口强杀丢失边界；`tui.state` 仅 `activity` 摘要变化 ≤100ms 合并（核心状态字段 0ms 即发）。
   - **协议默认零变更**：不改既有字段类型与必填性，不改 `side-routes.ts` 声明的 **Routing class**，不改既有错误码语义、不新造前端有特殊分支依赖的错误码；保持 `SIDE_SCHEMA = [2,2]` 不变，不写新旧 schema 混跑的双套降级分支；不预设新增 `ClientMessage.type` 的许可（本轮未批准任何新消息 `type`）。允许新增可选响应字段的只有 ADR-0052 的 `terminal.output.reset?: true` 一处。若后续确需新增 `ClientMessage.type` 或改 `SIDE_SCHEMA`，必须另立 ADR 说明 `unknown_type` / schema 不兼容处理与评审结论，不得默认扩权。
   - **仓库不变量全部保留**：会话区是真实 TUI 终端、禁止抓屏生成语义；PTY + tmux 是唯一输入与持久化路径，停 Daemon 不杀 tmux（管道修复也不得杀 tmux）；Terminal size 只有单一来源（ATTACH PTY 最新尺寸胜出，resize 节流只合并窗口、永远应用最新尺寸）；Transcript 只读（不改写、不删除、不重命名 CLI 的 JSONL，所有索引/缓存/超限省略都只在内存或响应层处理）；Hooks 永不阻塞 TUI（失败降级，Pi context 异步化进一步强化此条）；缓冲有界；Session 只有 TUI Session 一种形态（无 `kind` 字段、无 SDK 会话残留）；新增 CLI 只走 `CliAdapter` + 能力表（本轮不新增 CLI）。

3. **规模包络、参考硬件与 5 条基准旅程。**
   - **运行形态优先级**：第一优先级是 **Hub 本机**（WSL2 中的 Daemon + 本机 `Host-local browser`）；Side（WSL/Docker/SSH）与 `Remote browser` 要求协议兼容、结果正确、且多 Side 在线与扇出不能拖垮 Hub。跨机网络自身的传输延迟不计为 agent-deck 的性能退化。
   - **规模包络**（包络内必须达到门禁；包络外允许降速或触发有界降级，但不得崩溃、不得无界涨内存）：
     - 同时连一个 Hub 的浏览器：**1–2 个**；
     - 就绪 Side 数：**Hub 本机 + 至多 3 个就绪 Side**；
     - 同时高吞吐输出的 TUI Session：**3 个**；
     - 累计打开并来回切换的 **Session tab**：**12 个**；
     - 单会话 **Transcript**：约 **5,000 个 Part** / JSONL **50 MB** 量级；
     - 单 `Repository` git status 变更文件数：**2,000 个以内**。
   - **参考硬件**：记录基线时以 **WSL2 8 vCPU / 16 GB 内存配额**为默认参考配置；每次实测必须在基线记录里写明真实 CPU/内存配额、Node 版本、Chromium 版本与内核版本（不同硬件之间只与各自同机基线比较，不跨机器直接比绝对值）。
   - **Phase 0 必测的 5 条基准旅程**：
     - (a) 单会话 TUI 高频重绘 + 按键回显（沿用 ADR-0009 的 24×80 @ 30fps、8 MiB 突发、key→echo p95、output→paint、重连与 Replay 首屏、390×844 手机视口）；
     - (b) 3 个 TUI Session 并发输出下切换 Session tab、Split view、开合 Side panel / Bottom panel 时的长任务、帧间隔、WS 消息量与请求延迟；
     - (c) 长 Transcript（5,000 Part / 50 MB JSONL）模式滚动与流式追加的内存曲线、滚动帧间隔与 long task；
     - (d) 工作台 ↔ Tool view 往返 10 次后的恢复耗时（含懒 attach 后首屏可用时间）与内存回落；
     - (e) Hub + 3 个就绪 Side 同时有会话与 Hook Event 时的 WS 广播扇出字节/帧数、会话列表与面板刷新、请求-响应 p95。

4. **Measure-first 流程与硬门禁（不预编无实测依据的绝对毫秒数）。**
   - **分期准入**：流程固定为 **Phase 0（修尺子、测基线、填基线表）→ 评审确认绝对预算 → Phase 1/2 优化代码实施 → 同机对比验收**。**Phase 0 基线表未实测填入、校准后的绝对预算未经确认前，不允许合入 Phase 1 的优化代码**（纯测量基建修复、纯保护网测试与已证实的测量/看门狗泄漏修复本身属于 Phase 0 的“修尺子”，允许先行）。
   - **硬门禁（全部满足才算通过）**：
     1. **相对退化门禁**：各基准旅程关键指标 p95 相对同机 Phase 0 基线**退化 >10% 不通过**；退化在 **>5% 且 ≤10%** 区间必须在验证记录里写明原因（如同期合入的功能改动、硬件噪声说明）。
     2. **有界性 / 内存回落门禁**：工作台 ↔ Tool view 往返 10 次及 Session tab / Side 切换压测中，驻留内存（Daemon RSS、强制 GC 后 JS heap）**不得逐轮单调爬升**，且**第 6–10 轮均值相对第 1–5 轮均值增长 ≤10%**；RingBuffer、输入队列、`held` 暂存、`DecModeTracker.pending`、客户端队列、`fs.watch` path 数、Transcript 数据窗口与各类缓存必须有**硬上限**并有自动化测试证明触顶不崩、行为符合对应 ADR。
     3. **长任务门禁**：流式与基准交互期间**不得持续出现 >50ms 的 long task**（沿用 ADR-0009 原则；单次偶发需结合 CDP/CPU profile 归因，连续出现或 p95 帧间隔越线即视为不通过）。
   - **Phase 0 基线表模板**（Phase 0 实测后回填，不预填估计值）：

     | 旅程 | 指标 | Phase 0 实测中位数（3 次） | 校准后绝对预算 | 相对退化红线 | 实测环境记录 |
     |---|---|---|---|---|---|
     | (a) TUI 重绘与回显 | key→echo p95、output→paint p95、8 MiB 突发恢复耗时、Replay 首屏、重连耗时、>50ms long task 数 | key→echo p95 41.9 ms（30fps 负载下 41.3、painted 57.1）；output→paint p95 18.9 ms；8 MiB 突发 766 ms；Replay 首屏中位 125.9 ms（最差 130.5）；重连中位 58.8 ms（最差 59.4）；390×844 output→paint p95 17.9 ms；>50ms long task 0；内存 10 轮窗口 PASS（RSS +0.1%、daemon heap +0.4%、page heap +0.6%，非单调） | key→echo p95 ≤46.1 ms（负载下 ≤45.5、painted ≤62.9）；output→paint p95 ≤20.8 ms；突发 ≤843 ms；Replay 首屏中位 ≤138.5 ms；重连中位 ≤64.7 ms；手机 ≤19.7 ms；long task 0（持续即失败）；内存 6–10 vs 1–5 ≤10% 且不单调 | p95 退化 >10% | E1（见注） |
     | (b) 多会话与面板并发 | long task 数与最大时长、输入/切换响应 p95、每秒 WS 消息数与字节、接口 p95 | 切换 Session tab p95 91.6 ms；帧间隔 p95 16.8 ms；侧/底面板开合均值约 47/50 ms；WS 184 msg/s、373 KiB/s；接口 overall p95 187.5 ms；>50ms long task 0（max 0）；内存 10 轮窗口 PASS（browser heap +0.3%、daemon RSS +0.1%、heap +0.1%） | 切换 p95 ≤100.8 ms；帧间隔 p95 ≤18.5 ms；接口 p95 ≤206.3 ms；long task 0（持续即失败）；内存 6–10 vs 1–5 ≤10% 且不单调；WS 每秒量级仅记录参考、不设退化红线 | p95 退化 >10% | E1（见注） |
     | (c) 长 Transcript | 滚动帧间隔 p95、追加 long task 数、强 GC 后 JS heap、parts/Map 驻留条数 | 初始加载 247.2 ms；滚动帧间隔 p95 66.7 ms；追加 render p95 56.2 ms（transcript.changed 后到 DOM，广播延迟另记）；5,000 Part/50 MiB，强制 GC 后 browser heap 约 45.1 MB（6–10 vs 1–5 +0.2%，非单调）；>50ms long task 61 次、max 126 ms（每次滚动 10 个，基线门禁 FAIL） | 初始加载 ≤272 ms；滚动帧间隔 p95 ≤73.4 ms；追加 render p95 ≤61.8 ms；heap/内存窗口 ≤10% 且不单调；持续 >50ms long task 0（当前基线不达标，Phase 1/2 目标：消除长 Transcript 滚动/追加的 sustained long task） | p95 退化 >10% 且内存有界 | E1（见注） |
     | (d) 工作台 ↔ Tool view 往返 | 恢复首屏可交互 p95、第 6–10 轮 vs 第 1–5 轮内存均值差、是否单调爬升 | 恢复首屏可交互 p95 315.4 ms（单轮中位约 283–293 ms）；Daemon RSS 6–10 vs 1–5 +0.2%、强 GC heap +0.1%；browser 强 GC heap +5.3% 但 10 轮单调爬升（该 run 基线门禁 FAIL）；>50ms long task 6 次、max 52 ms（一次运行出现连续轮次，基线门禁 FAIL） | 恢复 p95 ≤346.9 ms；内存 6–10 vs 1–5 ≤10% 且不单调（当前基线 browser heap 单调，不达标）；持续 >50ms long task 0（当前基线偶发连续，不达标） | 恢复 p95 退化 >10% | E1（见注） |
     | (e) 多 Side 扇出与接口 | WS 广播字节/帧数、会话列表与面板接口 RTT p95、Daemon ELU/ELD p95、daemon 自身 RSS | 窗口约 35 s 内浏览器 WS 广播 1,668 帧 / 3,633,435 B（≈3.46 MiB；本机侧主要为 terminal.output，3 Side 侧主要为 Hook Event 广播）；RTT p95：session.list local 4.8 ms / Side 6.5 ms、fs.list 1.2、git.status 175.7、work.list 1.3、databases.list 834.4、tui.transcript 1.8、transcriptPrompts 1.2；Daemon ELU/ELD：Hub ELD excess p95 1.08 ms / ELU 8.9%，Side ELD 0.85–0.95 ms / ELU 5.4–5.6%；Hub RSS 129.9 MB（强 GC heap 24.8 MB），3 Side RSS 合计 395.6 MB（heap 合计 73.4 MB）；>50ms long task 0；内存 10 轮窗口 PASS（各指标 6–10 vs 1–5 增长 ≤+2% 且非单调） | 广播帧 ≤1,835 / 字节 ≤3,996,779 B；RTT p95：session.list local ≤5.3 ms / Side ≤7.2 ms、git.status ≤193.3 ms、databases.list ≤917.9 ms；Hub ELD excess p95 ≤1.2 ms；Hub RSS ≤142.9 MB、Side RSS 合计 ≤435.2 MB；内存窗口 6–10 vs 1–5 ≤10% 且不单调；持续 >50ms long task 0 | p95 退化 >10% | E1（见注） |

     **Phase 0 基线记录（2027-01-02 实测，短档）**
     - **环境 E1**：WSL2 Ubuntu 24.04.5 LTS；kernel `6.6.87.2-microsoft-standard-WSL2`；AMD Ryzen 7 8745H（16 logical CPUs）；19.5 GB RAM；cgroup `cpu.max` 不可读（null）、`memory.max` = max；Node `v24.22.2`（V8 `13.6.233.17-node.63`）；Chromium `159.0.8154.6`（headless）；tmux 3.4；git 2.43.0。注：ADR §3 的默认参考为 8 vCPU/16 GB；本机实际为 16 logical CPU/19.5 GB，绝对值只与本机基线比较，不跨机器比较。
     - **实测命令与口径**：`npm run test:perf -- --suite all --runs 3 --duration-min 1 --label phase0 --write-baseline .vitest/perf/baseline.json`（非 `--quick` 短档；seed 219、latency-ms 15、keys 40、kbps 0、webRoot `packages/web-svelte/dist`）。旅程 (a) 的 1 分钟短档代替默认 10 分钟全量档（每 worker 内部 3 次交互运行并合并原始样本；内存窗口 10 轮 ×6 s）；旅程 (b)(c)(d)(e) 各为 3 个独立拓扑/子进程 run，指标取 3 次中位数（(e) 的 30 次中位数为 3 个 run 的中位数）。基线文件与原始报告位于 git-ignored `.vitest/perf/`。
     - **校准口径与门禁自证**：p95/RTT/帧/耗时类预算 = 3 次中位数 ×1.10 向上取整（见上表）；内存固定为 6–10 轮均值相对 1–5 轮增长 ≤10% 且不得逐轮单调爬升；long task 固定为不得持续 >50ms（同阶段 ≥2 个，或任意两个连续阶段出现即失败；单次偶发仅 WARN 并要求归因）。`--self-check`（含合成 fixture 确定性自检）通过；同一命令加 `--baseline .vitest/perf/baseline.json` 复跑，相对退化门禁 PASS（0 failed / 1 warn，退化 6.3% 的 `a.outputToPaintP95` 落在 >5%≤10% 区间，按规则记录为同机噪声）；`--inject-regression` 注入 11% 相对退化时 exit 1（`gate FAIL 1.110x`）。
     - **Phase 0 基线发现的当前实现问题（后续 Phase 1/2 修复目标）**：当前未优化代码未满足全部绝对门禁——(c) 长 Transcript 滚动每次加载旧页产生 10 个 >50ms long task（max 126 ms，且内存窗口通过）；(d) 3 个 run 中 1 个出现 browser forced-GC heap 10 轮单调 +5.3%（6–10 vs 1–5 仍 ≤10%），并偶发连续轮次 >50ms long task（max 52 ms）；(e) 复跑时个别 run 的 Side heap 单调爬升（+2% 以内、6–10 vs 1–5 ≤10%）；(a)(b) 全部绝对门禁通过。这些作为 Phase 1/2 的优化验收目标。

5. **数据新鲜度与不可见降级的统一边界（供 0052/0053 引用）。**
   - **禁止裸 TTL 陈旧缓存**：面向用户展示的 `session.list`、git、文件、Databases 等数据不引入“固定 TTL 内允许返回旧数据”的缓存；坚持**事件失效 + ≤100ms 微批窗口合并去重 + 过期/乱序响应丢弃**。纯缓存容量淘汰（如 git blob LRU 缩小、PartWindow 字节超上限淘汰）不属于 TTL 陈旧——未命中只是重读最新数据，允许。
   - **不可见降级必须无感追平**：当前不可见的面板/Transcript/终端附属工作可暂停或降频，但重新可见时必须立即追平最新状态（不可见期间只记 dirty，回可见立即补拉一次或应用积压），不允许用户切回去先看几秒旧画面。
   - 终端输出本身的背压例外只按 ADR-0007 精神与 ADR-0052 的 `reset` 恢复闭环处理（超限暂停并整屏恢复，不静默字节错位）。

6. **测量负载与门禁执行方式（合成确定性负载为主，本地门禁不进 CI）。**
   - **确定性合成负载**：门禁对比只使用固定随机种子、可复现的合成负载——合成 PTY 字节流（复用/扩展 `fake-tui.mjs`，30fps 24×80、`0x07` 8 MiB 突发，可选合成 Hook Event 模式）、预生成固定 JSONL（50 MB / 5,000 Part 量级）、预生成合成 `Repository`（2,000 变更文件）、可控本地多 Side（见第 8 条）。**真实 `claude` / `codex` / `pi` 只做少量链路冒烟核对，其耗时/输出数字一律不进 p95 门禁对比**。沿用 ADR-0009“同机 3 次取中位数”。
   - **本地门禁命令**：提供统一入口 **`npm run test:perf`**（例如 `npm run test:perf -- --suite tui|workbench|sides|all --baseline <file>`）。规定：
     - **性能敏感路径改动合并前**与 **release 前**，必须在参考环境本机跑过 `npm run test:perf` 对比基线，并把对比摘要（指标、基线值、本次中位数、比值、PASS/FAIL、机器信息）写入验证记录/PR 描述（描述用标题，不引用 issue/PR 编号）；
     - **不加入 GitHub Actions 的 PR 必过检查，不加入 `npm test`（Vitest 全量），不加入 Playwright BDD 关键旅程 E2E**（共享 runner 抖动大；仓库 E2E 本来就不进 CI）；
     - CI / `npm test` 只跑不依赖 GPU/帧率的确定性逻辑测试（上限、LRU、状态机转换、合并窗口与乱序守卫等，用注入时钟/fake timers）。
   - **口径声明**：合成基准用于比较 agent-deck 自身改动前后的差异，不宣称等于真机 GPU/字体/IME 下的绝对体感；真机 GPU/输入法/字体表现仍是最终体验依据（沿用 ADR-0009）。

7. **观测埋点与数据卫生（开发者向，不新建用户侧性能 UI）。**
   - **新增的高开销细粒度统计/采样默认关闭**：开启方式走环境变量/启动参数或测试钩子；**关闭时热路径不得新增 JSON 序列化、额外定时器或大对象分配**（O(1) 数值自增除外）。**既有 `performance.monitor` 保持现状默认 `true` 不变**（它是已有设置默认行为，且修好其泄漏后就是现成的 ELD/RSS/handler 数据源；本条“默认关闭”只约束新增细粒度埋点）。
   - **读取通道零 `wire.ts` 变更、零新 WS 消息**：浏览器侧在关键路径用标准 User Timing API（`performance.mark`/`performance.measure`）或测试钩子暴露统计，由 Playwright `page.evaluate` 直接读取算 p50/p95/max；long task 用 `PerformanceObserver`；内存用 CDP `Runtime.getHeapUsage` / `HeapProfiler.collectGarbage` 与 DOM 节点/监听器计数；**不使用现有空闲的 `perf.client` 打点通道，不新增 `ServerMessage`，不新建 Settings 性能面板**（现有 Settings 性能页与恒空的客户端表本轮不改 UI）。
   - Side 的 `perf.report` 由压测脚本**直连各本地 Side 的 loopback WebSocket** 读取——**不改 `side-routes.ts` 里 `perf.report`/`perf.client`/`perf.clear` 的 `HUB` Routing class**。
   - **产物不入库、不含隐私**：CDP trace、原始样本 JSON、基线报告目录统一写到 **`.vitest/perf/`**（已被 `.gitignore` 忽略），不再在系统临时目录遗留 `mkdtemp` 根目录；只有评审确认后的基线汇总表回填到本 ADR 第 4 条的表格（或随本 ADR 引用的精简汇总文件）并提交。所有性能快照只含计数、尺寸、耗时与阶段标签，**不含终端文本、文件内容、Transcript 正文或任何 token/凭据**。

8. **测量基建修复方案（Phase 0 的组成部分，全部落地后才算尺子可用）。**
   - **修 `perf.ts` 自身失真与泄漏（纯 Daemon 内部改动，不改 `wire.ts`）**：
     - `SPAN_MAX` 覆盖全部实际使用的 span 名（`side.start`、`side.install`、`side.spawn`、`side.firstFrame`、`worktree.list`、`session.scan`、`session.scanAll`），并在 `perf.ts` 内部给未列名 span 一个**默认兜底超时（30s）**（不为此修改 `wire.ts` 的 `PerfSpanName` 联合类型）；
     - `packages/daemon/src/server.ts` 中 `worktree.list` / `session.scan*` 开启 span 的位置全部用 `try/finally` 保证 `sp.end()` 必执行，消除 `open` Map 残留导致 **20ms stall watchdog 永久空转**的泄漏（附带修掉性能监控自身拖慢主线程的 bug）；
     - `CMDS` 白名单补 `"tmux"`、`"codex"`、`"pi"`（使这些子进程不再全记为 `"other"`）；
     - `queue` 计时口径在文档/注释中如实说明（目前主要反映 `JSON.parse` 到 `request()` 前的间隔），Side 请求的真实端到端耗时由压测脚本在客户端侧测 RTT 取得，不依赖 `forward` 写入即返回的 `handlers` 计时；
     - `retainedBytes` 等历史死 gauge 字段在返回类型中保留不删（守 contract），仅在注释/ADR 注明其为历史保留字段。
   - **改造 `packages/e2e/perf/tui-budgets.ts`（覆盖旅程 a 与 TUI 内存/突发/重连/手机视口）**：
     - daemon 起在**独立子进程**中运行（压测控制与 TCP 延迟/断连代理不占 daemon 事件循环），分别记录 **daemon 进程自身 RSS** 与 **子进程（tmux、fake CLI）RSS 之和**，主门禁看 daemon 自身 RSS 与强制 GC 后 heap；
     - **每个内存对比采样点都先执行 `HeapProfiler.collectGarbage` 再读 `heapUsed`**（修掉只在开头 GC 一次就比首尾 `heapMB` 的失真），内存回落按第 4 条第 6–10 轮 vs 第 1–5 轮规则判定；
     - 清除已废弃的 `createDaemon` `query` / `settingsFile` 等多余参数；保留 `--runs`（默认 3 取中位数）、`--duration-min` 两档（提供约 60s 快测档与 10min 全量档）、8 MiB 突发、3 会话并发与 390×844 手机视口检查；
     - 支持 `--baseline <file>`（读入基线 JSON 做第 4 条相对门禁判定）与 `--out <dir>`（默认输出到 `.vitest/perf/<run>/`，清理自身临时运行目录）；门禁不通过或脚本异常时 **`process.exit(1)`**（消灭恒 `exit(0)`）。
   - **原地重写修复 `packages/e2e/perf/reconnect-burst.ts` 为 TUI-only 工作台综合基线（覆盖旅程 b/c/d/e，消灭跑不通的脚本）**：
     - 移除所有已删除的 SDK 调用（`session.create`/`session.prompt`/`session.subscribe`）与失效的 IndexedDB `viewMeta`/`viewData` store 断言（`view-cache.ts` 现状只有 `"meta"`/`"list"` 且只缓存 Hub 会话列表）；负载与重同步断言改为 **TUI-only 消息模型**（`tui.create`/`tui.attach`/`tui.detach`、`session.list` 的 `since`/`version` delta、`tui.transcript` 分页与 `tui.transcriptPrompts`、面板 `git.status`/`git.diff`/`work.list`/`machine.list` 等请求）；
     - 完整复用其已有资产：限速 TCP 代理（令牌桶 + pause/resume 窗口）与 `cut()` 断连、CDP `Profiler.start` CPU 采样、强 GC 后驻留堆/DOM 节点/监听器统计、按消息类别统计字节、`exit(1)`/`exit(2)` 真失败退出码框架；
     - 浏览器侧场景驱动覆盖：12 个 Session tab 切换、Split view、Side/Bottom panel 开合（旅程 b）；5,000 Part 长 Transcript 滚动与流式追加（旅程 c）；工作台 ↔ `/tools` 往返 10 次（旅程 d）；多 Side 并发事件与面板请求（旅程 e）。
   - **合成负载源扩展**：
     - `packages/e2e/perf/fake-tui.mjs` **原地增加可选 hook 模拟模式**（默认不带该参数时保持原有纯 30fps/8 MiB 行为不变）：按固定种子向所属 Daemon 的本机 hook HTTP 端点 POST 合成 Hook Event（`UserPromptSubmit`/`PreToolUse`/`PostToolUse`/`Stop`/`Notification` 等，形状符合 CLI adapter 契约），配合预生成的固定 JSONL 文件触发真实的 hook → `tui.state` → `transcript.changed` → `session.list` 链路，不需要真 CLI 登录；
     - 预生成固定 JSONL（50 MB / 5,000 Part）与合成 git 仓库（2,000 变更文件）由共享 fixture 生成脚本产出到临时运行目录（种子固定、可重复生成，见 ADR-0054 登记表）；
     - **多 Side 负载**：复用 `docs/testing.md` 确立的本机多 Side seam（`createDaemon` + `createSides` + `runSide` 或真实子进程 Side Daemon + 本地 attach），在独立临时 config 目录与独立 loopback 端口起 **3 个本地 Side** 并真实附着到 Hub——不依赖真实 SSH 主机或 Docker 容器，各 Side 的 `perf.report` 由脚本直连其 loopback WS 获取。
   - **纳入 typecheck 与脚本入口**：
     - 将 `packages/e2e/perf` 加入 `packages/e2e/tsconfig.json` 的 `include`，使 `npm run typecheck` 正式检查这些脚本（杜绝 API 删除后坏脚本长期漏检）；
     - 根 `package.json` 新增 `"test:perf"` script；**不改** `npm test` 的测试集合，不改 `.github/workflows/*` 增加 perf 必过 job，不改 Playwright BDD 配置把 perf 拉进 E2E。
   - **Phase 0 前置准备步骤（写进执行清单，本 ADR 阶段不执行）**：当前 worktree 无 `node_modules`，正式测量前必须依次完成 `npm install`、`npm run build`（生成 `packages/web-svelte/dist`）、确认系统 `tmux` 可用、`@playwright/test` 对应 Chromium 可用（检查 Playwright 浏览器缓存），并记录第 3 条的硬件/版本信息。

9. **分期路线图（程度由证据和阶段门禁决定）。**
   - **Phase 0 — 尺子与基线**：第 8 条测量基建修复 + 补齐关键链路 User Timing 标记（挂在 ADR-0054 登记的协调器 seam 上）+ 第 1 批并发/状态保护网测试（只加测试不改行为，ADR-0051/0052 指定的保护网除外）→ 跑出 5 条旅程基线 → 回填本 ADR 基线表并确认绝对预算。**出口条件**：基线表完整、门禁脚本在人为注入退化时能非零退出（自证门禁有效）。
   - **Phase 1 — 正确性交叉的高风险缺陷与无界增长优先**：并发 attach 监听器泄漏（S1/0051）、`live`/`turn` 矛盾与生命周期相位同源（0051）、`inFlight` 键命名空间混用与轮询堆积（0051）、管道故障误判 `exited`（0051）、`fs.watch` 互踩与 watch 预算（0053）、`fs.changed` 风暴与乱序覆盖（0053）、无界内存清单（0052）、慢客户端字节错位改 `reset` 恢复（0052）、主线程同步 I/O 热点与 Side `tail` 阻塞/无超时/无背压（0053）。
   - **Phase 2 — 调度、扇出与驻留结构收敛**：终端 attach/replay 纯 TS 控制器与 `/tools` 懒 attach/视图恢复（0051/0052）、TUI↔Transcript 隐藏保活（0052）、Transcript 数据层 `$state.raw`/增量 memo/5,000 窗口（0052）、`session.list` 客户端引用稳定与 Map 索引及 ≤100ms 合并（0053）、`tui.state` 纯 `activity` 摘要合并与 `session.list` 序列化复用（0053）、缓存预算收敛（0052）、登记的纯逻辑抽取与恒空 plumbing 清理（0054）。
   - **Phase 3 — 仅在实测触发时才做的预留项**（未触发则在 ADR 中保持“未启用”，不得提前实施）：
     - Session tab xterm **LRU 驻留逐出**：仅当 Phase 0/2 同包络实测证明驻留内存或 WebGL 上下文数量超预算时启用，默认上限 K=8（ADR-0052 详规）；
     - **Markdown / Shiki 流式高亮管线重写**：仅当旅程 c 实测证明 `remend`/unified/Shiki 是持续 >50ms long task 的主因时另立小项优化（ADR-0052 只先修引用稳定与数据层）；
     - **Side 虚拟连接拓扑收敛（每 Side 单控制连接）**：仅当旅程 e 实测证明在 1–2 浏览器包络下 O(B) 管道扇出仍是主瓶颈时另立 ADR（默认不做，ADR-0053）。

10. **测试纪律（遵守 `docs/testing.md` 与 `vitest.tags.ts`，所有切面通用）。**
    - **先补保护网再改高风险簇**：改高风险状态机/缓冲/attach 前，先用**当前实现**补齐高危边界的可观察行为测试并跑绿（并发交错 attach 重复输出、attach 中断与重连 replay 并发、慢监听触顶、Side 断线期事件后重连、迟到乱序响应、hook 事件序列下 `live`/`turn` 不变式等）；**优先扩展同行为的既有测试文件**，只有新模块才建新测试文件。
    - **测可观察行为，不测内部实现**：断言公开输入对应的输出、发出的消息/命令列表、落盘文件或渲染 DOM；**不 spy 私有函数调用次数、不断言组件内部 `$state` 字段名**。新抽出的纯 TS 模块（属于新模块）可建新测试文件，断言其公开输入 → 公开输出/副作用描述。
    - **keep-group tag 按真实后果打，绝不硬凑**：`user-visible`（触顶不卡死会话、合并不丢尾部输出、逐出/重 attach 后恢复、慢客户端不拖累他人等——坏了用户被卡住或静默丢输出）、`contract`（wire / Side 帧形状、`terminal.output` ≤192 KiB 原始切分与 ESC 边界、可选 `reset` 字段形状等包间边界契约）；修复真实 bug 时在对应 `it`/`describe` 上**累加** `regression`（文件级仍保留 `user-visible` 或 `contract`）。禁止产生未打 tag 的测试文件（`npm run test:untagged` 预期为空）。
    - 计时与窗口测试一律用 **fake timers / 注入时钟**，不写真实 `sleep` 脆弱测试；不为覆盖率写测试；PR 描述逐张说明新测试覆盖的风险（用标题描述，不引用编号）。
    - **既有用户可观察断言不删除、不弱化**；仅在测试直接断言被本 ADR 明确允许调整的内部白盒时序（如 `/tools` 返回隐藏 tab 立即 attach、切 Transcript 必须发 `tui.detach`）时改写为等价的新契约断言，并在 PR 中逐项列出。Playwright E2E **只保持 `docs/testing.md` 关键旅程幸福路径**，本轮状态机/内存边界不塞进 E2E；性能门禁走 `npm run test:perf`。

11. **回退与开关纪律（单路径替换为默认）。**
    - 状态机收敛、协议解析、渲染/请求管线、结构解耦一律**单路径直接替换**，**不保留新旧两套状态机或渲染管线并存**，也不做用户可切换新旧实现的设置项。
    - 允许保留为可调配置的只有**数值型资源/时间预算参数**（如驻留 xterm 上限、PartWindow 字节上限、Transcript 窗口 parts 上限、RingBuffer/缓冲与 `held` 上限、慢监听 `bufferedAmount` 阈值、合并窗口毫秒数、Side 管道缓冲阈值等，均在本组 ADR 给出默认值）：设合理默认值，复用现有环境变量 / 内部 settings 读取通道，**不新建设置 UI 分组**（若写入现有 Settings 类型需保持向后兼容默认值，非必要不新增 settings 字段，优先环境变量/常量默认）。
    - 极个别风险极高的改动若确需临时布尔回退开关，必须在对应切面 ADR 或 PR 描述写明**默认走新路径、旧路径的删除条件与清理期限（最迟下一个 release）**，不允许无限期并存。
    - **文档真实性（Q2/Q8 约束）**：本 ADR 与配套 ADR 在评审前保持 `draft`；实现合入并经测试与测量验证后才按仓库惯例更新状态（本批次已实现并更新为 `accepted`）。**在代码落地前，不把 `docs/architecture/*` / `docs/reference/*` 的既有行为描述改写成目标态**，只按本轮约定在指定架构文档头部放本 ADR 的提案指针；`CONTEXT.md` 不新增工程内部术语（本次未产生新业务领域名词）。

## 被拒绝的方案

- **把优化对象缩成 Tool view（`/tools`）**：四个方向（状态机、内存、渲染及接口响应、代码结构）的主要矛盾分布在 TUI Session 生命周期、WS 扇出、Transcript 数据层、`session.list`/`fs.watch`/`git` 面板链路、Side 路由与主线程 I/O，局限 `/tools` 会漏掉绝大部分热点。
- **新造一个内置“性能/优化诊断工具”产品**：本轮目标是优化运行时本身；新建诊断 UI/协议流会扩大范围与维护面，测量只需要开发者钩子与本地脚本。
- **无基线直接全面重构（含把 17 个 shell slice 全改 reducer、所有大文件按行数拆小）**：违反 measure-first 与 AGENTS.md 测试/结构风险控制，纯结构改动无法证明性能收益却带来高回归面（详见 ADR-0054）。
- **在 ADR 里预填一套编造的绝对 ms/MB 预算**：未实测的数字在 WSL2 环境下不可信；改用“相对基线退化 + 有界性不变量硬门禁 + Phase 0 实测回填表”。
- **用真 `claude`/`codex`/`pi` 模型输出作为 p95 门禁负载**：模型每次输出长度与节奏不同，噪声会淹没 10% 量级的代码优化信号；真 CLI 只做冒烟。
- **把性能门禁加进 GitHub Actions PR 必过检查或 `npm test`**：共享 runner 性能抖动大且本仓库 E2E 不进 CI；本地参考机 3 次中位数对比更可靠，确定性逻辑断言交给既有 Vitest。
- **允许秒级 TTL 缓存换取接口数字好看**：违反“用户可见交互语义不变”，用户会看到旧列表/旧文件状态；只允许事件失效与 ≤100ms 微批合并。
- **改 `SIDE_SCHEMA` 或引入新旧 Side 双路径兼容分支**：`[2,2]` schema 机制本就明确不做旧 Side 降级分支，加双路径只会同时加重状态与测试复杂度。

## 后果

- **正面**：性能目标从“感觉变快/变干净”变成可复现、可阻断退化的工程闭环；Phase 0 先修测量监控自身的 span 泄漏与脚本失真，避免在错误的指标上优化；各切面只承诺有证据或有明确状态矛盾的热点，范围与排除项都可核查；所有协议与行为例外显式登记、可被评审逐项否决。
- **成本与代价**：
  - Phase 0 需要先投入测量基建修复（独立进程 daemon、`tui-budgets` 改造、`reconnect-burst` TUI 化、合成 hook/JSONL/git 负载与多本地 Side 编排）和一次 `npm install` + 前端构建；这是后续所有优化的前置门票，不做就无法证明任何“优化”。
  - `npm run test:perf` 需要真实 tmux、Chromium 与 WSL2/类 Linux 环境，不能在任意 CI runner 上直接跑，需要团队遵守“性能敏感 PR 本地必跑并附摘要”的纪律。
  - 文档在实现前保持 `draft`，会出现一组“已盘问确认但尚未实现”的 ADR；这是刻意为之，防止文档跑在代码前面（符合 AGENTS.md 文档与代码一致原则）。本批次实现并复核后已统一更新为 `accepted`。
- **对 ADR 的影响**：扩展 ADR-0009 的适用范围（ADR-0009 本身状态保持 `draft`）；落实并局部修订 ADR-0007 的慢监听恢复闭环口径（以 ADR-0052 的“暂停 + 可选 `reset` 恢复当前屏快照”替代原 draft 中未落地的“队列满丢弃 + 客户端队列语义”）；不改 ADR-0041/0042 关于 `/tools` 工作台卸载的决策（只在其约束内优化恢复质量）。
- **实现与复核记录**：本批次 ADR-0050～0054 已实现并复核为 `accepted`；ADR-0053 第 5 条与后果记录了 `.jsonl.zst` prefix 有界同步按块解压、`tui.list()` 快照共享收窄为 `claimSideList` 每轮本地快照两项落地偏差，以及复核后保留的同步 I/O 清单与理由。

## 证据

- 性能预算与缓冲 ADR 现状：`docs/adr/0009-performance-budgets.md`（`draft`）、`docs/adr/0007-bounded-buffers-backpressure.md`（`draft`）、`docs/adr/0041-session-only-main-area.md`、`docs/adr/0042-unified-tool-view.md`、`CONTEXT.md`（术语定义）。
- 测试与 CI 规则：`docs/testing.md`（keep rule、风险表、规则 1–12、Tags、CI job 矩阵、`test:untagged` 预期为空）、`vitest.tags.ts`、`vitest.config.ts`（`forceRerunTriggers` 含 `wire.ts`）。
- 既有 perf 脚本：`packages/e2e/perf/fake-tui.mjs`（99 行，30fps/8 MiB 突发，无 hook）、`packages/e2e/perf/tui-budgets.ts:53,65-77,196,473-500,578-613,640-641,661-662`（同进程 RSS、单次 GC 比堆、恒 exit 0、参数过时）、`packages/e2e/perf/reconnect-burst.ts:156,159,237-243,305-310,380-386,444-561`（SDK 死消息、IndexedDB 旧 store、限速代理与 Profiler/强 GC 资产）、`packages/e2e/tsconfig.json`（`include` 不含 `perf`）、`docs/reference/ops.md`（perf 不进 CI 的说明）。
- 内建监控与默认开关：`packages/daemon/src/perf.ts:12-29,44,88-112,100,143-144,179-187,210-257,326-349,365-367`、`packages/daemon/src/settings.ts:7`（`performance.monitor: true`）、`packages/daemon/src/server.ts:446-448,640-648,1193-1245,1565,1427-1433`、`packages/daemon/src/area-settings.ts:236-242`、`packages/daemon/src/side-routes.ts:10,69-71`、`packages/web-svelte/src/chrome/perf-settings.svelte:18-32,59-61`、`packages/protocol/src/wire.ts:1476-1478`、`packages/web/src/stall-log.ts`、`packages/web/src/client.ts:102-110,215-220`。
- 多 Side 测试 seam 与本地基准可复用模式：`docs/testing.md`（Side 测试层次段：`createDaemon` + `createSides` + `runSide` / scripted Side，无需真实 SSH/Docker）。
