# ADR-0026：Project 的设置存在 Daemon settings 里，不写进仓库

- 状态：accepted（2026-12-24 重记为中文；前身是上游 ADR-0013）

单项目的设置覆盖（`cli`、`account`、`commitMessage.model`、`history`、`jira` 等）存在 Daemon 的 `settings.json`（`projects.overrides`）里，不写进项目仓库：这些是用户的偏好，不是仓库的约定。TUI-only 之后去掉了 model / permission mode 等覆盖。
