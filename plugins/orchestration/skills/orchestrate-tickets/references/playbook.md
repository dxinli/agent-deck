# Ticket playbook —— 每个仓库一份

playbook 是这个 skill 不该内置的东西：用哪个 tracker / host / CI、状态怎么流转、分支怎么起名、怎么装/测/起 app、规划前要读什么、踩过的坑。每个仓库一份 markdown。

## 在哪找

按顺序，第一个找到的为准：

1. **repo 的 `AGENTS.md` / `CLAUDE.md` 里写着**：一行 `Ticket playbook: <相对路径>`。推荐这种，subagent 读 repo 说明时会自己找到。
2. **用户自己的目录**：`~/.claude/playbooks/<repo-name>.md`（`<repo-name>` = `git remote get-url origin` 的最后一段，去掉 `.git`）。subagent 不会自己找到它：在 HANDOFF 里给绝对路径。
3. **都没有**：按下面格式起草一份，问用户确认后再开工。

说清你找到的是哪一个、路径是什么。

## 格式

```markdown
# Ticket playbook: <repo-name>

## Profile
tracker:       jira | github-issues                      → adapters/<tracker>.md
query:         <“我的待办票” 的查询>
states:        started → <id 或 label>, implemented → <…>, in-review → <…>   （— = 不动）
host:          bitbucket | github | none                 → adapters/<host>.md
push:          coordinator | ask | never
remote-branch: <分支名模式，例如 feature/<KEY>-<slug>，或 same>
ci:            jenkins | github-actions | none           → adapters/<ci>.md

## Commands
install:   <…>
typecheck: <…>
test:      <…>            # 按改动的文件跑（scoped）
build:     <…>
start:     <…>            # 怎么起 app、端口怎么给

## Plan: read before designing
<规划前必读的文件 / 文档>

## Implement
<实现约定：分支、commit、测试、迁移、文档更新>

## Acceptance
<UI 验收：视口尺寸、截图放哪、怎么从零起 app>

## Traps
<踩过的坑，一条一行>
```
