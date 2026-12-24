# orchestration 插件

面向 [agent-deck](https://github.com/dxinli/agent-deck) 开发流程的 worker 树票据流水线：四个 agent 类型和 `orchestrate-tickets` skill。

> **当前状态：过时 / 未启用。** 插件里的流程依赖应用在 TUI-only 改造（ADR-0011）中已删除的 worker 工具（`worker_start`、`worker_send` 等）和 Settings › Orchestration；应用里已经没有任何 worker / orchestration 实现。`orchestrate-tickets`、各 agent 与 references 里的 worker 工具调用目前调用不到。保留本目录作为以后重做时的草稿；相关内容列在待办 issue 里。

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
| `orchestration:planner` | opus | 规划一张票据，不写代码 |
| `orchestration:implementer` | sonnet | test-first 实现、提交、启动自己的验证、跑修复循环 |
| `orchestration:ui-tester` | sonnet | 用真实 UI + 截图验证一个 commit |
| `orchestration:reviewer` | opus | 只读 review 一个 commit（`pr-review` lite 模式；`disallowedTools`：Edit、Write、NotebookEdit） |

各角色的输入是 HANDOFF 块（`skills/orchestrate-tickets/references/handoff.md`）。

## 现在的缺口

- 没有 `worker_start` 等 worker 工具（应用侧已删除）。
- 没有 "Settings › Orchestration"。
- 流程描述里的 worker 嵌套层数、worker 上限、`modeNote` 等都不再存在。
- 一个仓库 playbook 也不存在了（旧的 `.claude/skills/implement-issue` 已删）。
