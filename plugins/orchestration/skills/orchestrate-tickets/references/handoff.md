# HANDOFF：每个 subagent 收到的唯一输入

每个 subagent（planner、implementer、ui-tester、reviewer）的 prompt 就是这样一个 HANDOFF 块，没有别的自由文本摘要（验证者读了上一阶段的结论就会继承它的盲点：ticket、playbook、diff 它自己读）。

```
HANDOFF
role: <planner|implementer|ui-tester|reviewer>
ticket: <KEY> <url 或路径>
slug: <短名>
worktree: <绝对路径>
branch: <分支名>
commit: <SHA；planner 和第一次 implementer 写 ->
plan: <plan.md 的绝对路径，或 ->
report-dir: <绝对路径>
attempts: <已用>/<上限>
```

| 字段 | 含义 |
|---|---|
| `role` | 接收者以哪个角色运行（要和它自己的 role 文件一致） |
| `ticket` | tracker 的 key 和链接/路径；接收者自己去读 ticket 与评论（只读） |
| `slug` | 这张票的短名（report 目录、报告文件名用它） |
| `worktree`、`branch` | 这张票的唯一 worktree 与分支；不要另建 |
| `commit` | 要验证/复查的 commit（planner 与第一次 implementer 写 `-`）；验证者在 RESULT 里写明它查的 SHA |
| `plan` | `plan.md` 的路径（planner 之后的实现阶段） |
| `report-dir` | 这张票的 scratch 目录；文件按角色前缀（`plan-`、`notes`、`ui-`、`review-`）；永不提交 |
| `attempts` | 这个阶段已用/上限；到上限不再重试，`RESULT: failed` |

可选行（只加发送者确认过、接收者自己读不到的事实）：

- `reports: <路径>, <路径>` —— 要修的失败报告（实现者）/ 要复查的上一份报告。
- `app: <启动命令> port <n>` —— 已经起来的 app 与端口。
- `previous: <路径>` —— delta review 的上一份报告。
