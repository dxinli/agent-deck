# ADR-0025：外部应用（编辑器、浏览器打开）对已配对浏览器开放

- 状态：accepted（2026-12-24 重记为中文；前身是上游 ADR-0011，含其修订）

最初只允许"在 daemon 机器上的浏览器"让 Daemon 启动外部应用；修订后改为：**每个已配对的浏览器**都可以要求打开外部应用（`fs.openExternal` 等），由 Daemon 在它那台机器上打开。旧的 `not_local` 限制已去掉。

> 修订（ADR-0032）：Remote browser 不再允许请求 Daemon 或 Side 启动应用（恢复 `not_local` 门禁）；Remote browser 只在本机通过 VS Code / Cursor 的 URI scheme 经 Remote-SSH 打开。
