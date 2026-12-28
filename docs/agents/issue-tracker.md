# Issue tracker：GitHub

本仓库的 issue 和 spec 都在 GitHub Issues 里，所有操作都用 `gh` CLI。

## 约定

- **建 issue**：`gh issue create --title "..." --body "..."`。多行正文用 heredoc。
- **读 issue**：`gh issue view <number> --comments`；用 `jq` 过滤评论，同时取 labels。
- **列 issue**：`gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'`，按需加 `--label` 和 `--state`。
- **评论**：`gh issue comment <number> --body "..."`
- **加/去标签**：`gh issue edit <number> --add-label "..."` / `--remove-label "..."`
- **改标题/正文**：`gh issue edit <number> --title "..." --body-file -`（正文经 stdin 传入；见 ADR-0036）
- **关闭**：`gh issue close <number> --comment "..."`

tracker 是 `dxinli/agent-deck`（`origin` remote）。没有 upstream remote（ADR-0011：fork 独立演进，以 `main` 为基准）。不确定时显式带 `--repo dxinli/agent-deck`；`gh repo set-default dxinli/agent-deck` 可以给这个 clone 固定默认值。

## Spec 与 Ticket 的存储

- **Spec**：由 skill 产出，按 Project 的 issue tracker 存储。GitHub tracker 下是 `/to-spec` 发布的 GitHub issue；正文行首同时包含 `## Problem Statement`、`## Solution`、`## User Stories` 三个二级标题（允许标题行尾空白）即为 Spec，不依赖 label、sub-issue/parent 关系或 `wayfinder:map`（见 ADR-0035）。本地 tracker 或未配置 tracker 时是 `.scratch/<slug>/spec.md`。
- **Ticket**：GitHub tracker 下是其余 GitHub issue（排除 Spec issue）；本地 tracker 或未配置 tracker 时是 `.scratch/<slug>/issues/NN-slug.md`（见 ADR-0016）。Tickets 面板可编辑 GitHub issue 的标题和正文（不碰 labels、assignees、state 与验收复选框，见 ADR-0036）；`.scratch` Ticket 直接改写文件。

## 把 PR 当需求入口？

**不。**（如果将来要接收外部 PR 当 feature request，把这里改成 `yes`。）

## Skill 说“发布到 issue tracker”时

建一个 GitHub issue。

## Skill 说“取相关 ticket”时

跑 `gh issue view <number> --comments`。

## Wayfinding 操作

给 `/wayfinder` 用：**map** 是一个带子 issue 的 issue。

- **Map**：一个打了 `wayfinder:map` 标签的 issue，正文是 Notes / Decisions-so-far / Fog。`gh issue create --label wayfinder:map`。
- **子 ticket**：用 GitHub sub-issue 挂在 map 下（`gh api` 的 sub-issues 端点）。没开 sub-issue 时把子 issue 放进 map 正文的 task list，并在子 issue 顶部写 `Part of #<map>`。标签 `wayfinder:<type>`（`research`/`prototype`/`grilling`/`task`）。被认领后 assign 给驱动它的人。
- **阻塞**：用 GitHub 原生 issue dependencies（`gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`，`<blocker-db-id>` 是阻塞者的数字数据库 id，不是 `#number` 也不是 `node_id`）。`gh issue view --json blockedBy` 的 `nodes` 里 `state` 为 `OPEN` 的是还开着的阻塞（旧版 gh 的 `issue_dependencies_summary.blocked_by` 是还开着的阻塞数）。用不了 dependencies 时，退回到子 issue 顶部的一行 `Blocked by: #<n>, #<n>`。所有阻塞都关了才算解除。
- **找前沿**：列 map 下开着的子 issue，去掉有未闭阻塞的、有 assignee 的；map 顺序第一个就是。
- **认领**：`gh issue edit <n> --add-assignee @me`，是会话的第一次写操作。
- **解决**：`gh issue comment <n> --body "<答案>"` → `gh issue close <n>` → 在 map 的 Decisions-so-far 里追加一条指针。

## 本地 tracker（可选）

如果某个 Project 的 `docs/agents/issue-tracker.md` 写的是 `.scratch` 或 `local markdown`，daemon 会把它的 tracker 识别为本地：Spec 放在 `.scratch/<slug>/spec.md`，ticket 放在 `.scratch/<slug>/issues/NN-slug.md`（见 ADR-0016、ADR-0035）。
