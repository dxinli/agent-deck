# visualize 插件

`visualize` skill：让 Claude 用一个 ```` ```visualize ```` 代码块回答，里面是自包含的 HTML 片段，由 agent-deck 在 sandbox 里内联绘制（除了脚本 CDN，不能访问应用、文件或网络）。

**当前状态：app 端未启用。** TUI-only 改造后 `/visualize` 路由已删除、`VisualizeContext` 恒为 false，应用不会渲染 visualize 块；这个插件先保留，等 app 端恢复该能力。skill 本身可以用在别的渲染环境里。
