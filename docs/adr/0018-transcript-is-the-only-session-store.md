# ADR-0018：Transcript 是唯一的会话存档，没有自有数据库

- 状态：accepted（2026-12-24 重记为中文；前身是上游 ADR-0001）

CLI 自己把每次会话写进它的 JSONL（Claude `~/.claude/projects/<cwd>/<id>.jsonl`，Codex rollout，Pi session）；Daemon 不建 SQLite 或事件日志：会话列表与历史从 transcript 重建，内存里只保留 live 事件。

仍然成立，且因为 TUI-only 更简单：会话记录（`tui-sessions.json`）只存 transcript 里没有的事实（Session ID、cli、cliSessionId、cwd、state、用户改的标题、hook token、exit），只是索引，不是第二份历史。
