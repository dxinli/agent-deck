# ADR-0039：允许从 Tickets 面板编辑 GitHub issue 的标题和正文

- 状态：accepted（2026-12-29）
- 关联：放宽 [ADR-0016](0016-skills-own-spec-tickets-artifacts.md) 第 5 条中“不自动编辑 issue 正文”的限制；沿用 [ADR-0035](0035-github-spec-issue-signature.md) 对 Spec issue 只读的约束；[CONTEXT.md](../../CONTEXT.md)、`docs/agents/issue-tracker.md`

## 背景

ADR-0016 第 5 条把 GitHub 写操作严格限定为 claim / close / status 标签，理由是 ticket 内容由 skills 维护、越权改写难以审计。实际使用中，用户在浏览器里查看一个 GitHub Ticket 时经常需要修正标题的笔误或补充正文说明；为此离开应用切到 GitHub 网页，或重新让 agent 改写，都比原地编辑成本高。

同时，Skills 仍然拥有 ticket 内容的方向不变：`implement-spec` 仍负责 structurally 改写 ticket、评论和验收复选框；本次只放宽“用户手改 GitHub issue 标题与正文”这一条边界，并明确它只改两个字段。

## 决定

1. **放宽范围仅限 GitHub issue 的标题和正文。**`tickets.update` 新增 action `{ kind: "edit", title, body }`。Daemon 通过一次 `gh issue edit <n> --title <title> --body-file -` 调用修改，正文经 stdin 传入；仅当写入 stdin 失败或不可用时才回退到临时文件（`--body-file <tmpfile>`）并在调用后清理；除 `--title`、`--body-file` 与 `--repo` 外不传任何 flag。只修改标题和正文，不动 labels、assignees、state 或验收复选框。
2. **校验与错误沿用既有错误码。**空标题（含仅空白）或超过 256 字符返回 `bad_request`；`gh` 失败（含权限、网络、找不到 issue 等）返回 `gh_failed`；本地 `.scratch` Ticket 请求 `edit` 返回 `unsupported_action`（本地文件统一走 `fs.write`）；tracker 不可用或没有 `origin` 返回 `tracker_unavailable`。成功后再读取一次 issue，返回最新 `TicketDetail`。
3. **Spec issue 保持只读。**ADR-0035 的 Spec 签名优先于编辑：`tickets.update` 的 `edit` 对 Spec issue 仍返回 `not_found`，且不发出任何 GitHub 写操作。
4. **验收复选框仍不可编辑。**GitHub issue 的验收清单继续只读；`check` action 仍只对 `.scratch` Ticket 生效。ticket 的流程性写操作（claim / close / status 标签）保持原样。
5. **弹窗内编辑。**Tickets 弹窗的 Edit 模式对 GitHub issue 显示单行标题输入与正文 CodeMirror 编辑器；空标题禁止保存并显示原因；保存失败保留草稿并显示原因；成功后用返回的 `TicketDetail` 更新弹窗并重新列出列表，使列表标题同步刷新。
6. **Skills 仍是 Ticket 内容的主要来源。**此编辑是用户显式操作，不是 daemon 或 agent 自动改写；不新增评论、labels、assignees 以外的字段编辑，也不引入 webhook 或双向同步。

## 被拒绝的方案

- **继续禁止编辑，只让用户去 GitHub 网页改**：常见小修（标题笔误、补充正文）成本高，且 Tickets 面板已经能 claim / close，编辑入口缺失是明显缺口。
- **改成“全字段编辑”（labels、assignees、state、验收复选框）**：扩大 GitHub 写操作面，与 claim / close / status 的语义重叠；验收复选框由 `implement-spec` 维护，用户手改会与 skill 状态冲突。
- **只在 UI 做乐观更新，不重新读取 issue**：GitHub 可能对标题清洗或触发校验；返回最新 `TicketDetail` 才能保证弹窗与列表一致。
- **总是通过临时文件传递正文**：stdin（`--body-file -`）避免在磁盘留下可能包含未提交内容的临时文件；当前 `gh` 版本支持 `-`，因此临时文件只在 stdin 不可用时作为回退。

## 后果

- **GitHub 写操作白名单更新为**：claim、close、status 标签、edit（标题与正文）四类；ADR-0016 第 5 条的“不自动编辑 issue 正文”表述被本 ADR 放宽。
- **审计与冲突**：编辑是一次性的 `gh issue edit`，不解析、不改写 GitHub 返回的正文格式；两个浏览器同时编辑时后写覆盖先写，没有冲突检测（与 GitHub 网页相同）。
- **Spec 保护不变**：Spec issue 仍只读；若某 issue 正文被编辑成不再匹配 `/to-spec` 模板，它将从 Spec 变为 Ticket（ADR-0035 的既有后果）。
- **测试覆盖**：`tickets.update` 的 edit（成功、空标题、gh 失败、`.scratch` 拒绝、tracker 不可用、Spec 拒绝）与 `gh issue edit` 参数/stdin（含 stdin 不可用时的临时文件回退），以及 Tickets 弹窗的编辑保存、空标题与失败保留草稿。

## 证据

- `packages/protocol/src/wire.ts`：`TicketUpdateAction` 的 `edit` 成员与 `tickets.update` 注释。
- `packages/daemon/src/work-tracker.ts`：`editGithubTicket`（一次 `gh issue edit`，正文经 stdin；stdin 不可用时回退临时文件）与 `GhRunner` 的 `stdin` 选项。
- `packages/daemon/src/area-work.ts`：`tickets.update` 的 `edit` 分支、`.scratch` 的 `unsupported_action` 与 `bad_request` 校验。
- `packages/web-svelte/src/work/tickets-panel.svelte`：GitHub issue 的标题输入、正文编辑器与 Save。
- 2026-12-29 实现确认：ADR-0016 第 5 条放宽为允许标题与正文编辑，其它字段保持只读。
