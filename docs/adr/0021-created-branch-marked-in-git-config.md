# ADR-0021：Created branch 用 git config 标记，不用分支名前缀

- 状态：accepted（2026-12-24 重记为中文；前身是上游 ADR-0005）

删 worktree 时要删掉 agent-deck 为它建的分支（Created branch），其它分支留下。分支名来自 Jira 票据或用户自己起的名（`feature/PRJ-1-login`、`fix-login`），前缀再也分不出来，所以用 git config 标记：`branch.<name>.agentDeckCreated = true`。

- 备选：`worktree-` 名称前缀（打破团队分支习惯）；Daemon 侧的列表（config 目录丢了就没，跨机器/跨用户看不到，git 直接改名或删分支时不更新）。
- 后果：标记跟着仓库和分支走（`git branch -m` 会带着它，删分支就没了）。`config.lock` 拿不到时创建照常成功，只是不打标记（那分支删 worktree 时像用户分支一样留下）。用户可手动 `git config branch.<name>.agentDeckCreated true|false`。
