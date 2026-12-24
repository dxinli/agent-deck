# orchestration 插件

面向 agent-deck 开发流程的 **subagent 流水线**：`orchestrate-tickets` skill + 4 个 agent 类型（planner、implementer、ui-tester、reviewer）。

每张 ticket 走一遍 **planner → implementer → ui-tester + reviewer →（有 blocker 回 implementer）→ 汇报**，由你的 Claude Code 会话当 coordinator。

> 这版是 TUI-only 改造之后重做的：旧版依赖的 `worker_start` 等 worker 工具和 Settings › Orchestration 已从 agent-deck 删除。现在 **worker = Claude Code 的 subagent**（Agent/Task 工具，`subagent_type: "orchestration:<role>"`），跑在同一个会话里，没有额外的会话、ledger 协议或 worker 上限。

## 安装

```
claude plugin marketplace add dxinli/agent-deck
claude plugin install orchestration@agent-deck
```

从本地检出开发：`claude plugin marketplace add <检出路径>` 或 `claude --plugin-dir plugins/orchestration`。校验：`claude plugin validate --strict .` 与 `claude plugin validate --strict plugins/orchestration`。

已安装的插件是一份拷贝：改动合并后用户 `claude plugin update` 才会拿到。

## Agent 类型

| Agent | 模型 | 做什么 |
|---|---|---|
| `orchestration:planner` | opus | 规划一张票，不写代码，产出 `plan.md` |
| `orchestration:implementer` | sonnet | test-first 实现、commit、写 `notes.md` |
| `orchestration:ui-tester` | sonnet | 用真实浏览器+截图验证一个 commit |
| `orchestration:reviewer` | opus | 只读 review 一个 commit（`disallowedTools`：Edit、Write、NotebookEdit） |

协调（什么时候叫哪个、HANDOFF 块、修复循环）在 `skills/orchestrate-tickets/SKILL.md`；每个 subagent 的输入是一个 `HANDOFF` 块（`references/handoff.md`）；仓库相关的配置在 ticket playbook（`references/playbook.md`）。
