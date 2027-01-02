# ADR-0055：会话级 Handoff 动作（源会话写交接文档、接收会话 compact 后接手）

- 状态：accepted（2027-01-02 盘问确认）
- 日期：2027-01-02
- 关联：[CONTEXT.md](../../CONTEXT.md)（Handoff、Handoff 文档、TUI Session、Current session）；沿用 [ADR-0016](0016-skills-own-spec-tickets-artifacts.md)（skills 拥有流程、Daemon 不解析 transcript、不新增 store）与 [ADR-0051](0051-state-machine-and-concurrency.md)（状态机与 hooks）；区别于 [ADR-0046](0046-workflow-actions-and-runs.md) 的 Workflow action / Workflow run

## 背景

mattpocock 的 `/handoff` skill 把当前对话压缩成一份 Markdown 交接文档（含 `suggested skills`、以路径/URL 引用已有产物、脱敏），默认写到系统临时目录。`ask-matt` 的 `PHASE-BOUNDARIES.md` 把 handoff 定位为“跨边界可移植”（换 CLI harness、换目录、交给同事或中途分叉支线），区别于留在原会话的 `/compact`。

用户希望在 agent-deck 中：
- 在会话（首要是 Current session，即会话所在 pane）发起 handoff，源会话把对话写入 `.scratch/handoff/` 下一份固定路径、且不被 git 跟踪的文档；
- 每次由用户选择接收会话：新建一个 TUI Session，或选择同一台 Daemon 上一个已存在的 TUI Session；若接收会话已存在，先对它 `/compact` 腾出上下文，再让它读取交接文档；
- 不追求幂等：允许从不同源会话交到同一接收会话，也允许反复从同一源会话交到同一接收会话。

## 决定

1. **Handoff 是会话级 skill 动作，不是 Session 形态，也不进 Workflow action / Workflow run 模型。** 入口在源会话所在 Session pane 顶栏的 `...` 菜单（仅活着的 TUI Session 提供），侧栏菜单和 Work pane 不提供。新建或选出的接收会话都只是普通 TUI Session（无 `kind` 字段、无 `TuiMeta.workflow` 元数据）。Handoff 不写 `CONTEXT.md` 的 **Artifact** 列表，也不是 Spec / Ticket。
2. **源会话与接收会话的选择。** 源会话固定为菜单所在的那个 TUI Session；仅当源会话状态为 `idle`（且无 trust/卡片阻塞）时接受发起，否则返回明确错误，绝不盲写正在输出的 PTY。弹窗里接收会话默认为「新建会话」（同一台 Daemon/Side 上，CLI 默认跟随源会话、可改；cwd 默认源会话 cwd、可改，保证同一台机器上读得到文件），也可选「已有会话」（同一台 Daemon 上未退出且非源会话自身的 TUI Session）。
3. **Handoff 文档路径钉死且不纳入 git。** 每次发起生成 `.scratch/handoff/handoff-YYYYMMDD-HHMMSS-<源会话短id>.md`（不互相覆盖）。Daemon 预先创建该目录并写入内容为 `*` 的 `.gitignore`，使目录内所有交接文件被 git 忽略而不改动项目根 `.gitignore`。提示词用源会话 CLI 适配器的 skill 前缀（Claude `/handoff`、Pi `/skill:handoff`、Codex `$handoff`）加用户填写的可选“用途”参数，并明确指定绝对落盘路径覆盖 skill 默认的 `$TMPDIR`；文档写作规则仍全归 skill。
4. **完成判定只看文件系统与 hooks，不解析 Transcript。** 交接文档“已写好”的标准：路径文件存在、非空、mtime 晚于本次投递时间、且连续 2 秒大小与 mtime 保持不变（防读到半截文件）。
5. **接收会话串行接手。** 源会话文档就绪后：
   - 新建接收会话：跳过 compact，直接通过 `tui.create` 投递普通自然语言读取提示词（`Read the handoff document at <绝对路径> and continue...`，带用途时附 `Focus: <用途>`）。若接收 CLI 不支持启动提示词投递（当前 Codex），只创建并打开会话，复制提示词到剪贴板并提示手动粘贴。
   - 已存在接收会话：等其 `idle` 后先投递 `/compact 保留当前工作进度与关键决定`，借助现有 compact hooks（`PreCompact`/`PostCompact` 与 `idle`/`compacted` 状态）等它回到 `idle`，再投递上述读取提示词。接收会话忙碌时不打断，最多等待 10 分钟，超时转为显示「手动发送」按钮由用户点击兜底。
6. **不要求幂等，状态仅内存跟踪。** 不建目标锁、不持久化 run 状态、不阻塞用户多次发起；每次发起独立跟踪自己的文件与后续投递，Daemon 重启后未完成的一次性跟踪丢弃（已写好的文档文件保留在磁盘上），不做后台恢复投递以免 Daemon 重启后向会话意外打字。

## 被拒绝的方案

- **把 handoff 做成 `TuiMeta.workflow` 的一种 run**：它不占 Spec/Ticket 目标、无需幂等复用、接收会话还可以是任意已有会话，塞进目标锁模型反而需要层层特例豁免（沿用 ADR-0046 会误判目标被占用）。
- **接受原生 `$TMPDIR` 随机文件名**：Daemon 不读 Transcript 就找不到文件，也无法可靠串接后续 compact / 投递；固定到 `.scratch/handoff/` 后只需 stat 文件系统即可，且比系统临时目录更便于用户查看。
- **先让接收会话读 handoff 再 `/compact`**：compact 摘要会稀释刚读入的交接细节；先 compact 再读 handoff 更干净。
- **向接收会话自动 `/clear` 或关掉源会话**：交接文件已落盘，保留源会话 tab 可回看、可反复再交接，代价为零；自动清上下文风险不可逆。
- **追踪状态持久化并在重启后自动补投**：重启恢复后异步向 PTY 打字风险大，而 handoff 文档本身已持久在磁盘，用户可随时重发或手动继续。

## 后果

- Daemon 需要一个会话级 handoff 跟踪器（纯内存 Map + 定时/事件检查文件稳定性与目标 Session `idle`），复用 `sendPrompt` 的受控 PTY 写入；Codex 已至少有过一轮对话的会话 `ready` 已置位可正常 `sendPrompt`，仅从未投过首轮提示的全新 Codex 会话不能自动投启动词。
- 涉及新 wire 消息（发起 / 查询 handoff 状态）与 Side 路由（handoff 全程发生在源会话所属的那台 Daemon/Side 上，不跨机自动接力；跨机用户仍可手动拿 `.scratch/handoff/*.md` 走文件或 git 之外的渠道）。

## 补充（投递稳定性与中断恢复）

- **正文与回车分开写**：`tui.sendPrompt` / 启动 pending prompt 不再一次性写 `prompt + \r`，而是先把单行化后的正文写入 PTY，延时（默认 150 ms）后单独写 `\r`。一次性连写会让 Claude Code 把回车当成输入框内换行（提示词末尾出现空行且不提交），分开写后正常提交。Work 节点的同会话提示词（`publish-notes` / `to-spec` / `to-tickets`）与 Handoff 全部经此路径发送。
- **Claude 压缩 hooks**：Claude 设置注册 `PreCompact` / `PostCompact` 事件。手动 `/compact` 期间显示 `compacting`（`running`），结束后回到 `idle`（`compacted`），Handoff 的状态监测能据此精确识别压缩完成。
- **compact 带 focus**：已有接收会话的 `/compact` 提示词会附带本次 Handoff 的用途（focus），要求压缩摘要保留与交接目标相关的细节。
- **中断恢复**：Handoff 跟踪仍在内存（Daemon 重启不自动补发），但提供三种恢复入口：
  1. 弹窗列出源项目 `.scratch/handoff/` 下已有的 `.md` 文档，可直接选「投递已有文档」跳过源会话重新生成；
  2. 状态条的「Retry prompt」重发源会话的 `/handoff` 提示词（适用于源提示词未成功执行/未写文件的 track）；
  3. 源 `writing` 状态超过 5 分钟未产出文档会自动转为 `needs_manual` 提示用户，不再无限显示「Writing handoff document…」。
