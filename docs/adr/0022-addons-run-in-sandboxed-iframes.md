# ADR-0022：Addon 在 sandbox iframe 里运行

- 状态：accepted（2026-12-24 重记为中文；前身是上游 ADR-0006）

Addon（主题、面板、band、命令、渲染器）运行在 `sandbox="allow-scripts"` 的 iframe 里，带严格 CSP，只能通过带版本的 `postMessage` 桥、按拥有者批准的能力做事；它们不是加载进应用里的模块（模块会拿到 daemon token 和全部 API：shell、文件、权限批准）。

- iframe 是不透明 origin：没有 cookie、storage，碰不到父页面 DOM，也永远拿不到 token。
- Daemon 只在 addon 启用时通过 `/addon/<nonce>/<name>/…` 提供它的文件；CSP 把 script/style/image 限制在这个目录，`connect-src` 只放行批准过的 `net:` origin。
- 这不是硬网络墙（浏览器不对 WebRTC 应用 `connect-src`）；拥有者信任的是自己批准的能力。
- 后果：addon 不能直接改应用 DOM；只能替换 fence/tool 渲染器和 CSS；`net:` API 需要允许 `Origin: null` 的 CORS。
