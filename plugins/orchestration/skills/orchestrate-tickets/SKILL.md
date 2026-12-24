---
name: orchestrate-tickets
description: 用一条 subagent 流水线把 ticket 做完：planner 规划 → implementer 实现 → ui-tester + reviewer 验证 → 修复循环 → 汇报。用户说「orchestrate」「把这几张票做了」「把 backlog 做掉」时用。
---
# 用 subagent 流水线做 ticket

coordinator（你，当前会话）一张一张把 ticket 走完：**planner → implementer → ui-tester + reviewer →（有 blocker 回 implementer）→ 汇报**。

> 这版不用 agent-deck 的 worker 工具（`worker_start` 等已在 TUI-only 改造里删掉）。"worker" 就是 Claude Code 的 **subagent**：用 Agent/Task 工具，`subagent_type: "orchestration:planner"` / `:implementer` / `:ui-tester` / `:reviewer`。它们在同一个工作区里跑，结果就是 subagent 返回的最后一条消息（一个 `RESULT` 块）和它的报告文件。

## 用到再读

| 文件 | 什么时候 |
|---|---|
| `references/handoff.md` | 写每个 subagent 的 prompt 前（HANDOFF 块） |
| `references/playbook.md` | 开工前：找仓库的 ticket playbook |
| `adapters/<tracker>.md`、`<host>.md`、`<ci>.md` | 按 playbook 的 tracker / host / ci |

## 0. 预检（硬门槛）

1. 找 playbook（顺序见 `references/playbook.md`：repo 的 `AGENTS.md` / `CLAUDE.md` 里 `Ticket playbook: <path>` → `~/.claude/playbooks/<repo>.md` → 都没有就按格式起草，开工前问用户）。
2. 跑 playbook 的 install；跑 tracker 的 gate（如 `gh auth status`）。
3. 确认 ticket 列表（playbook 的 query）和每张票的 report 目录：`<project>/.scratch/<slug>/`（ADR-0016；playbook 另有约定就按 playbook）。
4. 问用户：做哪些票、能不能 push / 开 PR（playbook 的 `push` 是 `ask` 时必须问）。

## 1. 每张票的流水线

1. **planner**（`subagent_type: "orchestration:planner"`）：prompt 只有一个 HANDOFF 块（`role: planner`）。产出 `<report-dir>/plan.md`。
2. **implementer**（`:implementer`）：HANDOFF `role: implementer`，带 plan 路径；小票可跳过 planner（`plan: -`）。它在 worktree 里 test-first 实现、commit、写 `notes.md`。
3. **验证**（可并行）：`ui-tester`（改动用户可见时）与 `reviewer`。HANDOFF `role: ui-tester` / `reviewer`，`commit` 是 implementer 的 SHA。各写各的报告（`ui-report.md` / `review-*.md`）。
4. **修复循环**：任一红 → 再叫一个**新的** implementer（HANDOFF 里用可选行 `reports:` 给出失败报告路径）→ commit → 再叫**新的**验证者（新的 SHA 不复用旧的）。每阶段默认最多 3 次。
5. 两边在同一 SHA 上绿 → 这张票完成，下一张。
6. 全部完成（或预算用完）→ 给用户汇总：每张票的状态、commit、报告路径、剩余风险。

## 2. HANDOFF 块

每个 subagent 的 prompt 就是一个 HANDOFF 块，没有别的摘要（subagent 自己去读 ticket、plan、代码、playbook）：

```
HANDOFF
role: planner | implementer | ui-tester | reviewer
ticket: <KEY> <url 或路径>
slug: <短名>
worktree: <绝对路径>
branch: <分支名>
commit: <SHA；planner 和第一次 implementer 写 ->
plan: <plan.md 的绝对路径，或 ->
report-dir: <绝对路径，.scratch/<slug>/>
attempts: <已用>/<上限>
```

可选行只在“发送者确认过、接收者自己读不到”的事实时加：`reports: <路径>, <路径>`（要修/复查的报告）、`app: <启动命令> port <n>`、`previous: <上一份报告>`（delta review）。**不要加对结果的评价。**

## 3. 协调者的规矩

- **只信 RESULT 块和报告文件**，不替 subagent 改报告或猜结果。
- **并行**：一次别开一整批。ui-tester 和 reviewer 可以并行；不同票默认串行（除非用户要求并行、且 worktree 独立）。
- **worktree**：playbook 说要 worktree 时，coordinator 自己 `git worktree add`（分支名按 playbook 的 `remote-branch`）。
- **不评论 ticket / PR**（只读）；**不 push、不开 PR**，除非 playbook 的 `push` 允许或用户同意。开 PR 是 coordinator 的活。
- **失败**：同一阶段 3 次还红 → 停下，把报告路径和原因告诉用户。
- **模型**：重试换一档（sonnet → opus）；不要第三次用同一个模型。
- **对用户**：每张票结束说一句状态；不引用 ticket/PR 编号（用标题，除非是用户要跑的命令或链接）。
