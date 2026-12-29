# ADR-0031：SSH Side 的文件在 Hub 机器的编辑器里经 Remote-SSH 打开

- 状态：accepted（2026-12-25）；由 ADR-0032 修订（Hub 侧 Remote-SSH 打开只限 Host-local browser；Remote browser 在本机用 URI）；由 ADR-0038 修订（SSH Side 增加 OpenIDEA / Winc）

## 背景

`fs.openExternal` 原本只允许本机与 WSL Side 打开外部应用：WSL 与 Windows 共用桌面和互操作，Side 里的 Daemon 直接在那边启动 `explorer.exe` 或 `code`。SSH Side 没有共享桌面：在那台机器上经 `ssh` 启动 GUI 编辑器不会显示在用户面前，而文件只存在于 Side 上，路径必须由 Side 自己的规则校验（文件树按 allowlist roots，Filesystem tab 按 machine policy）。

## 决定

- **SSH Side 的外部打开由 Hub 机器执行，编辑器经 Remote-SSH 连到 Side。** 目标 Side 先校验并规范化路径（`fs.openExternalTarget` 按 roots；`machine.openExternalTarget` 按 Filesystem tab 的 machine policy：Host-local browser 整机，其余只 roots），返回 canonical 路径、是否文件夹和文件树用的 session root；Hub 再用自己探测到的 **VS Code 或 Cursor** 启动本地编辑器：`--remote ssh-remote+<alias> [root] <path>`（文件夹只有 `<path>`；macOS 无 CLI 时优先用 app bundle 内的 CLI，其次 `open -a <app> --args …`）。`<alias>` 就是 Side id `ssh:<alias>` 里的 ssh config Host。
- **只支持 VS Code 和 Cursor。** SSH Side 上不提供 Reveal、默认应用、自定义编辑器与 IntelliJ IDEA；只出 `Open in <app>`（title 注明 via Remote-SSH）。
- **入口：** 现有文件树、文件 tab、编辑器标签、Changes 行，加上侧栏 Project/Worktree 菜单与 Filesystem tab 的右键菜单（`machine.openExternal`，显式 side）。
- **自定义 ssh config：** `AGENT_DECK_SSH_CONFIG` 只影响 Hub 自己的 `ssh`；编辑器的 Remote-SSH 默认读 `~/.ssh/config`，这类用户需在编辑器里设 `remote.SSH.configFile` 指向同一份文件。Hub 不做预检。
- **信任与失败：** 沿用 ADR-0025（任何已配对浏览器都可请求，应用仍在 Hub 机器上打开）；Docker Side 仍 `side_unsupported`；路径校验始终在目标 Side；未 ready 的 Side 不显示入口；启动失败用现有 `editor_missing` / `open_failed`，连不上主机由编辑器自己提示。

## 取舍

- **Hub 机器启动本地编辑器，而不是在 SSH 主机上启动 GUI：** 不需要远端有桌面/X11，也不要求远端装了编辑器；代价是 Hub 机器必须装了 VS Code/Cursor，且窗口只在 Hub 机器屏幕上出现（与 ADR-0025 一致）。
- **只放 VS Code/Cursor：** Remote-SSH 的命令行行为明确；代价是 IntelliJ IDEA 等要另行适配。
- **别名直接交给编辑器：** 不复制 ssh 连接参数；代价是自定义 ssh config 的用户要在编辑器里指向同一份配置。

## 后果

- 新消息：`fs.openExternalTarget`、`machine.openExternalTarget`（Hub→Side 的解析请求，由收到消息的 daemon 自己回答）与 `machine.openExternal`（Filesystem tab，显式 side，machine policy 校验）。
- `fs.openExternal` 路由对 SSH Side 改为在 Hub 机器启动 `remoteCommand`；WSL 与 Docker 行为不变。
- 前端 `externalEntries` 支持 `remote` 过滤；Filesystem tab 与侧栏 Project/Worktree 菜单新增入口。
