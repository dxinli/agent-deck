# ADR-0032：Open in app 按浏览器所在设备分流，Remote browser 不触发 Daemon 宿主应用

- 状态：accepted（2026-12-25）；由 ADR-0038 修订（Remote browser 增加 OpenIDEA，Winc 无远程 URI 不提供）
- 关联：修订 ADR-0025（任何已配对浏览器都可请求由 Daemon 打开外部应用）与 ADR-0031（SSH Side 在 Hub 机器用 Remote-SSH 打开）

> 补充（ADR-0037）：Remote browser 可以使用 Databases 页并在浏览器所在设备跳 `dbx://` 客户端 URI；本 ADR 对 `fs.openExternal` / `machine.openExternal` 的 `not_local` 门禁不变，Remote browser 仍不能让 Hub/Side 启动 DBX 或任意应用。

## 背景

原来的 Open in app（ADR-0025 / ADR-0031）由 Daemon 在它所在的机器上启动应用：本机、WSL Side 通过 Windows 互操作，SSH Side 在 Hub 机器启动 VS Code / Cursor 再 `--remote`。当 Remote browser（外部机器上的浏览器）通过 URL+token 访问 Hub（例如另一台机器上的 WSL Daemon）时，点 Open in VS Code 实际会在 Daemon 宿主机的 Windows 桌面启动 VS Code，而不是在浏览器所在设备上；同时这意味着远端浏览器能让目标主机启动任意应用，是必须禁止的安全边界。

浏览器页面无法直接启动浏览器机器上的任意进程，但可以通过已注册的 URI scheme 唤起带协议处理器的编辑器：VS Code 的 `vscode://` 与 Cursor 的 `cursor://` 支持 Remote-SSH。Android 浏览器无法运行桌面编辑器。

## 决定

- **执行位置由浏览器连接是否为 Host-local browser 决定**（ADR 0015 的信任判定）：
  - **Host-local browser**：保留 Daemon 侧执行。本机、WSL Side（Daemon 经 WSL interop 调宿主 Windows）、SSH Side（Hub 机器上的 VS Code / Cursor 用 `--remote ssh-remote+<alias>`）都不变；Reveal、默认应用、自定义编辑器命令和探测到的编辑器全部可用。WSL 的宿主 Windows 直接访问只适用于这一侧。
  - **Remote browser**：菜单只显示 **VS Code / Cursor**。点击直接在浏览器所在设备打开 URI：`vscode://vscode-remote/ssh-remote+<alias>/<folder>` 或 `cursor://vscode-remote/ssh-remote+<alias>/<folder>`，不向 Daemon 发 `fs.openExternal` / `machine.openExternal`。
  - **Android 浏览器**：不显示任何 Open in app 入口。
  - **文件条目**：VS Code 的 remote URI 打开的是文件夹（workspace），所以文件用所属项目根（会话 `cwd`）或父目录（Filesystem tab）作为目标，保证文件上下文和终端可用。
- **服务端强制门禁**：`fs.openExternal`、`machine.openExternal` 以及 router 转发给 Side / SSH `remoteApp` 的打开请求，只在 Host-local trust（`machineTrust` / `sameBrowser`）下执行；Remote browser 一律返回 `not_local` 且不落任何进程。WSL Side 的 Windows 互操作同样只允许 Host-local browser。前端隐藏只是 UX，不是安全边界。
- **每浏览器 SSH host alias**：Remote browser 打开 Hub 路径时使用该浏览器 `localStorage` 的 `agent-deck.openInSshHost`（在 `Settings › Files & Git › Open in app on this device` 配置）；SSH Side 路径使用 Side 的 `ssh:<alias>`；缺 alias 给出友好提示。alias 必须在浏览器所在设备的 SSH config 中存在并可到达目标主机。
- **路径前提**：目标文件是 WSL 的 `/home/...` 时，浏览器的 VS Code 必须 SSH 进 WSL 的 sshd（或在目标 Linux 主机上）；SSH 到 Windows 主机没有 WSL 路径。agent-deck 的 URL+token 不提供 SSH 通道，需要 Tailscale/网络可达。
- **探测与降级**：Daemon 探测到的编辑器列表只用于 Host-local browser；Remote browser 使用固定的 VS Code / Cursor 列表。Web 前端用 `location.hostname`（loopback）判断 Host-local、用 UA 判断 Android；Host-local 最终由服务端 `sameBrowser` / `machineTrust` 复核，非 Host-local 的 `fs.openExternal` / `machine.openExternal` 以 `not_local` 拒绝并给友好提示。

## 取舍

- Remote browser 只能使用带 URI 协议且支持 Remote-SSH 的编辑器；Reveal、默认应用、自定义命令无法从普通网页在客户端执行，因此对 Remote browser 隐藏（Host-local 保留）。
- VS Code remote URI 不是单文件 URI：对文件打开项目根或父目录，而不是直接定位到该文件；换取 workspace 与终端可用。
- 每浏览器 alias 存 localStorage，不写 Daemon settings；换浏览器或换网络需重新配置。
- 目标 WSL 从另一台机器访问需要额外的 SSH 可达性（Tailscale、端口转发、WSL sshd）；这是 Remote-SSH 的前提，agent-deck 不做代理。
- 安全边界因此明确：Remote browser 永远不能让 Hub/Side 机器或 WSL 宿主 Windows 启动应用；WSL 特例只属于 Host-local browser。

## 后果

- `fs.openExternal` / `machine.openExternal` 文档与错误码增加 `not_local`；router 增加 Host-local 门禁；`area-files` / `area-machine` 也做服务端检查。
- 前端 `OpenExternal` 增加 `remoteBrowser` 模式：Remote browser 返回固定 VS Code / Cursor，点击走客户端 URI；Android 返回无菜单；`Settings` 增加远程 SSH host 字段（浏览器本地）。
- ADR-0025 的“任何已配对浏览器都可请求”被本 ADR 修订；ADR-0031 的 Hub 侧 Remote-SSH 打开仅限 Host-local browser；WSL Side 特例仅限 Host-local browser。
- 测试覆盖服务端对 Remote browser 的 `not_local`、Remote URI 生成、Android 判定、alias 持久化与设置组件。
