# markdown-style 插件

给 Claude 的回答格式规则（`response-format.md`）：先给最短的完整答案，细节折进 `<details>` 里（agent-deck 把它们渲染成可折叠卡片）。

这是一个 Claude Code 插件：通过 marketplace 安装后，`SessionStart` hook 会在 `startup`、`clear`、`compact` 时把规则放进会话上下文。agent-deck 应用本身当前不会自动加载它。
