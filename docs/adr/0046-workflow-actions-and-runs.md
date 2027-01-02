# ADR-0046：Work pane 发起并监控 Workflow action / Workflow run（mattpocock skills 流程）

- 状态：accepted（2026-12-31 盘问确认）
- 日期：2026-12-31
- 关联：[CONTEXT.md](../../CONTEXT.md)；沿用 [ADR-0016](0016-skills-own-spec-tickets-artifacts.md)（skills 拥有流程、Daemon 不解析 transcript、不新增 store）与 [ADR-0035](0035-github-spec-issue-signature.md)（GitHub Spec 签名），涉及 [ADR-0012](0012-multi-cli-tui-sessions.md)、[ADR-0014](0014-pi-cli-tui-sessions.md)（多 CLI）；`docs/architecture/overview.md`、`docs/reference/settings.md`、`docs/agents/issue-tracker.md`

## 背景

Work pane 目前只读取并展示 Spec、Ticket 与 Artifact；实际走 mattpocock skills 流程时，用户仍要手动新建 Session、打开终端输入 `/grill-with-docs`、`/to-spec`、`/to-tickets`、`/implement-spec`、`/implement`，再自己盯着会话看它是在跑、在等用户确认拆分边界，还是已经生成了 tickets。用户希望在 Work pane 里直接推进这条流程：

- 在 Spec 出现前能从 Work pane 发起 Grilling，讨论结束后把决策纪要和文档变更记成一个可预览的 Artifact；
- open Spec 上能触发 `to-tickets`（如 `/to-tickets #125`），并监控对应的 Workflow run：没有出现 Ticket 列表且会话已暂停时给出进入会话的入口，直到 tickets 生成；
- Spec 与 Ticket 接入 `implement-spec` 与 `implement`；
- 各动作使用的 CLI 并不相同：`to-spec` / `to-tickets` 用 Claude Code，`implement` 系列用 Pi，将来可能还有别的 CLI。

同时，ADR-0016 的边界不变：流程与产物格式由 skills 定义，Daemon 与 UI 不重新实现流程，也不解析 CLI 的私有 transcript、plan 或 hook 来推断阶段；不新增 Spec/Ticket/Artifact store。需要在这个边界内确定动作模型、提示词投递、run 监控与暂停/完成判定、Grilling 衔接与产物形态。

## 决定

1. **Workflow action 是数据驱动的 skill 调用。** 每个动作定义为 `{ id, label, target（无 / Spec / Ticket / Grilling run）, cli, prompt 模板, expected 产物 }`。Daemon / UI 只做三件事：选 CLI 起 Session、把已安装 skill 的调用句送进终端、观察 Session 状态与预期产物；不重新实现 skill 流程，也不解析 transcript / plan / hook 推断阶段。内置 mattpocock 动作与默认 CLI：
   - `grill-with-docs`（无目标，Work 页头 `Grill`）：固定 Claude，`/grill-with-docs <topic>`；
   - `to-spec`（目标为 Grilling run，同 Session）：跟随所在 Session（当前为 Claude），`/to-spec`；
   - `to-tickets`（目标 Spec）：独立 run 用 Claude `/to-tickets {ref}`；同链 run 发 `/to-tickets <ref>`；
   - `implement-spec`（目标 Spec，已有关联 Ticket）：Pi `/skill:implement-spec {ref}`；
   - `implement`（目标 Ticket）：Pi `/skill:implement {ref}`。
   各 CLI 的 skill 调用语法：Claude `/name args`，Pi `/skill:name args`，Codex `$name args`（暂无 Codex 默认动作，模型保留支持）；前缀声明在 `CliCapabilities.skillInvocation`，动作目录的提示词模板（含 Grilling 初始/固定提示词与 `publish-notes`）与 CLI 能力前缀、目标引用拼出提示词，代码不按 CLI 名分支。`{ref}` 在 GitHub tracker 下是 `#<issue>`，本地 `.scratch` 下是相对 cwd 的路径（`.scratch/<slug>/spec.md`、`.scratch/<slug>/issues/NN-slug.md`）。设置可按动作覆盖 CLI：全局默认 + Project 覆盖（沿用现有 `defaultCliOf` 方式）；`grill-with-docs` 固定 Claude（因为 `to-spec` 必须同 Session 且默认 Claude），`to-spec` 跟随 Session 不可单独选 CLI。v1 不做自定义动作的编辑 UI；通用定义使后续加自定义动作只是配置扩展。
2. **动作矩阵与入口。** open Spec 无关联 Ticket → `to-tickets`；open Spec 已有关联 Ticket → `implement-spec`；open Ticket → `implement`；closed 项不显示动作。动作入口在 Spec / Ticket 行的操作菜单与详情弹窗底部的同一组按钮；目标已有活跃 run 时，点击任何动作都打开已有 Session 而不是新建。新建动作 Session 时自动打开对应 tab；cwd 为 Work pane 当前 Project cwd（不预建 worktree）；Session 名形如 `to-tickets #125`、`implement-spec #125`、`implement #126`。Work 页头 `Grill` 动作弹输入框填主题（必填），slug 从主题生成 kebab-case（非 ASCII 回退 `grill-YYYYMMDD`），创建名为主题的 Claude Session 并自动打开。
3. **提示词由 `tui.create` 投递。** `tui.create` 增加可选 `prompt` 字段；Daemon 在 CLI 适配器判定就绪（Claude 的 SessionStart hook / 首屏就绪等）后把提示词写入终端并回车。启动被 CLI 自身的信任或登录对话框挡住时不强行输入，run 显示“等待你处理”，用户处理后再投递。不采用前端 attach 后 `terminal.input`，也不把提示词作为 CLI 启动参数（各 CLI 参数不同，且会改变交互行为）。
4. **Workflow run 元数据与监控。** 沿用 ADR-0016 第 11 条不新增 store：在现有 Session 记录（`tui-sessions.json` 的 `TuiMeta`）增加可选 `workflow` 字段（动作、目标、必要时启动快照），Daemon 重启后据此重建监控；run 状态由现有 `tui.state` 与 Work 列表派生，不读 transcript。只在存在活跃且有预期产物、且需要 GitHub Work 数据的 run（GitHub tracker 下的 `new-spec` / `new-ticket`）时，对相关 Project 的 GitHub Work 列表低频率刷新（约 15–30 秒），run 结束后停止；本地 tracker 与 Grilling Artifact run 不轮询，本地 `.scratch` 继续靠 `fs.changed` 刷新（Work pane 监听 Project 根目录作为 `.scratch` 出现前的祖先，并在列表更新后重新提交监听路径）。run 状态变化（包括从 `work.list` 对账发现的变化）随现有状态/列表机制广播给 UI。
5. **暂停与完成判定。** 有预期产物的 run：`to-spec` 预期同 cwd 出现新 Spec（启动前后新增，取最新）；`to-tickets` 预期该 Spec 名下出现 Ticket（相比启动新增，GitHub 与本地都按现有 Work 列表父子关联）；Grilling 纪要以 `.scratch/<slug>/grilling.html` 出现为发布完成。产物未出现且 Session 为 `needs_input` 或 `idle` 视为**暂停**，Work pane 在对应 Spec 分组或页头活动区显示内联状态行 `动作 · 等待你处理 · 打开会话`，点击切到该 Session tab；产物出现即完成，但不自动关闭 Session；Session 在产物出现前退出时显示已退出，可重新开始或重启旧 Session；Work pane 在已退出 run 行提供重启入口（调用现有 `tui.restart` 并打开 Session，失败显示原因）。`implement-spec` / `implement` 不判产物也不判完成，状态只跟随 Session（进行中 / 等待你 / 已退出），run 行保留到该 Session 被删除；不新增“清除 run / 标记完成”操作。补充：`implement-spec` / `implement` 只要目标上已存在 run Session（含已退出），再次点击只进入该已有 Session（`reused: true`），绝不 `tui.create` 新会话也不投递提示词；要恢复已退出会话由用户显式点 run 行的「重启」（`tui.restart`）。
6. **同 Session 链与并发锁。** Matt 主流程要求步骤 1–3（grilling → to-spec → to-tickets）在同一未中断的上下文窗口内完成。Grilling run 在暂停时提供 `to-spec`（同 Session 发 `/to-spec`）；新 Spec 出现后该 run 关联它，并提供同 Session 的 `to-tickets`。open Spec 行上的 `to-tickets` 若检测到同 cwd 存在该同链活跃 run：Session 为 `idle` 且链阶段允许时，复用该 Session 发送 `/to-tickets {ref}` 并记录 Ticket 基线（即在当前 `/to-spec` 会话继续）；Session 忙碌或 `to-tickets` 已发起时只打开已有 Session，不重复发提示词；否则新起 Claude Session 发 `/to-tickets {ref}`，用于已有 Spec、Grilling Session 已关闭或链已结束的情况。并发锁放在 target 上而非 action 上：同一 Spec 或 Ticket 同时至多一个活跃 run（不限动作），不同 Spec / Ticket 互不阻塞；Grilling 不占 Spec 目标，允许多个并行。
7. **Grilling 纪要作为本地 Artifact。** 讨论结束由用户点 run 的 `发布纪要` 动作，向同一 Session 发送固定提示词，agent 把讨论决策纪要与本会话改动/新增的 ADR、CONTEXT 要点（含变更 diff 摘要）写入 `.scratch/<slug>/grilling.html`：单文件覆盖更新、页内带 `Updated` 时间。它通过现有 `artifact.list` 扫描 `.scratch/**/*.html` 与 `fs.htmlPreview` 预览，出现在 Work → Artifacts 的 Project 区，跨 Session 可见；不依赖哪个 Session 当前打开，不新增 Markdown Artifact 类型，也不用 Claude 云端 Artifact 发布。`发布纪要` 只在链开始前（stage 为 `grill-with-docs`）提供与接受，进入 `to-spec` / `to-tickets` 后隐藏并拒绝，避免覆盖链的预期产物与基线；发布纪要后仍可开始 `to-spec`。
8. **暂不做 review 动作。** `/implement` 系列内部已经调用 `/code-review`，在 Work pane 再放 `code-review` / `review` 动作是重复入口；当前不提供。通用动作模型保留后续接入，不需要改结构。

## 被拒绝的方案

- **把每个 skill 写死成 UI 流程或重新实现 skill 逻辑**：与 ADR-0016 冲突，skill 一改就要改代码；而且各 CLI 的调用方式不同。
- **解析 transcript / plan / hook 推断阶段与完成**：违反 ADR-0016，且绑死单个 CLI。
- **新建 workflow store 文件保存 run**：与“不引入 Daemon 持久化 store”冲突；run 元数据作为现有 Session 记录的可选字段即可重建。
- **只支持严格单会话链，或只支持每次都新起 Session**：前者无法从已有 Spec 触发 `to-tickets`，与用户原始需求不符；后者违反 Matt 主流程的上下文卫生（grilling → to-spec → to-tickets 应同一上下文窗口）。
- **通过前端 attach + `terminal.input` 或 CLI 启动参数投递提示词**：前者依赖前端在线且要处理时序，后者各 CLI 参数不同且改变交互行为；由 Daemon 在 `tui.create` 就绪后投递最稳妥。
- **启动被信任/登录对话框挡住时也强行写入提示词**：提示词会误打进对话框或丢失。
- **用 Claude 云端 Artifact 发布 Grilling 纪要，或新增本地 Markdown Artifact 类型**：前者只服务 Claude 且依赖 Session 上下文；后者扩大 Artifact 扫描/预览面；本地 `.scratch/**/*.html` 已有完整安全预览链。
- **每轮自动写纪要，或让 agent 自己判断讨论结束**：Grilling 每轮结束 Session 都会 `idle`，自动触发会把“等待用户回答”误判为讨论结束；由用户点 `发布纪要` 明确结束。
- **锁按 action 而不是 target**：`to-tickets` 与 `implement-spec` 同时作用于同一 Spec 会互相踩踏；不同动作也不应并发改写同一目标。
- **现在加入 review 动作**：与 `/implement` 系列内置的 `/code-review` 重复。

## 后果

- **术语**：`CONTEXT.md` 新增 **Workflow action**、**Workflow run**、**Grilling**，并更新 **Work pane**；`docs/architecture/overview.md` 的 Work pane 与 `docs/reference/settings.md` 的动作 CLI 覆盖在实现时同步更新。
- **协议与代码**：`packages/protocol` 增加 `tui.create` 的 `prompt`、Workflow action 请求与 run 状态（并进入 `SessionListItem` / Work 相关结果）；`packages/daemon` 的 `TuiMeta` 增加可选 `workflow` 字段（增量、版本 1 不变，旧 daemon 丢弃未知字段仍可加载），监控、GitHub 低频刷新与提示词投递在 Daemon 侧实现；`packages/web-svelte` 的 Work pane 增加页头 `Grill`、行菜单/弹窗动作与 run 状态行。
- **技能名与调用语法耦合**：默认动作名与 Matt Pocock skills 名称绑定（`grill-with-docs`、`to-spec`、`to-tickets`、`implement-spec`、`implement`），skill 改名时需同步动作默认；Pi 用 `/skill:name`、Claude 用 `/name`、Codex 用 `$name`，语法按 CLI 适配。
- **启动时序**：动作新建的 Session 若遇到 CLI 信任/登录对话框，提示词会延后到用户处理后投递，run 显示等待状态。
- **GitHub 刷新**：只在活跃 run 存续期间轮询 `work.list`，有 15–30 秒可见延迟与 `gh` 调用成本；run 结束即停止。
- **不解析 transcript 的代价**：`implement-spec` / `implement` 无法自动区分“提问暂停”与“已完成”，run 只显示 Session 状态并保留到 Session 删除。
- **测试覆盖**：动作定义与默认 CLI / 覆盖、动作矩阵与目标已有 run 时复用、`tui.create` 提示词投递与就绪/对话框等待、`TuiMeta.workflow` 持久化与重启重建、暂停/完成判定（同链与新起两种 `to-tickets`）、GitHub 活跃 run 刷新与本地 `fs.changed`、并发锁按 target、Grilling 入口与 `.scratch/<slug>/grilling.html` Artifact 预览、slug 回退、`publish 纪要`/`to-spec` 同 Session 链。
- **后续扩展**：自定义动作（配置而非代码）、Codex 默认动作、review 动作都可在同一动作模型上追加。

## 证据

- 2026-12-31 盘问确认：动作通用模型与 CLI 覆盖；动作矩阵；`tui.create prompt` 投递与对话框等待；run 元数据与监控；暂停/完成规则；同 Session 链与 target 锁；Grilling 入口与本地 HTML Artifact；不做 review 动作；切片顺序（动作模型 + 监控 → implement 接入 → Grilling 前置）。
- 调研：`ask-matt`（主流程步骤 1–3 同一上下文窗口）；`to-tickets` / `to-spec` / `implement-spec` / `implement` / `grill-with-docs` 的 SKILL.md 参数与调用方式；本机 Claude `/name`、Pi `/skill:name`、Codex `$name` 的 skill 调用语法与 `~/.claude/skills`、`~/.agents/skills` 可见性。
- 既有约束：ADR-0016 第 1、11 条；ADR-0035（GitHub Spec 签名）；`packages/daemon/src/work-artifacts.ts`（`.scratch/**/*.html` 扫描）；`packages/daemon/src/tui-session/registry.ts`（`TuiMeta` 增量字段）。
