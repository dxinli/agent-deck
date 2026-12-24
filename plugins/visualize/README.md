# visualize 插件

`visualize` skill：让 Claude 用一个 ```` ```visualize ```` 代码块回答，里面是自包含的 HTML 片段（或一个 HTML 文件的绝对路径），由 agent-deck 在 sandbox iframe 里内联绘制（`/visualize` shell 页面；除了脚本 CDN，不能访问应用、文件或网络）。

通过 Claude Code 的插件市场安装（`claude plugin marketplace add dxinli/agent-deck` → `claude plugin install visualize@agent-deck`）；它的 `SessionStart` hook 在会话开始时把 skill 放进上下文。app 端已恢复渲染（`VisualizeContext` 开、`/visualize` 路由在）。
