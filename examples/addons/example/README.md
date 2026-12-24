# 示例 addon

一个把所有功能都演示一遍的 agent-deck addon，自有代码，MIT 许可。参考文档：`docs/architecture/addons.md`。

在 Addons 对话框（`/addons`）里安装：选 **Local folder**，填这个目录的路径，批准 11 项能力，然后逐个试：

| 文件 | 演示什么 | 用到的能力 |
| --- | --- | --- |
| `addon.json` | manifest：能力、主题、视图、命令、渲染器 | 全部 |
| `agent-deck-addon.js`、`agent-deck-addon.d.ts` | SDK，从 `packages/addon-sdk/` 拷来（保持与它逐字节一致）；每个脚本带 `// @ts-check` | 无 |
| `theme.css` | 启用时生效的 addon CSS；主题 "Example Dusk" 在 `addon.json` 里（Settings › Appearance），带 `Accent intensity` 滑块和来自资产 `backdrop` 的深色背景（仓库不带图片：把图片放到 `art/backdrop.jpg` 就出现；在此之前 Addons 对话框会报 `asset-missing`）。`loader` 槽位引用资产 `ring`（`art/ring.svg`，也不带），`thinking-phrases` 替换英文/越南文的 Thinking 文案。`agentDeck: ">=1.5"` 声明兼容的 agent-deck 版本 | 无 |
| `pane.html`、`pane.js` | Pane "Stats"（手机上不显示）：part 计数（`session.read`、`session.parts`）、Set status（`ui.status`）、Toast（`ui.toast`）、Log（`log`）、Try to submit（`prompt.submit`，永远被拒绝）、Fetch（`net:https://api.github.com`） | `ui.pane`、`session.read`、`ui.status`、`ui.toast`、`log`、`net:` |
| `band.html`、`band.js` | 输入框上方的 band：回合数与最后一个工具 | `ui.band`、`session.read` |
| `command.html`、`command.js` | `/example:cmd [text]` 把示例 prompt 放进输入框 | `ui.command`、`prompt.insert` |
| `render.html`、`render.js` | 渲染 ```` ```example ```` 代码块（字数）与 `mcp__example__echo` 的结果，带 Show raw | `render.fence:example`、`render.tool:mcp__example__echo` |
